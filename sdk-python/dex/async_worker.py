# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from __future__ import annotations

import asyncio
import logging
from types import TracebackType

import grpc
from google.protobuf import empty_pb2

from dex._async_value_hydrator import AsyncValueHydrator
from dex._async_worker_dispatcher import AsyncWorkerDispatcher
from dex._credential_transport import AsyncCredentialRunner, async_channel
from dex._flow_definition_upload import (
    flow_definition_uploader,
    prepare_flow_definitions,
    upload_worker_flow_definitions_async,
)
from dex._flow_service_tls import flow_service_transport
from dex._pull_worker import (
    PullWorkerRuntime,
    is_failed_attempt,
    resolve_app_worker_id,
)
from dex._server_protocol import (
    NegotiatedServerProtocol,
    negotiate_server_protocol,
    sdk_version,
    server_info_request_error,
)
from dex._payload_message_codec import AsyncPayloadMessageCodec
from dex._value_mapper import ValueMapper
from dex.blob_cache import BlobCache
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc
from dex.flow import Registry
from dex.pull_registration import PullRegistrationState, PullSlotStreamState
from dex.worker_options import WorkerOptions

_LOGGER = logging.getLogger(__name__)


class AsyncWorker:
    """Host asynchronous Step and RPC handlers through outbound pull streams.

    A Worker is one-shot. Await ``start`` in a background task because it waits for
    termination, and await ``stop`` or ``close`` during shutdown. Workers need
    only an outbound connection to the Dex Server. Application handlers
    may overlap on the event loop and must avoid blocking operations.

    Attributes:
        registry: The Flow Registry served by this Worker.
        blob_cache: The shared cache used to hydrate large values.
        options: The effective WorkerOptions.

    Examples:
        >>> async with AsyncWorker(registry, cache) as worker:
        ...     task = asyncio.create_task(worker.start())
        ...     await worker.stop()
        ...     await task
    """

    def __init__(
        self,
        registry: Registry,
        blob_cache: BlobCache,
        options: WorkerOptions | None = None,
    ) -> None:
        """Construct an AsyncWorker without starting its outbound pull streams.

        Args:
            registry: A Registry created with ``allow_async_handlers=True``.
            blob_cache: An open cache shared for asynchronous value hydration.
            options: Networking, startup, and bearer credential options;
                ``None`` uses defaults and sends no authorization metadata.

        Raises:
            ValueError: If the pull Worker ID or configured TLS address, server
                name, or CA bundle is invalid, or default roots cannot be loaded.
                Also raised when a configured Flow definition cannot be loaded
                or two Flow definitions describe the same Flow type. Also raised
                when ``payload_encryption`` would encrypt the Attribute of an
                Action condition.

        .. versionchanged:: 1.45.0
           Loads ``flow_definition_paths`` and ``flow_definitions`` and raises
           ``ValueError`` for an invalid or duplicate Flow definition.

        .. versionchanged:: 1.45.16
           Applies ``options.payload_encryption`` with a ``PayloadCodec`` or an
           ``AsyncPayloadCodec``.
        """
        self.registry = registry
        self.blob_cache = blob_cache
        self.options = options or WorkerOptions()
        self._flow_definitions = prepare_flow_definitions(
            self.options.flow_definition_paths, self.options.flow_definitions
        )
        transport = flow_service_transport(
            self.options.server_address, self.options.flow_service_tls
        )
        app_worker_id = resolve_app_worker_id(registry, self.options.pull)
        self._state = "created"
        self._credential_runner = (
            AsyncCredentialRunner(self.options.credential)
            if self.options.credential is not None
            else None
        )
        self._flow_channel = async_channel(
            self.options.server_address,
            self._credential_runner,
            transport=transport,
            grpc_max_message_bytes=self.options.grpc_max_message_bytes,
        )
        self._flow_service = dex_pb2_grpc.FlowServiceStub(  # type: ignore[no-untyped-call]
            self._flow_channel
        )
        self._sdk_version = sdk_version()
        self._server_protocol = NegotiatedServerProtocol()
        values = ValueMapper(registry.codec_registry)
        payloads = AsyncPayloadMessageCodec(self.options.payload_encryption, registry)
        payloads.transformer.require_plaintext_action_conditions()
        dispatcher = AsyncWorkerDispatcher(
            registry,
            values,
            AsyncValueHydrator(self._flow_service, blob_cache, payloads),
            self._server_protocol,
        )
        self._has_start_called = False
        self._pull = PullWorkerRuntime(
            registry,
            dispatcher,
            self.options.pull,
            self.options.server_address,
            None,
            app_worker_id,
            self._credential_runner,
            transport=transport,
            grpc_max_message_bytes=self.options.grpc_max_message_bytes,
            frame_payloads=payloads,
        )
        self._stopped = asyncio.Event()
        self._upload_task: asyncio.Future[None] | None = None
        self._shutdown_task: asyncio.Future[None] | None = None
        self._close_requested = False
        self._is_flow_channel_closed = False

    async def __aenter__(self) -> AsyncWorker:
        """Return this Worker for asynchronous context-manager use.

        Entering does not start outbound task streams.

        Returns:
            This AsyncWorker instance.
        """
        return self

    async def __aexit__(
        self,
        exception_type: type[BaseException] | None,
        exception: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the Worker when leaving an asynchronous context block.

        Args:
            exception_type: The active exception type, if any.
            exception: The active exception value, if any.
            traceback: The active traceback, if any.
        """
        await self.close()

    async def start(self) -> None:
        """Negotiate protocol, synchronize Attribute indexes, and serve.

        ``start`` may be awaited exactly once. It contacts FlowService before
        opening outbound task streams and completes only after ``stop``
        terminates those streams.
        Permanent pull stream rejections raise PullRegistrationError when
        stop_on_permanent_stream_rejection is enabled; otherwise streams retry.

        .. versionchanged:: 1.35.0
           Requires Server protocol 4 and fails above matching.maxConcurrentTasksCap.

        .. versionchanged:: 1.45.0
           Uploads the configured Flow definitions before opening task streams.
           An upload failure is logged as a warning and does not fail start.

        .. versionchanged:: 1.45.1
           Fails before opening task streams when ``PullWorkerOptions.task_queue``
           names a task queue and the Server protocol is older than version 5.

        .. versionchanged:: 1.45.7
           The matching.maxConcurrentTasksCap failure applies to an explicit
           ``max_concurrent_tasks`` of a fixed Worker. An unset
           ``max_concurrent_tasks``, or any value of an adaptive Worker, is
           clamped to the cap with a warning instead. See
           ``PullWorkerOptions.min_open_slots``.

        .. versionchanged:: 1.45.9
           If ``stop`` or ``close`` occurs during startup, no task stream opens.
           Cancellation of the start task also releases resources.

        Raises:
            PullRegistrationError: A permanent stream rejection stops this Worker.
            RuntimeError: If lifecycle state is invalid, Server protocol 4 is
                unsupported, a named task queue needs Server protocol 5,
                concurrency exceeds matching.maxConcurrentTasksCap, the cap
                leaves no room for ``reserved_rpc_tasks`` or
                ``min_open_slots``, or index synchronization fails.
        """
        if self._has_start_called:
            raise RuntimeError("Worker can only start once")
        self._has_start_called = True
        start_error: BaseException | None = None
        try:
            await self._start()
        except asyncio.CancelledError as failure:
            # Channel shutdown cancels RPCs without a cancellation request on the start task.
            task = asyncio.current_task()
            if (task is not None and task.cancelling()) or self._state not in (
                "stopping",
                "stopped",
                "closed",
            ):
                start_error = failure
                raise
        except BaseException as failure:
            start_error = failure
            raise
        finally:
            self._pull.registration.finish_start(start_error)
            if self._state in ("starting", "uploading", "running"):
                await self._stop_after_start_ends(start_error)
            elif (
                self._state == "stopping"
                and start_error is not None
                and not isinstance(start_error, asyncio.CancelledError)
            ):
                # A concurrent stop may have failed; finish or retry its shutdown.
                await self._stop_after_start_ends(start_error)

    async def _stop_after_start_ends(self, start_error: BaseException | None) -> None:
        try:
            await self.stop()
        except Exception:
            if start_error is None:
                raise
            # The start failure stays primary; a later stop or close retries cleanup.
            _LOGGER.warning(
                "cannot finish AsyncWorker shutdown after start failed", exc_info=True
            )

    async def wait_pull_registered(self, timeout: float | None = None) -> None:
        """Wait until the required execution slot kinds have registered.

        Start the Worker separately before waiting, or start it concurrently.
        Readiness requires one STEP_AND_RPC stream and, when RPC reservation is
        configured, one RPC_ONLY stream. Successful registration latches after stop. Use
        pull_registration_state for subsequent readiness probes. A permanent
        rejection before readiness raises PullRegistrationError only when no
        other stream is registered for that slot kind. Startup failures wake waiters.
        When the first registration reports a Server per-Worker limit below
        ``max_concurrent_tasks``, every waiter raises that limit error and the
        Worker never becomes ready.
        Multiple callers may wait independently, including before start.

        .. versionchanged:: 1.35.0
           Readiness tracks STEP_AND_RPC and RPC_ONLY slot kinds instead of Flow queues.

        .. versionchanged:: 1.45.7
           The limit error applies to an explicit ``max_concurrent_tasks`` of a
           fixed Worker. Other Workers clamp to the limit and become ready. A
           clamp that leaves no RPC-only slot drops the RPC_ONLY requirement.

        Args:
            timeout: Maximum seconds to wait; None waits indefinitely.

        Raises:
            PullRegistrationError: A slot kind is permanently rejected before readiness.
            TimeoutError: The timeout expires.
            asyncio.CancelledError: The calling task is canceled; the Worker keeps running.
            RuntimeError: The Worker stops before readiness, or
                ``max_concurrent_tasks`` exceeds the Server's
                ``matching.maxConcurrentTasksCap``.
            BaseException: The original startup failure, if start fails.

        Examples:
            >>> start_task = asyncio.create_task(worker.start())

            >>> await worker.wait_pull_registered(timeout=30)
            >>> is_ready = worker.pull_registration_state().is_ready
        """
        await self._pull.registration.wait_async(timeout)

    @property
    def pull_reserved_rpc_declines(self) -> int:
        """Return the deprecated reserved RPC decline counter, always zero.

        Reserved RPC capacity uses RPC_ONLY slots. Steps are never declined for
        capacity. This property remains available for source compatibility and
        is safe to read concurrently, including after stop.

        .. versionchanged:: 1.35.0
           Deprecated; RPC_ONLY slots replace capacity declines, so this returns zero.

        Returns:
            Zero.

        Examples:
            >>> declines = worker.pull_reserved_rpc_declines
        """
        return self._pull.reserved_rpc_declines

    def pull_registration_state(self) -> PullRegistrationState:
        """Return an immutable snapshot of execution slot kind registrations.

        Transient failures, reconnects, and stop preserve initial readiness.
        A permanent rejection makes readiness false only while that slot kind has no
        registered stream. Re-registration clears its error. Calls are safe
        concurrently with start, stop, and other waiters. See wait_pull_registered
        for an example.

        Returns:
            Current state grouped by STEP_AND_RPC and, when configured, RPC_ONLY.
        """
        return self._pull.registration.snapshot()

    def pull_slot_stream_state(self) -> PullSlotStreamState:
        """Return an independent snapshot of the Worker's slot streams.

        Use it to observe how many Server streams the Worker holds and how many
        of them are busy, for example in a debug endpoint or a periodic log
        line. It is most useful for an adaptive Worker, whose
        ``PullWorkerOptions.min_open_slots`` is below ``max_concurrent_tasks``
        and whose stream count varies with load. It is safe to call from any
        thread or task, before, during, or after ``start`` and ``stop``, and it
        never waits for the network. Readiness is separate: use
        ``pull_registration_state`` or ``wait_pull_registered`` for probes.
        Before start the counts are zero and the capacities come from the
        options; the first registration may lower them to the Server cap.

        Returns:
            A frozen ``PullSlotStreamState`` copy of the current counts,
            capacities, and counters.

        Examples:
            >>> state = worker.pull_slot_stream_state()
            >>> logger.info("open=%d busy=%d", state.open, state.busy)

        .. versionadded:: 1.45.7
        """
        return self._pull.slot_stream_state()

    async def _start(self) -> None:
        if self._state != "created":
            raise RuntimeError(f"AsyncWorker cannot start from state {self._state}")
        self._state = "starting"
        try:
            server_info = await self._flow_service.GetServerInfo(
                empty_pb2.Empty(),
                timeout=self.options.attribute_index_sync_timeout.total_seconds(),
            )
        except grpc.RpcError as failure:
            if self._state != "starting":
                return
            raise server_info_request_error(self._sdk_version, failure) from failure
        except Exception as failure:
            if self._state != "starting":
                return
            raise RuntimeError("cannot get Dex server info") from failure
        if self._state != "starting":
            return
        self._server_protocol.record_version(
            negotiate_server_protocol(server_info, self._sdk_version)
        )
        self._server_protocol.require_named_task_queue_support(
            self.options.pull.task_queue
        )
        try:
            await self._flow_service.SyncAttributeIndexes(
                pb.SyncAttributeIndexRequest(
                    attribute_indexes=dict(self.registry._attribute_indexes)
                ),
                timeout=self.options.attribute_index_sync_timeout.total_seconds(),
            )
        except Exception as failure:
            if self._state != "starting":
                return
            raise RuntimeError("cannot synchronize Attribute indexes") from failure
        if self._state != "starting":
            return
        self._state = "uploading"
        self._upload_task = asyncio.ensure_future(
            upload_worker_flow_definitions_async(
                lambda request, timeout: self._flow_service.UploadFlowDefinitions(
                    request, timeout=timeout
                ),
                self._flow_definitions,
                self.registry._registered_flows.keys(),
                flow_definition_uploader(self._sdk_version),
                self.options.attribute_index_sync_timeout.total_seconds(),
            )
        )
        try:
            await self._upload_task
        finally:
            self._upload_task = None
        if self._state != "uploading":
            return
        self._state = "running"
        await self._pull.run(defer_outbound_close_failure=True)

    async def stop(self) -> None:
        """Drain handlers and release asynchronous channel resources.

        Calls before ``start`` and repeated calls after shutdown are safe. Pull
        mode drains for ``PullWorkerOptions.stop_drain_timeout`` (30 seconds by
        default), then cancels active tasks and waits for handlers to return.
        Idle streams half-close immediately. Busy streams send final output before
        half-closing. Tasks received after stop begins are dropped without running
        handlers. A timed-out busy stream is reset before cancellation.
        Half-closed streams keep reading server frames until EOF or the remaining drain
        deadline before the channel closes. When the deadline expires, every stream
        that is still open is reset, even one blocked on a send or without Server EOF,
        so stop returns once handlers return. The Server may count a task it sent in
        that window as an attempt that may have run.
        One exception applies to a stream whose final output was queued or written
        but not yet confirmed by Server EOF or by the next assignment. Such a stream
        is not reset at the drain deadline, even if its handler finished or it
        already half-closed. It gets up to 5 more seconds to send the output,
        half-close, and receive Server EOF, and is reset after that. Stop can
        therefore return up to 5 seconds after the drain deadline.

        The Worker refuses new tasks as soon as ``stop`` is called, before it
        first waits. Concurrent ``stop`` and ``close`` calls share one shutdown
        and wait for it to finish. The Worker reports stopped only after its
        pull streams and both gRPC channels are closed.

        While the event loop keeps running, canceling the calling task does not
        cancel the shutdown. A directly canceled caller receives
        ``asyncio.CancelledError``, and an ``asyncio.wait_for`` caller receives
        ``TimeoutError``, while the shutdown keeps running in the background.
        Await ``stop`` or ``close`` again before leaving the event loop so the
        shutdown can finish. If the event loop cancels the shutdown itself, for
        example when ``asyncio.run`` exits, the Worker closes what it can
        without waiting and stays not stopped.

        If a shutdown step fails, every call waiting on that shutdown raises the
        error and the Worker stays not stopped. A later ``stop`` or ``close``
        retries only the steps that did not finish. The credential refresh
        runner is closed on every attempt. It refuses new token requests, but a
        synchronous ``Credential.token`` call that is already running may still
        return later on its thread.

        Raises:
            asyncio.CancelledError: The calling task is canceled; shutdown continues.
            Exception: A shutdown step failed; call ``stop`` or ``close`` again to retry.

        .. versionchanged:: 1.35.0
           Unstarted tasks return to Dex without consuming a retry.

        .. versionchanged:: 1.45.19
           Canceling a ``stop`` or ``close`` call no longer interrupts shutdown.
           Later calls wait until the pull streams and both gRPC channels are
           closed. A failed shutdown step is retried by the next call.
        """
        self._pull.stop_accepting_tasks()
        if self._state in ("stopped", "closed"):
            return
        self._state = "stopping"
        if self._upload_task is not None:
            self._upload_task.cancel()
        shutdown = self._shutdown_task
        if shutdown is None or is_failed_attempt(shutdown):
            shutdown = asyncio.ensure_future(self._release_resources())
            shutdown.add_done_callback(self._finish_shutdown_attempt)
            self._shutdown_task = shutdown
        await asyncio.shield(shutdown)

    async def _release_resources(self) -> None:
        try:
            await self._pull.stop()
            await self._pull.close_outbound_channel()
            if not self._is_flow_channel_closed:
                await self._flow_channel.close(None)
                self._is_flow_channel_closed = True
        except asyncio.CancelledError:
            await self._close_flow_channel_best_effort()
            raise
        finally:
            if self._credential_runner is not None:
                self._credential_runner.close()
        self._state = "closed" if self._close_requested else "stopped"
        self._stopped.set()

    async def _close_flow_channel_best_effort(self) -> None:
        if self._is_flow_channel_closed:
            return
        try:
            await self._flow_channel.close(None)
            self._is_flow_channel_closed = True
        except Exception:
            _LOGGER.warning("cannot close the Worker channel", exc_info=True)

    def _finish_shutdown_attempt(self, attempt: asyncio.Future[None]) -> None:
        if is_failed_attempt(attempt) and self._shutdown_task is attempt:
            self._shutdown_task = None

    async def close(self) -> None:
        """Stop the AsyncWorker and permanently mark it closed.

        Uses the same shutdown contract as stop: idle streams half-close, busy
        streams send final output before half-closing, and later tasks are dropped.
        A handler exceeding the drain timeout has its stream reset.
        Pull streams finish their bounded EOF wait before the channel closes; a
        stream still open at the deadline is reset.
        Repeated calls are safe; a closed Worker cannot be started again.
        The Worker reports closed only after shutdown has closed its pull
        streams and both gRPC channels. Cancellation, retry, and event-loop
        rules are the same as for ``stop``. While the event loop keeps running,
        a canceled ``close`` call does not cancel the shutdown, and the Worker
        becomes closed when it finishes. Await ``close`` again before leaving
        the event loop.

        Raises:
            asyncio.CancelledError: The calling task is canceled; shutdown continues.
            Exception: A shutdown step failed; call ``close`` again to retry.

        .. versionchanged:: 1.45.19
           Canceling a ``close`` call no longer leaves the Worker half closed.
           A later ``close`` waits until shutdown has finished.
        """
        self._close_requested = True
        await self.stop()
        self._state = "closed"
