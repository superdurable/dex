# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import asyncio
import functools
import json
import subprocess
import sys
import threading
from collections.abc import AsyncIterator, Awaitable, Callable
from concurrent.futures import CancelledError, ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Iterator, cast

import grpc
import pytest
from google.protobuf import empty_pb2

from dex import _pull_worker as pull_worker_module
from dex._flow_definition_upload import (
    PreparedFlowDefinition,
    upload_worker_flow_definitions,
)
from dex._server_protocol import negotiate_server_protocol
from dex.async_worker import AsyncWorker
from dex.attribute import Attribute, AttributeIndex, IndexType
from dex.blob_cache import BlobCacheConfig
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc
from dex.flow import Flow, PersistenceSchema, Registry
from dex.pull_registration import PullRegistrationError
from dex import worker as worker_module
from dex.worker import Worker
from dex.worker_options import PullWorkerOptions, WorkerOptions


class IndexedFlow(Flow[None]):
    status = Attribute(
        "status",
        str,
        AttributeIndex(IndexType.KEYWORD, "PythonWorkerStatus"),
    )

    def get_flow_type(self) -> str:
        return "IndexedFlow"

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(self.status)


class HardDeleteFlow(Flow[None]):
    api_key = Attribute("api-key", str, hard_delete_on_null=True)

    def get_flow_type(self) -> str:
        return "HardDeleteFlow"

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(self.api_key)


class MemoryBlobCache:
    config = BlobCacheConfig("memory", 1_024)

    def get(self, blob_id: str) -> bytes | None:
        return None

    def put(self, blob_id: str, payload: bytes) -> bool:
        return True

    def delete(self, blob_id: str) -> None:
        return None

    def delete_all(self) -> None:
        return None

    def close(self) -> None:
        return None


class SyncService(
    dex_pb2_grpc.FlowServiceServicer, dex_pb2_grpc.WorkerTaskServiceServicer
):
    def __init__(
        self,
        failure: bool = False,
        server_info: pb.ServerInfo | None = None,
        server_info_failure: grpc.StatusCode | None = None,
        poll_rejection: grpc.StatusCode | None = None,
        delayed_rpc: str | None = None,
    ) -> None:
        self.failure = failure
        self.poll_rejection = poll_rejection
        self.server_info = (
            server_info
            if server_info is not None
            else pb.ServerInfo(
                server_version="test",
                minimum_supported_protocol_version=1,
                current_protocol_version=4,
            )
        )
        self.server_info_failure = server_info_failure
        self.received: pb.SyncAttributeIndexRequest | None = None
        self.called = threading.Event()
        self.calls: list[str] = []
        self.poll_calls: list[str] = []
        self.polling_during_sync = False
        self.delayed_rpc = delayed_rpc
        self.rpc_started = threading.Event()
        self.release_rpc = threading.Event()

    def GetServerInfo(  # noqa: N802
        self,
        request: empty_pb2.Empty,
        context: grpc.ServicerContext,
    ) -> pb.ServerInfo:
        self.calls.append("GetServerInfo")
        self._wait_for_release("GetServerInfo")
        if self.server_info_failure is not None:
            context.abort(self.server_info_failure, "server info failed")
        return self.server_info

    def SyncAttributeIndexes(  # noqa: N802
        self,
        request: pb.SyncAttributeIndexRequest,
        context: grpc.ServicerContext,
    ) -> pb.SyncAttributeIndexResponse:
        self.polling_during_sync = bool(self.poll_calls)
        self.calls.append("SyncAttributeIndexes")
        self._wait_for_release("SyncAttributeIndexes")
        self.received = request
        self.called.set()
        if self.failure:
            context.abort(grpc.StatusCode.PERMISSION_DENIED, "denied")
        return pb.SyncAttributeIndexResponse()

    def PollWorkerTask(  # noqa: N802
        self,
        request_iterator: Iterator[pb.PollWorkerTaskRequest],
        context: grpc.ServicerContext,
    ) -> Iterator[pb.PollWorkerTaskResponse]:
        self.poll_calls.append("PollWorkerTask")
        next(request_iterator)
        if self.poll_rejection is not None:
            context.abort(self.poll_rejection, "poll stream rejected")
        yield pb.PollWorkerTaskResponse(registered=pb.PollWorkerTaskRegistered())
        for request in request_iterator:
            pass

    def _wait_for_release(self, rpc_name: str) -> None:
        if self.delayed_rpc == rpc_name:
            self.rpc_started.set()
            if not self.release_rpc.wait(timeout=10):
                raise TimeoutError("startup RPC was not released")


@pytest.mark.parametrize(
    "code, hint",
    [
        (grpc.StatusCode.UNAUTHENTICATED, "Check the credentials configured for Dex."),
        (
            grpc.StatusCode.PERMISSION_DENIED,
            "Check that the credentials have permission for this Dex operation.",
        ),
        (grpc.StatusCode.INVALID_ARGUMENT, None),
    ],
)
def test_worker_upload_redacts_authentication_details(
    code: grpc.StatusCode, hint: str | None, caplog: pytest.LogCaptureFixture
) -> None:
    sentinel = "sentinel-server-detail"

    class RejectingUploadService(SyncService):
        def UploadFlowDefinitions(
            self,
            request: pb.UploadFlowDefinitionsRequest,
            context: grpc.ServicerContext,
        ) -> pb.UploadFlowDefinitionsResponse:
            context.abort(code, sentinel)

    server, port = _start_flow_server(RejectingUploadService())
    try:
        with grpc.insecure_channel(f"127.0.0.1:{port}") as channel:
            stub = dex_pb2_grpc.FlowServiceStub(channel)  # type: ignore[no-untyped-call]
            definition = PreparedFlowDefinition(
                flow_type="IndexedFlow",
                content=b'{"schemaVersion":"2.0","flow":{"name":"IndexedFlow"}}',
                generated_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
                origin="test",
            )
            upload_worker_flow_definitions(
                stub.UploadFlowDefinitions, [definition], {"IndexedFlow"}, "test", 5
            )
            with pytest.raises(grpc.RpcError) as rejected:
                stub.UploadFlowDefinitions(pb.UploadFlowDefinitionsRequest(), timeout=5)
            assert rejected.value.code() is code
            assert rejected.value.details() == sentinel
    finally:
        server.stop(0).wait()

    assert "Flow definition upload failed" in caplog.text
    assert code.name in caplog.text
    if hint is None:
        assert sentinel in caplog.text
    else:
        assert hint in caplog.text
        assert sentinel not in caplog.text


def test_worker_synchronizes_indexes_before_polling() -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    worker = Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )
    failures: list[BaseException] = []

    def run_worker() -> None:
        try:
            worker.start()
        except BaseException as failure:
            failures.append(failure)

    thread = threading.Thread(target=run_worker)
    thread.start()
    try:
        assert service.called.wait(timeout=5)
        assert service.received is not None
        assert (
            service.received.attribute_indexes["PythonWorkerStatus"]
            == pb.INDEX_TYPE_KEYWORD
        )
        assert service.calls == ["GetServerInfo", "SyncAttributeIndexes"]
        worker.wait_pull_registered(timeout=5)
        assert not service.polling_during_sync
    finally:
        worker.stop()
        thread.join(timeout=5)
        flow_server.stop(grace=None).wait(timeout=5)
    assert not thread.is_alive()
    assert failures == []


def test_worker_sync_failure_prevents_polling() -> None:
    service = SyncService(failure=True)
    flow_server, flow_port = _start_flow_server(service)
    worker = Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )
    try:
        with pytest.raises(RuntimeError, match="synchronize Attribute indexes"):
            worker.start()
        assert service.poll_calls == []
    finally:
        worker.close()
        flow_server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize("rpc_name", ["GetServerInfo", "SyncAttributeIndexes"])
def test_worker_stop_during_startup_rpc_cancels_start(rpc_name: str) -> None:
    service = SyncService(delayed_rpc=rpc_name)
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        stop_thread = threading.Thread(target=worker.stop)
        try:
            assert service.rpc_started.wait(timeout=5)
            stop_thread.start()
            stop_thread.join(timeout=3)
            assert not stop_thread.is_alive(), f"stop waited for the stalled {rpc_name}"
            start_thread.join(timeout=3)
            assert not start_thread.is_alive(), "start did not return after stop"
            assert len(failures) == 1
            assert isinstance(failures[0], RuntimeError)
            assert "stopped during startup" in str(failures[0])
            assert service.poll_calls == []
        finally:
            service.release_rpc.set()
            _join_started_threads(stop_thread, start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize("second_shutdown", ["stop", "close"])
def test_worker_concurrent_shutdown_during_startup_waits_for_the_first(
    second_shutdown: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = SyncService(delayed_rpc="GetServerInfo")
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        first_in_cleanup = threading.Event()
        release_cleanup = threading.Event()
        lifecycle = _SignalingCondition()
        second_waiting = lifecycle.waiting
        worker._lifecycle = lifecycle
        executor_shutdowns: list[None] = []
        shutdown_executor = worker._executor.shutdown

        def hold_first_cleanup(
            wait: bool = True, *, cancel_futures: bool = False
        ) -> None:
            executor_shutdowns.append(None)
            first_in_cleanup.set()
            release_cleanup.wait(timeout=10)
            shutdown_executor(wait=wait, cancel_futures=cancel_futures)

        monkeypatch.setattr(worker._executor, "shutdown", hold_first_cleanup)
        failures: list[BaseException] = []
        shutdown_failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        first = _call_in_thread(worker.stop, shutdown_failures)
        second = _call_in_thread(getattr(worker, second_shutdown), shutdown_failures)
        try:
            assert service.rpc_started.wait(timeout=5)
            first.start()
            assert first_in_cleanup.wait(timeout=5)
            second.start()
            assert second_waiting.wait(timeout=5), "the second call waits for the first"
            release_cleanup.set()
            first.join(timeout=3)
            second.join(timeout=3)
            assert not first.is_alive() and not second.is_alive()
            assert shutdown_failures == []
            assert len(executor_shutdowns) == 1
            start_thread.join(timeout=3)
            assert not start_thread.is_alive()
            assert len(failures) == 1
            assert "stopped during startup" in str(failures[0])
            expected_state = "closed" if second_shutdown == "close" else "stopped"
            assert worker._state == expected_state
        finally:
            release_cleanup.set()
            service.release_rpc.set()
            _join_started_threads(first, second, start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize("hold_point", ["before_publish", "after_publish"])
def test_worker_stop_before_pull_loop_starts_opens_no_stream(
    hold_point: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        pull_run_reached = threading.Event()
        release_pull_run = threading.Event()
        # Holds either before the loop is handed to stop or after it is.
        owner: Any = worker if hold_point == "before_publish" else worker._pull
        method_name = "_run_pull_loop" if hold_point == "before_publish" else "run"
        run_pull = getattr(owner, method_name)

        async def hold_pull_run(**run_options: Any) -> None:
            pull_run_reached.set()
            await asyncio.to_thread(release_pull_run.wait, 10)
            await run_pull(**run_options)

        monkeypatch.setattr(owner, method_name, hold_pull_run)
        failures: list[BaseException] = []
        stop_failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        stop_thread = _call_in_thread(worker.stop, stop_failures)
        try:
            assert pull_run_reached.wait(timeout=5)
            assert worker._state == "running"
            stop_thread.start()
            stop_thread.join(timeout=3)
            assert not stop_thread.is_alive(), "stop waited for the pull loop"
            assert stop_failures == []
            assert worker._state == "stopped"
            release_pull_run.set()
            start_thread.join(timeout=3)
            assert not start_thread.is_alive()
            assert failures == []
            assert service.poll_calls == []
            assert worker._executor._shutdown
        finally:
            release_pull_run.set()
            _join_started_threads(stop_thread, start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_worker_failed_cleanup_lets_a_later_stop_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)
    shutdown_executor = worker._executor.shutdown
    attempts: list[None] = []

    def fail_first_shutdown(wait: bool = True, *, cancel_futures: bool = False) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            raise OSError("executor shutdown failed")
        shutdown_executor(wait=wait, cancel_futures=cancel_futures)

    monkeypatch.setattr(worker._executor, "shutdown", fail_first_shutdown)
    try:
        with pytest.raises(OSError, match="executor shutdown failed"):
            worker.stop()
        assert worker._state == "stop_failed"
        worker.stop()
        assert worker._state == "stopped"
        assert len(attempts) == 2
    finally:
        worker.close()


def test_worker_close_after_failed_cleanup_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)
    _fail_first_executor_shutdown(worker, monkeypatch)
    with pytest.raises(OSError, match="executor shutdown failed"):
        worker.close()
    assert worker._state == "stop_failed"
    worker.stop()
    assert worker._state == "stopped"
    assert worker._executor._shutdown
    worker.close()
    assert worker._state == "closed"


def test_worker_close_waiting_on_a_failed_stop_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)
    lifecycle = _SignalingCondition()
    worker._lifecycle = lifecycle
    in_cleanup = threading.Event()
    release_cleanup = threading.Event()
    shutdown_executor = worker._executor.shutdown
    attempts: list[None] = []

    def fail_first_after_release(
        wait: bool = True, *, cancel_futures: bool = False
    ) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            in_cleanup.set()
            release_cleanup.wait(timeout=10)
            raise OSError("executor shutdown failed")
        shutdown_executor(wait=wait, cancel_futures=cancel_futures)

    monkeypatch.setattr(worker._executor, "shutdown", fail_first_after_release)
    stop_failures: list[BaseException] = []
    close_failures: list[BaseException] = []
    stop_thread = _call_in_thread(worker.stop, stop_failures)
    close_thread = _call_in_thread(worker.close, close_failures)
    try:
        stop_thread.start()
        assert in_cleanup.wait(timeout=5)
        close_thread.start()
        assert lifecycle.waiting.wait(timeout=5), "close waits for the running stop"
        release_cleanup.set()
        _join_started_threads(stop_thread, close_thread)
        assert not close_thread.is_alive(), "close waited forever"
        assert [type(failure) for failure in stop_failures] == [OSError]
        assert len(close_failures) == 1
        assert isinstance(close_failures[0], RuntimeError)
        assert isinstance(close_failures[0].__cause__, OSError)
        assert worker._state == "stop_failed"
        worker.close()
        assert worker._state == "closed"
        assert worker._executor._shutdown
    finally:
        release_cleanup.set()
        _join_started_threads(stop_thread, close_thread)
        if not close_thread.is_alive():
            worker.close()


def test_worker_interrupted_stop_reports_failure_to_waiters_and_retries(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)
    lifecycle = _SignalingCondition()
    worker._lifecycle = lifecycle
    in_notification = threading.Event()
    release_notification = threading.Event()
    record_stopping = worker._pull.registration.record_stopping
    notifications: list[None] = []

    def interrupt_first_notification() -> None:
        notifications.append(None)
        if len(notifications) == 1:
            in_notification.set()
            release_notification.wait(timeout=10)
            raise KeyboardInterrupt
        record_stopping()

    monkeypatch.setattr(
        worker._pull.registration, "record_stopping", interrupt_first_notification
    )
    first_failures: list[BaseException] = []
    waiter_failures: list[BaseException] = []
    first = _call_in_thread(worker.stop, first_failures)
    waiter = _call_in_thread(worker.stop, waiter_failures)
    try:
        first.start()
        assert in_notification.wait(timeout=5)
        waiter.start()
        assert lifecycle.waiting.wait(timeout=5), "the second stop waits"
        release_notification.set()
        _join_started_threads(first, waiter)
        assert not waiter.is_alive(), "the waiting stop waited forever"
        assert [type(failure) for failure in first_failures] == [KeyboardInterrupt]
        assert len(waiter_failures) == 1
        assert isinstance(waiter_failures[0], RuntimeError)
        assert worker._state == "stop_failed"
        worker.stop()
        assert worker._state == "stopped"
        assert worker._executor._shutdown
    finally:
        release_notification.set()
        _join_started_threads(first, waiter)
        if not waiter.is_alive():
            worker.close()


@pytest.mark.parametrize("should_cleanup_fail", [False, True])
def test_worker_interrupted_upload_releases_resources(
    should_cleanup_fail: bool,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)

        def interrupt(*_args: Any, **_kwargs: Any) -> None:
            raise KeyboardInterrupt

        monkeypatch.setattr(worker_module, "upload_worker_flow_definitions", interrupt)
        if should_cleanup_fail:
            _fail_first_executor_shutdown(worker, monkeypatch)
        try:
            with pytest.raises(KeyboardInterrupt):
                worker.start()
            assert service.poll_calls == []
            if should_cleanup_fail:
                assert worker._state == "stop_failed"
                assert "release Worker resources after start ended" in caplog.text
                worker.stop()
            assert worker._state == "stopped"
            assert worker._executor._shutdown
        finally:
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


class _SignalingCondition(threading.Condition):
    """Signals ``waiting`` once any caller starts waiting on the lifecycle."""

    def __init__(self, suppressed_notifications: int = 0) -> None:
        super().__init__()
        self.waiting = threading.Event()
        # Lets a test run another shutdown before a waiter resumes.
        self.suppressed_notifications = suppressed_notifications

    def wait(self, timeout: float | None = None) -> bool:
        self.waiting.set()
        return super().wait(timeout)

    def notify_all(self) -> None:
        if self.suppressed_notifications > 0:
            self.suppressed_notifications -= 1
            return
        super().notify_all()


def test_worker_waiter_reports_the_failed_attempt_it_waited_on(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)
    # The first stop's failure does not wake the waiter; the retry's success does.
    lifecycle = _SignalingCondition(suppressed_notifications=1)
    worker._lifecycle = lifecycle
    in_cleanup = threading.Event()
    release_cleanup = threading.Event()
    shutdown_executor = worker._executor.shutdown
    attempts: list[None] = []

    def fail_first_after_release(
        wait: bool = True, *, cancel_futures: bool = False
    ) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            in_cleanup.set()
            release_cleanup.wait(timeout=10)
            raise OSError("first cleanup failed")
        shutdown_executor(wait=wait, cancel_futures=cancel_futures)

    monkeypatch.setattr(worker._executor, "shutdown", fail_first_after_release)
    first_failures: list[BaseException] = []
    waiter_failures: list[BaseException] = []
    first = _call_in_thread(worker.stop, first_failures)
    waiter = _call_in_thread(worker.close, waiter_failures)
    try:
        first.start()
        assert in_cleanup.wait(timeout=5)
        waiter.start()
        assert lifecycle.waiting.wait(timeout=5), "close waits for the first stop"
        release_cleanup.set()
        first.join(timeout=5)
        assert [type(failure) for failure in first_failures] == [OSError]
        worker.stop()
        assert worker._state == "stopped"
        waiter.join(timeout=5)
        assert not waiter.is_alive(), "the waiter never resumed"
        assert len(waiter_failures) == 1
        assert isinstance(waiter_failures[0], RuntimeError)
        assert "first cleanup failed" in str(waiter_failures[0].__cause__)
    finally:
        release_cleanup.set()
        _join_started_threads(first, waiter)
        worker.close()


class _WaiterCountingCondition(threading.Condition):
    """Signals ``two_waiters`` once two threads have waited on the lifecycle."""

    def __init__(self) -> None:
        super().__init__()
        self.waiter_ids: set[int] = set()
        self.two_waiters = threading.Event()

    def wait(self, timeout: float | None = None) -> bool:
        self.waiter_ids.add(threading.get_ident())
        if len(self.waiter_ids) >= 2:
            self.two_waiters.set()
        return super().wait(timeout)


def test_worker_cancelled_drain_on_a_live_loop_fails_and_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        lifecycle = _WaiterCountingCondition()
        worker._lifecycle = lifecycle
        drain_entered = threading.Event()
        release_drain = threading.Event()
        drain_pull = worker._pull.stop
        drains: list[None] = []

        async def cancel_first_drain() -> None:
            drains.append(None)
            if len(drains) == 1:
                drain_entered.set()
                await asyncio.to_thread(release_drain.wait, 10)
                raise asyncio.CancelledError
            await drain_pull()

        failures: list[BaseException] = []
        stop_failures: list[BaseException] = []
        waiter_failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        first = _call_in_thread(worker.stop, stop_failures)
        waiter = _call_in_thread(worker.close, waiter_failures)
        try:
            worker.wait_pull_registered(timeout=5)
            monkeypatch.setattr(worker._pull, "stop", cancel_first_drain)
            first.start()
            assert drain_entered.wait(timeout=5)
            waiter.start()
            assert lifecycle.two_waiters.wait(timeout=5), "close waits for the stop"
            release_drain.set()
            _join_started_threads(first, waiter)
            assert not first.is_alive() and not waiter.is_alive()
            assert [type(failure) for failure in stop_failures] == [CancelledError]
            assert len(waiter_failures) == 1
            assert isinstance(waiter_failures[0], RuntimeError)
            assert isinstance(waiter_failures[0].__cause__, CancelledError)
            assert worker._state == "stop_failed"
            assert start_thread.is_alive(), "the pull loop still runs"
            worker.stop()
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert failures == []
            assert worker._state == "stopped"
        finally:
            release_drain.set()
            _join_started_threads(first, waiter)
            worker.close()
            _join_started_threads(start_thread)
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_worker_start_keeps_a_protocol_error_that_precedes_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        negotiating = threading.Event()
        stopped = threading.Event()

        def fail_after_stop(*_args: Any, **_kwargs: Any) -> int:
            # GetServerInfo has returned; Stop then runs before start reports the error.
            negotiating.set()
            stopped.wait(timeout=10)
            raise RuntimeError("incompatible Server protocol")

        monkeypatch.setattr(worker_module, "negotiate_server_protocol", fail_after_stop)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            assert negotiating.wait(timeout=5)
            worker.stop()
            stopped.set()
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert [str(failure) for failure in failures] == [
                "incompatible Server protocol"
            ]
            assert worker._state == "stopped"
        finally:
            stopped.set()
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


class _HeldRpcFuture:
    """Delivers a finished RPC's result only after the test lets it."""

    def __init__(
        self,
        rpc: grpc.Future[Any],
        finished: threading.Event,
        resume: threading.Event,
    ) -> None:
        self.rpc = rpc
        self.finished = finished
        self.resume = resume

    def cancel(self) -> bool:
        return bool(self.rpc.cancel())

    def result(self, timeout: float | None = None) -> Any:
        self.rpc.exception()
        self.finished.set()
        self.resume.wait(timeout=10)
        return self.rpc.result()


def test_worker_start_keeps_a_startup_rpc_failure_that_precedes_stop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService(server_info_failure=grpc.StatusCode.PERMISSION_DENIED)
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        rpc_finished = threading.Event()
        resume_start = threading.Event()
        start_server_info = worker._flow_service.GetServerInfo.future

        def start_held_server_info(*args: Any, **kwargs: Any) -> _HeldRpcFuture:
            # The RPC fails first; Stop then finds it still registered but done.
            return _HeldRpcFuture(
                start_server_info(*args, **kwargs), rpc_finished, resume_start
            )

        monkeypatch.setattr(
            worker._flow_service,
            "GetServerInfo",
            SimpleNamespace(future=start_held_server_info),
        )
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            assert rpc_finished.wait(timeout=5)
            worker.stop()
            resume_start.set()
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert len(failures) == 1
            assert "stopped during startup" not in str(failures[0])
            rpc_failure = failures[0].__cause__
            assert isinstance(rpc_failure, grpc.RpcError)
            assert rpc_failure.code() is grpc.StatusCode.PERMISSION_DENIED
        finally:
            resume_start.set()
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_worker_stop_before_a_startup_rpc_starts_stops_start(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _sync_worker(flow_port)
        negotiating = threading.Event()
        stopped = threading.Event()

        def negotiate_after_stop(*args: Any, **kwargs: Any) -> Any:
            # Stop runs between GetServerInfo and SyncAttributeIndexes.
            negotiating.set()
            stopped.wait(timeout=10)
            return negotiate_server_protocol(*args, **kwargs)

        monkeypatch.setattr(
            worker_module, "negotiate_server_protocol", negotiate_after_stop
        )
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            assert negotiating.wait(timeout=5)
            worker.stop()
            stopped.set()
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert [str(failure) for failure in failures] == [
                "Worker stopped during startup"
            ]
            assert service.calls == ["GetServerInfo"]
        finally:
            stopped.set()
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def _fail_first_executor_shutdown(
    worker: Worker, monkeypatch: pytest.MonkeyPatch
) -> None:
    shutdown_executor = worker._executor.shutdown
    attempts: list[None] = []

    def fail_first_shutdown(wait: bool = True, *, cancel_futures: bool = False) -> None:
        attempts.append(None)
        if len(attempts) == 1:
            raise OSError("executor shutdown failed")
        shutdown_executor(wait=wait, cancel_futures=cancel_futures)

    monkeypatch.setattr(worker._executor, "shutdown", fail_first_shutdown)


def test_worker_interrupted_startup_releases_resources(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    worker = _sync_worker(1)

    def interrupt(*_args: Any, **_kwargs: Any) -> pb.ServerInfo:
        raise KeyboardInterrupt

    monkeypatch.setattr(
        worker._flow_service, "GetServerInfo", SimpleNamespace(future=interrupt)
    )
    try:
        with pytest.raises(KeyboardInterrupt):
            worker.start()
        assert worker._state == "stopped"
        assert worker._executor._shutdown
    finally:
        worker.close()


def _sync_worker(flow_port: int) -> Worker:
    return Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )


def _start_worker_thread(
    worker: Worker, failures: list[BaseException]
) -> threading.Thread:
    def run_worker() -> None:
        try:
            worker.start()
        except BaseException as failure:
            failures.append(failure)

    # Daemon, so a start that never returns fails its test instead of hanging the run.
    thread = threading.Thread(target=run_worker, daemon=True)
    thread.start()
    return thread


def _call_in_thread(
    call: Callable[[], None], failures: list[BaseException]
) -> threading.Thread:
    def run_call() -> None:
        try:
            call()
        except BaseException as failure:
            failures.append(failure)

    # Daemon, so a call that never returns fails its test instead of hanging the run.
    return threading.Thread(target=run_call, daemon=True)


def _join_started_threads(*threads: threading.Thread) -> None:
    for thread in threads:
        if thread.ident is not None:
            thread.join(timeout=15)


@pytest.mark.parametrize(
    ("server_info", "server_info_failure", "message"),
    (
        (
            pb.ServerInfo(
                server_version="future",
                minimum_supported_protocol_version=8,
                current_protocol_version=8,
            ),
            None,
            r"supports Dex Server protocol versions 4-7.*"
            r"protocol versions 8-8.*Upgrade the SDK",
        ),
        (pb.ServerInfo(server_version="invalid"), None, "interval is invalid"),
        (
            pb.ServerInfo(
                server_version="invalid",
                minimum_supported_protocol_version=2,
                current_protocol_version=1,
            ),
            None,
            "interval is invalid",
        ),
        (None, grpc.StatusCode.UNIMPLEMENTED, "GetServerInfo failed"),
        (None, grpc.StatusCode.UNAVAILABLE, "GetServerInfo failed"),
    ),
)
def test_worker_protocol_failure_precedes_sync_and_polling(
    server_info: pb.ServerInfo | None,
    server_info_failure: grpc.StatusCode | None,
    message: str,
) -> None:
    service = SyncService(
        server_info=server_info,
        server_info_failure=server_info_failure,
    )
    flow_server, flow_port = _start_flow_server(service)
    worker = Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )
    try:
        with pytest.raises(RuntimeError, match=message):
            worker.start()
        assert service.calls == ["GetServerInfo"]
        assert service.poll_calls == []
    finally:
        worker.close()
        flow_server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize("is_async", [False, True])
def test_worker_rejects_protocol_3_before_polling(is_async: bool) -> None:
    asyncio.run(_worker_rejects_protocol_3_before_polling(is_async))


async def _worker_rejects_protocol_3_before_polling(is_async: bool) -> None:
    service = SyncService(
        server_info=pb.ServerInfo(
            server_version="previous-3",
            minimum_supported_protocol_version=1,
            current_protocol_version=3,
        )
    )
    server, port = _start_flow_server(service)
    worker_type = AsyncWorker if is_async else Worker
    worker = worker_type(
        Registry([]),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    try:
        with pytest.raises(
            RuntimeError,
            match=r"requires a Dex Server with protocol version 4.*newer than v0.1.16.*protocol versions 1-3.*server version previous-3.*Upgrade the Server",
        ):
            if isinstance(worker, AsyncWorker):
                await worker.start()
            else:
                worker.start()
        assert service.calls == ["GetServerInfo"]
        assert service.poll_calls == []
    finally:
        if isinstance(worker, AsyncWorker):
            await worker.close()
        else:
            worker.close()
        server.stop(grace=None).wait(timeout=5)


def test_async_worker_synchronizes_indexes_before_polling() -> None:
    asyncio.run(_test_async_worker_synchronizes_indexes_before_polling())


async def _test_async_worker_synchronizes_indexes_before_polling() -> None:
    service = SyncService()
    flow_server, flow_port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )
    worker_task = asyncio.create_task(worker.start())
    try:
        called = await asyncio.to_thread(service.called.wait, 5)
        assert called
        await worker.wait_pull_registered(timeout=5)
        assert not service.polling_during_sync
    finally:
        await worker.stop()
        await asyncio.wait_for(worker_task, timeout=5)
        flow_server.stop(grace=None).wait(timeout=5)


class StartupResponseGate:
    def __init__(
        self, call: Callable[..., Awaitable[Any]], should_fail: bool = False
    ) -> None:
        self.call = call
        self.should_fail = should_fail
        self.received = asyncio.Event()
        self.release = asyncio.Event()

    async def __call__(self, *args: Any, **kwargs: Any) -> Any:
        response = await self.call(*args, **kwargs)
        self.received.set()
        await self.release.wait()
        if self.should_fail:
            raise RuntimeError("startup RPC failed")
        return response


@pytest.mark.parametrize("rpc_name", ["GetServerInfo", "SyncAttributeIndexes"])
@pytest.mark.parametrize("shutdown", ["stop", "close"])
@pytest.mark.parametrize("should_fail", [False, True])
def test_async_worker_shutdown_during_start(
    rpc_name: str, shutdown: str, should_fail: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    asyncio.run(
        _async_worker_shutdown_during_start(
            rpc_name, shutdown, should_fail, monkeypatch
        )
    )


async def _async_worker_shutdown_during_start(
    rpc_name: str, shutdown: str, should_fail: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    service = SyncService()
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    gate = StartupResponseGate(getattr(worker._flow_service, rpc_name), should_fail)
    monkeypatch.setattr(worker._flow_service, rpc_name, gate)
    worker_task = asyncio.create_task(worker.start())
    readiness = asyncio.create_task(worker.wait_pull_registered(timeout=5))
    try:
        await asyncio.wait_for(gate.received.wait(), timeout=5)
        await asyncio.wait_for(getattr(worker, shutdown)(), timeout=5)
        with pytest.raises(RuntimeError, match="stopped"):
            await readiness
        gate.release.set()
        await asyncio.wait_for(worker_task, timeout=2)
        assert worker._state == ("closed" if shutdown == "close" else "stopped")
        assert service.poll_calls == []
    finally:
        gate.release.set()
        await worker.close()
        if not worker_task.done():
            worker_task.cancel()
        await asyncio.gather(worker_task, readiness, return_exceptions=True)
        server.stop(grace=None).wait(timeout=5)


def test_async_worker_explicit_cancel_after_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(_async_worker_explicit_cancel_after_close(monkeypatch))


async def _async_worker_explicit_cancel_after_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService()
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry([], allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(server_address=f"127.0.0.1:{port}"),
    )
    gate = StartupResponseGate(worker._flow_service.GetServerInfo)
    monkeypatch.setattr(worker._flow_service, "GetServerInfo", gate)
    worker_task = asyncio.create_task(worker.start())
    try:
        await asyncio.wait_for(gate.received.wait(), timeout=5)
        await worker.close()
        worker_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=5)
        assert worker._state == "closed"
        assert service.poll_calls == []
    finally:
        gate.release.set()
        await worker.close()
        if not worker_task.done():
            worker_task.cancel()
        await asyncio.gather(worker_task, return_exceptions=True)
        server.stop(grace=None).wait(timeout=5)


@asynccontextmanager
async def _worker_with_pending_startup_rpc(
    rpc_name: str,
) -> AsyncIterator[tuple[AsyncWorker, asyncio.Task[None], SyncService]]:
    service = SyncService(delayed_rpc=rpc_name)
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    worker_task = asyncio.create_task(worker.start())
    try:
        assert await asyncio.to_thread(service.rpc_started.wait, 5)
        yield worker, worker_task, service
    finally:
        service.release_rpc.set()
        try:
            await asyncio.wait_for(worker.close(), timeout=10)
        finally:
            try:
                await _cancel_and_collect(worker_task)
            finally:
                server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize("rpc_name", ["GetServerInfo", "SyncAttributeIndexes"])
@pytest.mark.parametrize("shutdown", ["stop", "close"])
def test_async_worker_shutdown_cancels_pending_start_rpc(
    rpc_name: str, shutdown: str
) -> None:
    asyncio.run(_async_worker_shutdown_cancels_pending_start_rpc(rpc_name, shutdown))


async def _async_worker_shutdown_cancels_pending_start_rpc(
    rpc_name: str, shutdown: str
) -> None:
    async with _worker_with_pending_startup_rpc(rpc_name) as (
        worker,
        worker_task,
        service,
    ):
        await asyncio.wait_for(getattr(worker, shutdown)(), timeout=5)
        await asyncio.wait_for(worker_task, timeout=5)
        with pytest.raises(RuntimeError, match="stopped"):
            await worker.wait_pull_registered(timeout=5)
        assert worker._state == ("closed" if shutdown == "close" else "stopped")
        assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
        assert service.poll_calls == []


@pytest.mark.parametrize("rpc_name", ["GetServerInfo", "SyncAttributeIndexes"])
def test_async_worker_cancel_during_start_releases_resources(rpc_name: str) -> None:
    asyncio.run(_async_worker_cancel_during_start_releases_resources(rpc_name))


async def _async_worker_cancel_during_start_releases_resources(rpc_name: str) -> None:
    async with _worker_with_pending_startup_rpc(rpc_name) as (
        worker,
        worker_task,
        service,
    ):
        worker_task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(worker_task, timeout=5)
        assert worker._state == "stopped"
        assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
        assert service.poll_calls == []


def test_async_worker_concurrent_close_during_start() -> None:
    asyncio.run(_async_worker_concurrent_close_during_start())


async def _async_worker_concurrent_close_during_start() -> None:
    async with _worker_with_pending_startup_rpc("GetServerInfo") as (
        worker,
        worker_task,
        service,
    ):
        await asyncio.wait_for(
            asyncio.gather(worker.close(), worker.stop(), worker.close()), timeout=5
        )
        await asyncio.wait_for(worker_task, timeout=5)
        with pytest.raises(RuntimeError, match="stopped"):
            await worker.wait_pull_registered(timeout=5)
        assert worker._state == "closed"
        assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
        assert service.poll_calls == []


class ShutdownStepGate:
    def __init__(self, call: Callable[..., Awaitable[Any]]) -> None:
        self.call = call
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.calls = 0

    async def __call__(self, *args: Any, **kwargs: Any) -> Any:
        self.calls += 1
        self.entered.set()
        await self.release.wait()
        return await self.call(*args, **kwargs)


@pytest.mark.parametrize("gated_step", ["pull_stop", "channel_close"])
@pytest.mark.parametrize("canceled_call", ["stop", "close"])
def test_async_worker_canceled_shutdown_call_still_releases_resources(
    gated_step: str, canceled_call: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    asyncio.run(
        _async_worker_canceled_shutdown_call_still_releases_resources(
            gated_step, canceled_call, monkeypatch
        )
    )


async def _async_worker_canceled_shutdown_call_still_releases_resources(
    gated_step: str, canceled_call: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    async with _worker_with_pending_startup_rpc("GetServerInfo") as (
        worker,
        worker_task,
        service,
    ):
        owner = worker._pull if gated_step == "pull_stop" else worker._flow_channel
        method_name = "stop" if gated_step == "pull_stop" else "close"
        gate = ShutdownStepGate(getattr(owner, method_name))
        monkeypatch.setattr(owner, method_name, gate)
        canceled = asyncio.create_task(getattr(worker, canceled_call)())
        second_close: asyncio.Task[None] | None = None
        try:
            try:
                await asyncio.wait_for(gate.entered.wait(), timeout=5)
                canceled.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await canceled
                assert worker._state == "stopping"
                assert not worker._stopped.is_set()

                second_close = asyncio.create_task(worker.close())
                await asyncio.sleep(0)
                assert not second_close.done()
            finally:
                gate.release.set()
            assert second_close is not None
            await asyncio.wait_for(second_close, timeout=5)
            await asyncio.wait_for(worker_task, timeout=5)
            assert gate.calls == 1
            assert worker._state == "closed"
            assert worker._stopped.is_set()
            assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
            assert service.poll_calls == []
        finally:
            await _cancel_and_collect(canceled, second_close)


async def _cancel_and_collect(*tasks: asyncio.Task[None] | None) -> None:
    pending = [task for task in tasks if task is not None]
    for task in pending:
        if not task.done():
            task.cancel()
    await asyncio.wait_for(asyncio.gather(*pending, return_exceptions=True), timeout=5)


@asynccontextmanager
async def _registered_async_worker(
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[tuple[AsyncWorker, asyncio.Task[None], ShutdownStepGate]]:
    """Run a registered AsyncWorker whose outbound pull channel close is gated."""
    pull_channel_close_gates: list[ShutdownStepGate] = []
    create_pull_channel = pull_worker_module.outbound_worker_task_channel

    def create_gated_pull_channel(*args: Any, **kwargs: Any) -> grpc.aio.Channel:
        channel = create_pull_channel(*args, **kwargs)
        gate = ShutdownStepGate(channel.close)
        pull_channel_close_gates.append(gate)
        monkeypatch.setattr(channel, "close", gate)
        return channel

    monkeypatch.setattr(
        pull_worker_module, "outbound_worker_task_channel", create_gated_pull_channel
    )
    service = SyncService()
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=2),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=5)
        assert len(pull_channel_close_gates) == 1
        yield worker, worker_task, pull_channel_close_gates[0]
    finally:
        for gate in pull_channel_close_gates:
            gate.release.set()
        try:
            await asyncio.wait_for(worker.close(), timeout=10)
        finally:
            try:
                await _cancel_and_collect(worker_task)
            finally:
                server.stop(grace=None).wait(timeout=5)


def test_async_worker_refuses_ready_task_once_stop_is_called(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(_async_worker_refuses_ready_task_once_stop_is_called(monkeypatch))


async def _async_worker_refuses_ready_task_once_stop_is_called(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _registered_async_worker(monkeypatch) as (worker, _, pull_close):
        pull_close.release.set()
        accepted: list[bool] = []
        # Runs at stop's first suspension, like a stream dispatching a ready task.
        asyncio.get_running_loop().call_soon(
            lambda: accepted.append(worker._pull.accept_task())
        )
        # wait_for would run stop in another task on Python 3.11, after the callback.
        async with asyncio.timeout(10):
            await worker.stop()
        assert accepted == [False]
        assert worker._state == "stopped"


def test_async_worker_stops_after_pull_channel_closes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(_async_worker_stops_after_pull_channel_closes(monkeypatch))


async def _async_worker_stops_after_pull_channel_closes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _registered_async_worker(monkeypatch) as (
        worker,
        worker_task,
        pull_close,
    ):
        closing = asyncio.create_task(worker.close())
        try:
            try:
                await asyncio.wait_for(pull_close.entered.wait(), timeout=10)
                await asyncio.sleep(0)
                assert not closing.done()
                assert worker._state == "stopping"
                assert not worker._stopped.is_set()
            finally:
                pull_close.release.set()
            await asyncio.wait_for(closing, timeout=5)
            await asyncio.wait_for(worker_task, timeout=5)
            assert worker._state == "closed"
            assert worker._stopped.is_set()
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            await _cancel_and_collect(closing)


def test_async_worker_canceled_shutdown_closes_channel_and_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(
        _async_worker_canceled_shutdown_closes_channel_and_stays_retryable(monkeypatch)
    )


async def _async_worker_canceled_shutdown_closes_channel_and_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _worker_with_pending_startup_rpc("GetServerInfo") as (
        worker,
        worker_task,
        _,
    ):
        gate = ShutdownStepGate(worker._pull.stop)
        monkeypatch.setattr(worker._pull, "stop", gate)
        closing = asyncio.create_task(worker.close())
        try:
            try:
                await asyncio.wait_for(gate.entered.wait(), timeout=5)
                shutdown = worker._shutdown_task
                assert shutdown is not None
                # Simulates the event loop canceling the shutdown at exit.
                shutdown.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await asyncio.wait_for(closing, timeout=5)
                assert worker._state == "stopping"
                assert not worker._stopped.is_set()
                assert worker._shutdown_task is None
                assert (
                    worker._flow_channel.get_state()
                    == grpc.ChannelConnectivity.SHUTDOWN
                )
            finally:
                gate.release.set()
            await asyncio.wait_for(worker.close(), timeout=5)
            await asyncio.wait_for(worker_task, timeout=5)
            assert worker._state == "closed"
            assert worker._stopped.is_set()
        finally:
            await _cancel_and_collect(closing)


def test_async_worker_start_reports_rejection_when_first_drain_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(
        _async_worker_start_reports_rejection_when_first_drain_fails(monkeypatch)
    )


async def _async_worker_start_reports_rejection_when_first_drain_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    service = SyncService(poll_rejection=grpc.StatusCode.PERMISSION_DENIED)
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(
                max_concurrent_tasks=2, stop_on_permanent_stream_rejection=True
            ),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    drain = worker._pull._drain_stopped_streams
    drain_failures = [RuntimeError("transient drain failure")]

    async def fail_first_drain() -> None:
        if drain_failures:
            raise drain_failures.pop()
        await drain()

    monkeypatch.setattr(worker._pull, "_drain_stopped_streams", fail_first_drain)
    worker_task = asyncio.create_task(worker.start())
    try:
        with pytest.raises(PullRegistrationError):
            await asyncio.wait_for(worker_task, timeout=10)
        assert drain_failures == []
        assert worker._state == "stopped"
        assert worker._stopped.is_set()
        assert worker._pull._unclosed_outbound_channel is None
        assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
    finally:
        try:
            await asyncio.wait_for(worker.close(), timeout=10)
        finally:
            try:
                await _cancel_and_collect(worker_task)
            finally:
                server.stop(grace=None).wait(timeout=5)


@asynccontextmanager
async def _rejected_async_worker() -> AsyncIterator[AsyncWorker]:
    """Build an AsyncWorker whose pull streams are permanently rejected."""
    service = SyncService(poll_rejection=grpc.StatusCode.PERMISSION_DENIED)
    server, port = _start_flow_server(service)
    worker = AsyncWorker(
        Registry((IndexedFlow(),), allow_async_handlers=True),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(
                max_concurrent_tasks=2, stop_on_permanent_stream_rejection=True
            ),
            server_address=f"127.0.0.1:{port}",
        ),
    )
    try:
        yield worker
    finally:
        try:
            await asyncio.wait_for(worker.close(), timeout=10)
        finally:
            server.stop(grace=None).wait(timeout=5)


def test_async_worker_start_retries_concurrent_stop_after_rejection_drain_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(
        _async_worker_start_retries_concurrent_stop_after_rejection_drain_fails(
            monkeypatch
        )
    )


async def _async_worker_start_retries_concurrent_stop_after_rejection_drain_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _rejected_async_worker() as worker:
        drain = worker._pull._drain_stopped_streams
        first_drain_entered = asyncio.Event()
        release_first_drain = asyncio.Event()
        drain_calls: list[int] = []

        async def fail_first_drain_when_released() -> None:
            drain_calls.append(1)
            if len(drain_calls) == 1:
                first_drain_entered.set()
                await release_first_drain.wait()
                raise RuntimeError("transient drain failure")
            await drain()

        release_resources = worker._release_resources
        shutdown_started = asyncio.Event()

        async def observe_shutdown() -> None:
            shutdown_started.set()
            await release_resources()

        monkeypatch.setattr(
            worker._pull, "_drain_stopped_streams", fail_first_drain_when_released
        )
        monkeypatch.setattr(worker, "_release_resources", observe_shutdown)
        worker_task = asyncio.create_task(worker.start())
        stopping: asyncio.Task[None] | None = None
        try:
            try:
                await asyncio.wait_for(first_drain_entered.wait(), timeout=10)
                stopping = asyncio.create_task(worker.stop())
                await asyncio.wait_for(shutdown_started.wait(), timeout=5)
                assert worker._state == "stopping"
            finally:
                release_first_drain.set()
            assert stopping is not None
            with pytest.raises(RuntimeError, match="transient drain failure"):
                await asyncio.wait_for(stopping, timeout=5)
            with pytest.raises(PullRegistrationError):
                await asyncio.wait_for(worker_task, timeout=10)
            assert len(drain_calls) == 2
            assert worker._state == "stopped"
            assert worker._stopped.is_set()
            assert worker._pull._unclosed_outbound_channel is None
            assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
        finally:
            await _cancel_and_collect(stopping, worker_task)


def test_async_worker_start_keeps_rejection_when_cleanup_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(_async_worker_start_keeps_rejection_when_cleanup_fails(monkeypatch))


async def _async_worker_start_keeps_rejection_when_cleanup_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _rejected_async_worker() as worker:
        drain = worker._pull._drain_stopped_streams
        drain_failures = [
            RuntimeError("drain failure 2"),
            RuntimeError("drain failure 1"),
        ]

        async def fail_two_drains() -> None:
            if drain_failures:
                raise drain_failures.pop()
            await drain()

        monkeypatch.setattr(worker._pull, "_drain_stopped_streams", fail_two_drains)
        worker_task = asyncio.create_task(worker.start())
        try:
            with pytest.raises(PullRegistrationError):
                await asyncio.wait_for(worker_task, timeout=10)
            assert drain_failures == []
            assert worker._state == "stopping"
            assert not worker._stopped.is_set()

            await asyncio.wait_for(worker.close(), timeout=10)
            assert worker._state == "closed"
            assert worker._stopped.is_set()
            assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN
        finally:
            await _cancel_and_collect(worker_task)


def test_async_worker_start_keeps_rejection_when_pull_channel_close_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(
        _async_worker_start_keeps_rejection_when_pull_channel_close_fails(monkeypatch)
    )


async def _async_worker_start_keeps_rejection_when_pull_channel_close_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    create_pull_channel = pull_worker_module.outbound_worker_task_channel
    close_attempts: list[int] = []

    def create_failing_pull_channel(*args: Any, **kwargs: Any) -> grpc.aio.Channel:
        channel = create_pull_channel(*args, **kwargs)
        close_channel = channel.close

        async def fail_first_close(*close_args: Any, **close_kwargs: Any) -> Any:
            close_attempts.append(1)
            if len(close_attempts) == 1:
                raise RuntimeError("outbound close failure")
            return await close_channel(*close_args, **close_kwargs)

        monkeypatch.setattr(channel, "close", fail_first_close)
        return channel

    monkeypatch.setattr(
        pull_worker_module, "outbound_worker_task_channel", create_failing_pull_channel
    )
    async with _rejected_async_worker() as worker:
        worker_task = asyncio.create_task(worker.start())
        try:
            with pytest.raises(PullRegistrationError):
                await asyncio.wait_for(worker_task, timeout=10)
            assert len(close_attempts) == 2
            assert worker._pull._unclosed_outbound_channel is None
            assert worker._state == "stopped"
            assert worker._stopped.is_set()
        finally:
            await _cancel_and_collect(worker_task)


class _ScriptedPullChannelClose:
    """Runs each pull channel close by the next step: fail, hold, or close.

    ``fail_with_open_call`` opens a task stream call first, so the failed close
    leaves a call active on the pull loop. Attempts after the script close for real.
    """

    def __init__(self, monkeypatch: pytest.MonkeyPatch, steps: list[str]) -> None:
        self.steps = list(steps)
        self.thread_ids: list[int] = []
        self.attempted = threading.Condition()
        self.held = threading.Event()
        self.release = threading.Event()
        self.open_call: asyncio.Future[grpc.StatusCode] | None = None
        self._monkeypatch = monkeypatch
        self._create_channel = pull_worker_module.outbound_worker_task_channel
        monkeypatch.setattr(
            pull_worker_module,
            "outbound_worker_task_channel",
            self._create_scripted_channel,
        )

    def _create_scripted_channel(self, *args: Any, **kwargs: Any) -> grpc.aio.Channel:
        channel = self._create_channel(*args, **kwargs)
        scripted_close = functools.partial(self._close, channel, channel.close)
        self._monkeypatch.setattr(channel, "close", scripted_close)
        return channel

    async def _close(
        self,
        channel: grpc.aio.Channel,
        close: Callable[..., Awaitable[None]],
        *args: Any,
        **kwargs: Any,
    ) -> None:
        with self.attempted:
            self.thread_ids.append(threading.get_ident())
            attempt = len(self.thread_ids)
            self.attempted.notify_all()
        step = self.steps.pop(0) if self.steps else "close"
        if step == "fail_with_open_call":
            stub = dex_pb2_grpc.WorkerTaskServiceStub(channel)  # type: ignore[no-untyped-call]
            self.open_call = asyncio.ensure_future(stub.PollWorkerTask().code())
            step = "fail"
        if step == "fail":
            raise OSError(f"pull channel close {attempt}")
        if step == "hold":
            self.held.set()
            await asyncio.to_thread(self.release.wait, 30)
        await close(*args, **kwargs)

    def wait_for_attempts(self, count: int) -> None:
        with self.attempted:
            assert self.attempted.wait_for(
                lambda: len(self.thread_ids) >= count, timeout=10
            ), f"pull channel close attempts {len(self.thread_ids)} < {count}"


def _run_with_hard_timeout(scenario: Callable[[], None], timeout: float = 60) -> None:
    """Run ``scenario`` on a daemon thread, so a hang fails instead of blocking."""
    failures: list[BaseException] = []
    thread = _call_in_thread(scenario, failures)
    thread.start()
    thread.join(timeout)
    assert not thread.is_alive(), f"scenario did not finish within {timeout} seconds"
    if failures:
        raise failures[0]


def _rejecting_sync_worker(flow_port: int) -> Worker:
    return Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(
                max_concurrent_tasks=2, stop_on_permanent_stream_rejection=True
            ),
            server_address=f"127.0.0.1:{flow_port}",
        ),
    )


@pytest.mark.parametrize("failed_closes", [1, 2])
def test_sync_worker_start_keeps_rejection_when_pull_channel_close_fails(
    failed_closes: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    close = _ScriptedPullChannelClose(monkeypatch, ["fail"] * failed_closes)
    try:
        _run_with_hard_timeout(
            lambda: _start_keeps_rejection_when_close_fails(close, failed_closes)
        )
    finally:
        close.release.set()


def _start_keeps_rejection_when_close_fails(
    close: _ScriptedPullChannelClose, failed_closes: int
) -> None:
    service = SyncService(poll_rejection=grpc.StatusCode.PERMISSION_DENIED)
    flow_server, flow_port = _start_flow_server(service)
    try:
        worker = _rejecting_sync_worker(flow_port)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            # The loop closes once, then retries once itself.
            close.wait_for_attempts(2)
            if failed_closes == 2:
                start_thread.join(timeout=0.5)
                assert start_thread.is_alive(), "start waits for a later close"
                worker.close()
                assert worker._state == "closed"
            start_thread.join(timeout=10)
            assert not start_thread.is_alive()
            assert [type(failure) for failure in failures] == [PullRegistrationError]
            assert len(close.thread_ids) == failed_closes + 1
            assert set(close.thread_ids) == {start_thread.ident}
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_sync_worker_stop_waits_for_a_held_pull_channel_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    close = _ScriptedPullChannelClose(monkeypatch, ["hold"])
    try:
        _run_with_hard_timeout(lambda: _stop_waits_for_a_held_close(close))
    finally:
        close.release.set()


def _stop_waits_for_a_held_close(close: _ScriptedPullChannelClose) -> None:
    flow_server, flow_port = _start_flow_server(SyncService())
    try:
        worker = _sync_worker(flow_port)
        worker._pull_channel_close_timeout_seconds = 0.5
        failures: list[BaseException] = []
        stop_failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        stop_thread = _call_in_thread(worker.stop, stop_failures)
        try:
            worker.wait_pull_registered(timeout=5)
            with pytest.raises(TimeoutError):
                worker.stop()
            assert close.held.is_set()
            assert worker._state == "stop_failed"
            stop_thread.start()
            stop_thread.join(timeout=0.2)
            assert stop_thread.is_alive(), "stop returned before the channel closed"
            close.release.set()
            _join_started_threads(stop_thread, start_thread)
            assert not stop_thread.is_alive() and not start_thread.is_alive()
            assert stop_failures == [] and failures == []
            # The second stop joined the held close instead of closing again.
            assert len(close.thread_ids) == 1
            assert worker._state == "stopped"
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            close.release.set()
            _join_started_threads(stop_thread, start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_sync_worker_stop_retries_a_failed_first_pull_channel_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    close = _ScriptedPullChannelClose(monkeypatch, ["fail"])
    try:
        _run_with_hard_timeout(lambda: _stop_retries_a_failed_first_close(close))
    finally:
        close.release.set()


def _stop_retries_a_failed_first_close(close: _ScriptedPullChannelClose) -> None:
    flow_server, flow_port = _start_flow_server(SyncService())
    try:
        worker = _sync_worker(flow_port)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            worker.wait_pull_registered(timeout=5)
            worker.stop()
            assert worker._state == "stopped"
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert [str(failure) for failure in failures] == ["pull channel close 1"]
            assert close.thread_ids == [start_thread.ident] * 2
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_sync_worker_retries_a_failed_pull_channel_close_on_the_pull_loop(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The first close fails with a call still open, the second in stop's retry.
    close = _ScriptedPullChannelClose(monkeypatch, ["fail_with_open_call", "fail"])
    try:
        _run_with_hard_timeout(lambda: _retries_a_failed_close_on_the_pull_loop(close))
    finally:
        close.release.set()


def _retries_a_failed_close_on_the_pull_loop(close: _ScriptedPullChannelClose) -> None:
    flow_server, flow_port = _start_flow_server(SyncService())
    try:
        worker = _sync_worker(flow_port)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            worker.wait_pull_registered(timeout=5)
            with pytest.raises(OSError, match="pull channel close 2"):
                worker.stop()
            assert worker._state == "stop_failed"
            assert start_thread.is_alive(), "the pull loop waits for its channel"
            # The retry must not drive a loop on a thread that already runs one.
            asyncio.run(_close_worker(worker))
            assert worker._state == "closed"
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert [str(failure) for failure in failures] == ["pull channel close 1"]
            assert close.thread_ids == [start_thread.ident] * 3
            open_call = close.open_call
            assert open_call is not None and open_call.done()
            assert not open_call.cancelled()
            assert open_call.result() is grpc.StatusCode.CANCELLED
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


async def _close_worker(worker: Worker) -> None:
    worker.close()


def test_sync_worker_close_from_another_event_loop_stops_the_pull_loop() -> None:
    _run_with_hard_timeout(_close_from_another_event_loop_stops_the_pull_loop)


def _close_from_another_event_loop_stops_the_pull_loop() -> None:
    flow_server, flow_port = _start_flow_server(SyncService())
    try:
        worker = _sync_worker(flow_port)
        failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        try:
            worker.wait_pull_registered(timeout=5)
            asyncio.run(_close_worker(worker))
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert failures == []
            assert worker._state == "closed"
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            _join_started_threads(start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


def test_sync_worker_failed_first_drain_fails_stop_and_stays_retryable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _run_with_hard_timeout(lambda: _failed_first_drain_stays_retryable(monkeypatch))


def _failed_first_drain_stays_retryable(monkeypatch: pytest.MonkeyPatch) -> None:
    flow_server, flow_port = _start_flow_server(SyncService())
    try:
        worker = _sync_worker(flow_port)
        drain = worker._pull._drain_stopped_streams
        drain_failures = [OSError("first drain failed")]

        async def fail_first_drain() -> None:
            if drain_failures:
                raise drain_failures.pop()
            await drain()

        monkeypatch.setattr(worker._pull, "_drain_stopped_streams", fail_first_drain)
        failures: list[BaseException] = []
        stop_failures: list[BaseException] = []
        start_thread = _start_worker_thread(worker, failures)
        stop_thread = _call_in_thread(worker.stop, stop_failures)
        try:
            worker.wait_pull_registered(timeout=5)
            stop_thread.start()
            stop_thread.join(timeout=5)
            assert not stop_thread.is_alive(), "stop hung after a failed drain"
            assert [str(failure) for failure in stop_failures] == ["first drain failed"]
            assert worker._state == "stop_failed"
            assert start_thread.is_alive(), "the pull loop still runs"
            worker.stop()
            start_thread.join(timeout=5)
            assert not start_thread.is_alive()
            assert failures == []
            assert worker._state == "stopped"
            assert worker._pull._unclosed_outbound_channel is None
        finally:
            _join_started_threads(stop_thread, start_thread)
            worker.close()
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


_SIGINT_AFTER_REGISTRATION = """
import os
import signal
import sys
import threading

sys.path.insert(0, sys.argv[1])
from test_worker_startup import SyncService, _start_flow_server, _sync_worker

server, port = _start_flow_server(SyncService())
try:
    worker = _sync_worker(port)

    def interrupt_after_registration() -> None:
        worker.wait_pull_registered(timeout=10)
        os.kill(os.getpid(), signal.SIGINT)

    threading.Thread(target=interrupt_after_registration, daemon=True).start()
    try:
        worker.start()
    except KeyboardInterrupt:
        print(worker._state, worker._pull._unclosed_outbound_channel is None)
finally:
    server.stop(grace=None).wait(timeout=5)
"""


def test_sync_worker_start_ends_on_sigint_after_registration() -> None:
    completed = _run_child_script(_SIGINT_AFTER_REGISTRATION)
    assert completed.stdout.split() == ["stopped", "True"], completed.stderr


_SIGINT_DURING_CLOSE_RETRY = """
import json
import os
import signal
import sys
import threading

import pytest

sys.path.insert(0, sys.argv[1])
from test_worker_startup import (
    SyncService,
    _ScriptedPullChannelClose,
    _call_in_thread,
    _start_flow_server,
    _start_worker_thread,
    _sync_worker,
)

close = _ScriptedPullChannelClose(pytest.MonkeyPatch(), ["fail", "hold"])
server, port = _start_flow_server(SyncService())
try:
    worker = _sync_worker(port)
    failures = []
    start_thread = _start_worker_thread(worker, failures)
    worker.wait_pull_registered(timeout=10)

    def interrupt_held_retry() -> None:
        close.held.wait(timeout=10)
        os.kill(os.getpid(), signal.SIGINT)

    threading.Thread(target=interrupt_held_retry, daemon=True).start()
    result = {}
    try:
        worker.stop()
    except KeyboardInterrupt:
        result["interrupted_state"] = worker._state
    stop_failures = []
    second_stop = _call_in_thread(worker.stop, stop_failures)
    second_stop.start()
    second_stop.join(timeout=0.5)
    result["second_stop_waited"] = second_stop.is_alive()
    close.release.set()
    second_stop.join(timeout=10)
    start_thread.join(timeout=10)
    result["close_attempts"] = len(close.thread_ids)
    result["state"] = worker._state
    result["stop_failures"] = [str(failure) for failure in stop_failures]
    result["start_failures"] = [str(failure) for failure in failures]
    result["start_ended"] = not start_thread.is_alive()
    print(json.dumps(result, sort_keys=True))
finally:
    close.release.set()
    server.stop(grace=None).wait(timeout=5)
"""


def test_sync_worker_interrupted_close_retry_is_joined_by_the_next_stop() -> None:
    completed = _run_child_script(_SIGINT_DURING_CLOSE_RETRY)
    assert json.loads(completed.stdout) == {
        "interrupted_state": "stop_failed",
        "second_stop_waited": True,
        "close_attempts": 2,
        "state": "stopped",
        "stop_failures": [],
        "start_failures": ["pull channel close 1"],
        "start_ended": True,
    }, completed.stderr


def _run_child_script(script: str) -> subprocess.CompletedProcess[str]:
    # A child process, so a SIGINT cannot reach the test runner.
    completed = subprocess.run(
        [sys.executable, "-c", script, str(Path(__file__).parent)],
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert completed.returncode == 0, completed.stderr
    return completed


def test_async_worker_retries_failed_channel_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    asyncio.run(_async_worker_retries_failed_channel_close(monkeypatch))


async def _async_worker_retries_failed_channel_close(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async with _worker_with_pending_startup_rpc("GetServerInfo") as (
        worker,
        worker_task,
        _,
    ):
        close_channel = worker._flow_channel.close
        failures = [RuntimeError("channel close failed")]

        async def fail_first_channel_close(*args: Any, **kwargs: Any) -> Any:
            if failures:
                raise failures.pop()
            return await close_channel(*args, **kwargs)

        monkeypatch.setattr(worker._flow_channel, "close", fail_first_channel_close)
        with pytest.raises(RuntimeError, match="channel close failed"):
            await asyncio.wait_for(worker.close(), timeout=5)
        assert worker._state == "stopping"
        assert not worker._stopped.is_set()
        assert worker._shutdown_task is None

        # A failed attempt whose done callback has not run yet must not be reused.
        stale_attempt: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        stale_attempt.set_exception(RuntimeError("stale shutdown failure"))
        worker._shutdown_task = stale_attempt
        await asyncio.wait_for(worker.close(), timeout=5)
        await asyncio.wait_for(worker_task, timeout=5)
        assert worker._state == "closed"
        assert worker._stopped.is_set()
        assert worker._flow_channel.get_state() == grpc.ChannelConnectivity.SHUTDOWN


@pytest.mark.parametrize("is_async", [False, True])
@pytest.mark.parametrize(
    "code", [grpc.StatusCode.PERMISSION_DENIED, grpc.StatusCode.INVALID_ARGUMENT]
)
def test_registration_waiter_settles_when_every_stream_is_rejected(
    is_async: bool, code: grpc.StatusCode
) -> None:
    asyncio.run(
        _registration_waiter_settles_when_every_stream_is_rejected(is_async, code)
    )


async def _registration_waiter_settles_when_every_stream_is_rejected(
    is_async: bool, code: grpc.StatusCode
) -> None:
    service = SyncService(poll_rejection=code)
    flow_server, flow_port = _start_flow_server(service)
    options = WorkerOptions(
        pull=PullWorkerOptions(max_concurrent_tasks=2),
        server_address=f"127.0.0.1:{flow_port}",
    )
    try:
        if is_async:
            async_worker = AsyncWorker(
                Registry((IndexedFlow(),), allow_async_handlers=True),
                MemoryBlobCache(),
                options,
            )
            worker_task = asyncio.create_task(async_worker.start())
            try:
                with pytest.raises(PullRegistrationError) as rejected:
                    await async_worker.wait_pull_registered(timeout=5)
                assert not async_worker.pull_registration_state().is_ready
            finally:
                await async_worker.stop()
                await asyncio.wait_for(worker_task, timeout=5)
        else:
            worker = Worker(Registry((IndexedFlow(),)), MemoryBlobCache(), options)
            thread = threading.Thread(target=worker.start)
            thread.start()
            try:
                with pytest.raises(PullRegistrationError) as rejected:
                    await asyncio.to_thread(worker.wait_pull_registered, 5)
                assert not worker.pull_registration_state().is_ready
            finally:
                await asyncio.to_thread(worker.stop)
                thread.join(timeout=5)
            assert not thread.is_alive()
        assert cast(grpc.RpcError, rejected.value.error).code() == code
    finally:
        flow_server.stop(grace=None).wait(timeout=5)


@pytest.mark.parametrize(("max_concurrent_tasks", "max_workers"), [(0, 100), (8, 8)])
def test_worker_handler_pool_follows_the_ceiling_and_starts_threads_on_demand(
    max_concurrent_tasks: int, max_workers: int
) -> None:
    worker = Worker(
        Registry((IndexedFlow(),)),
        MemoryBlobCache(),
        WorkerOptions(
            pull=PullWorkerOptions(max_concurrent_tasks=max_concurrent_tasks),
            server_address="127.0.0.1:1",
        ),
    )
    try:
        executor = worker._executor
        assert executor._max_workers == max_workers
        assert len(executor._threads) == 0
        for _ in range(3):
            executor.submit(lambda: None).result(timeout=5)
        # Sequential handlers reuse the idle thread instead of starting new ones.
        assert len(executor._threads) == 1
    finally:
        worker.close()


def _start_flow_server(service: SyncService) -> tuple[grpc.Server, int]:
    server = grpc.server(ThreadPoolExecutor(max_workers=6))
    dex_pb2_grpc.add_FlowServiceServicer_to_server(  # type: ignore[no-untyped-call]
        service,
        server,
    )
    dex_pb2_grpc.add_WorkerTaskServiceServicer_to_server(  # type: ignore[no-untyped-call]
        service, server
    )
    port = server.add_insecure_port("127.0.0.1:0")
    if port == 0:
        raise RuntimeError("cannot bind test FlowService")
    server.start()
    return server, port
