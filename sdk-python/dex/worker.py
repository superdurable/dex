# Legacy Materials in this file remain under their original licenses.
# See LEGACY_NOTICES.md.

# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications after the Legacy Cutoff are licensed under the
# Sustainable Use License 1.0.
# Legacy Materials remain under their original licenses.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

import asyncio
import logging
import threading
from collections.abc import Callable
from concurrent.futures import Future, ThreadPoolExecutor
from types import TracebackType
from typing import Any

import grpc
from google.protobuf import empty_pb2

from dex._credential_transport import AsyncCredentialRunner, sync_channel
from dex._flow_definition_upload import (
    flow_definition_uploader,
    prepare_flow_definitions,
    upload_worker_flow_definitions,
)
from dex._flow_service_tls import flow_service_transport
from dex._pull_worker import PullWorkerRuntime, resolve_app_worker_id
from dex._server_protocol import (
    NegotiatedServerProtocol,
    negotiate_server_protocol,
    sdk_version,
    server_info_request_error,
)
from dex._payload_message_codec import AsyncPayloadMessageCodec, PayloadMessageCodec
from dex._value_hydrator import ValueHydrator
from dex._value_mapper import ValueMapper
from dex._worker_dispatcher import WorkerDispatcher
from dex.blob_cache import BlobCache
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc
from dex.flow import Registry
from dex.pull_registration import PullRegistrationState, PullSlotStreamState
from dex.worker_options import _DEFAULT_MAX_CONCURRENT_TASKS, WorkerOptions


_LOGGER = logging.getLogger(__name__)

# Lifecycle states that a failed start or a stop may move to "stopping".
_STARTUP_STATES = ("starting", "uploading", "running")

# How long stop waits for the task stream channel to close before it fails.
_PULL_CHANNEL_CLOSE_TIMEOUT_SECONDS = 30.0


class _ShutdownAttempt:
    """The result of one cleanup run; the Worker's Condition guards its fields."""

    def __init__(self) -> None:
        self.is_finished = False
        self.failure: BaseException | None = None


class Worker:
    """Host synchronous Step and RPC handlers through outbound pull streams.

    A Worker is one-shot. Call ``start`` on a dedicated thread because it blocks,
    then call ``stop`` or ``close`` during shutdown. Workers need only an
    outbound connection to the Dex Server. Handlers run concurrently in a bounded
    thread pool and must synchronize shared application state.

    Attributes:
        registry: The Flow Registry served by this Worker.
        blob_cache: The shared cache used to hydrate large values.
        options: The effective WorkerOptions.

    Examples:
        >>> worker = Worker(registry, cache)
        >>> thread = threading.Thread(target=worker.start, daemon=True)
        >>> thread.start()
        >>> worker.wait_pull_registered(timeout=30)
        >>> worker.stop()
    """

    def __init__(
        self,
        registry: Registry,
        blob_cache: BlobCache,
        options: WorkerOptions | None = None,
    ) -> None:
        """Construct a Worker without starting its outbound pull streams.

        Args:
            registry: A Registry created for synchronous handlers.
            blob_cache: An open cache shared for value hydration.
            options: Networking, startup, and bearer credential options;
                ``None`` uses defaults and sends no authorization metadata.

        Raises:
            ValueError: If the pull Worker ID or configured TLS address, server
                name, or CA bundle is invalid, or default roots cannot be loaded.
                Also raised when a configured Flow definition cannot be loaded
                or two Flow definitions describe the same Flow type. Also raised
                when ``payload_encryption`` would encrypt the Attribute of an
                Action condition.
            TypeError: If ``options.payload_encryption`` holds an
                ``AsyncPayloadCodec``; use ``AsyncWorker`` for it.

        .. versionchanged:: 1.45.0
           Loads ``flow_definition_paths`` and ``flow_definitions`` and raises
           ``ValueError`` for an invalid or duplicate Flow definition.

        .. versionchanged:: 1.45.16
           Applies ``options.payload_encryption``.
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
        self._credential_runner = (
            AsyncCredentialRunner(self.options.credential)
            if self.options.credential is not None
            else None
        )
        app_worker_id = resolve_app_worker_id(registry, self.options.pull)
        # Guards the lifecycle: created, starting, uploading, running, stopping,
        # then stopped, stop_failed, or closed. Waiters wait on it.
        self._lifecycle = threading.Condition()
        self._state = "created"
        self._pull_loop: asyncio.AbstractEventLoop | None = None
        # Set on the pull loop once its channel is closed; the loop ends after it.
        self._pull_channel_closed: asyncio.Event | None = None
        # The one in-flight or last channel close; only a failed one is replaced.
        self._pull_channel_close: Future[None] | None = None
        self._pull_channel_close_timeout_seconds = _PULL_CHANNEL_CLOSE_TIMEOUT_SECONDS
        self._shutdown_attempt = _ShutdownAttempt()
        # The in-flight startup RPC; Stop cancels it under the lifecycle lock.
        self._startup_rpc: grpc.Future[Any] | None = None
        self._has_stop_cancelled_startup_rpc = False
        self._has_stop_preceded_startup_rpc = False
        self._flow_channel = sync_channel(
            self.options.server_address,
            self.options.credential,
            transport=transport,
            grpc_max_message_bytes=self.options.grpc_max_message_bytes,
        )
        self._flow_service = dex_pb2_grpc.FlowServiceStub(  # type: ignore[no-untyped-call]
            self._flow_channel
        )
        self._sdk_version = sdk_version()
        self._server_protocol = NegotiatedServerProtocol()
        values = ValueMapper(registry.codec_registry)
        payload_encryption = self.options.payload_encryption
        payloads = PayloadMessageCodec(payload_encryption, registry)
        payloads.transformer.require_plaintext_action_conditions()
        dispatcher = WorkerDispatcher(
            registry,
            values,
            ValueHydrator(self._flow_service, blob_cache, payloads),
            self._server_protocol,
        )
        # ThreadPoolExecutor starts a thread only when no idle thread can take the handler.
        self._executor = ThreadPoolExecutor(
            max_workers=self.options.pull.max_concurrent_tasks
            or _DEFAULT_MAX_CONCURRENT_TASKS,
            thread_name_prefix="dex-python-handler",
        )
        self._has_start_called = False
        self._pull = PullWorkerRuntime(
            registry,
            dispatcher,
            self.options.pull,
            self.options.server_address,
            self._executor,
            app_worker_id,
            self._credential_runner,
            transport=transport,
            grpc_max_message_bytes=self.options.grpc_max_message_bytes,
            frame_payloads=AsyncPayloadMessageCodec(payload_encryption, registry),
            handler_thread_frame_payloads=payloads,
        )

    def __enter__(self) -> Worker:
        """Return this Worker for synchronous context-manager use.

        Entering does not call ``start``.

        Returns:
            This Worker instance.
        """
        return self

    def __exit__(
        self,
        exception_type: type[BaseException] | None,
        exception: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the Worker when leaving a context-manager block.

        Args:
            exception_type: The active exception type, if any.
            exception: The active exception value, if any.
            traceback: The active traceback, if any.
        """
        self.close()

    def start(self) -> None:
        """Negotiate protocol, synchronize Attribute indexes, and serve.

        ``start`` may be called exactly once. It first contacts FlowService using the
        configured synchronization timeout, then starts outbound
        pull streams and waits until ``stop`` finishes. Permanent stream rejections
        raise PullRegistrationError when stop_on_permanent_stream_rejection is
        enabled; otherwise streams retry.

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

        .. versionchanged:: 1.45.19
           A ``stop`` or ``close`` during protocol negotiation or Attribute index
           synchronization ends those requests instead of waiting for them.
           When the stop cancels an in-flight request, or comes before the next
           one, ``start`` raises ``RuntimeError`` with the message "Worker
           stopped during startup". A request that already failed keeps its
           own error. When ``start`` fails, it releases its resources and still
           raises its original error; a cleanup error is logged, and a later
           ``stop`` or ``close`` retries the cleanup. ``start`` returns only
           after the task stream channel is closed. When a permanent stream
           rejection ends the Worker and the channel fails to close, ``start``
           retries the close once. If that retry also fails, ``start`` waits
           until a later ``stop`` or ``close`` closes the channel. It still
           raises the rejection error.

        Raises:
            PullRegistrationError: A permanent stream rejection stops this Worker.
            RuntimeError: If lifecycle state is invalid, Server protocol 4 is
                unsupported, a named task queue needs Server protocol 5,
                concurrency exceeds matching.maxConcurrentTasksCap, the cap
                leaves no room for ``reserved_rpc_tasks`` or
                ``min_open_slots``, index synchronization fails, or ``stop``
                runs during protocol negotiation or index synchronization.
        """
        with self._lifecycle:
            if self._has_start_called or self._state != "created":
                raise RuntimeError(f"Worker cannot start from state {self._state}")
            self._has_start_called = True
            self._state = "starting"
        start_error: BaseException | None = None
        try:
            self._start()
        except BaseException as failure:
            start_error = failure
            raise
        finally:
            self._pull.registration.finish_start(start_error)

    def wait_pull_registered(self, timeout: float | None = None) -> None:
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
            RuntimeError: The Worker stops before readiness, or
                ``max_concurrent_tasks`` exceeds the Server's
                ``matching.maxConcurrentTasksCap``.
            BaseException: The original startup failure, if start fails.

        Examples:
            >>> start_thread = threading.Thread(target=worker.start)
            >>> start_thread.start()
            >>> worker.wait_pull_registered(timeout=30)
            >>> is_ready = worker.pull_registration_state().is_ready
        """
        self._pull.registration.wait(timeout)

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
        thread, before, during, or after ``start`` and ``stop``, and it never
        waits for the network. Readiness is separate: use
        ``pull_registration_state`` or ``wait_pull_registered`` for probes.
        Before start the counts are zero and the capacities come from the
        options; the first registration may lower them to the Server cap.

        Returns:
            A frozen ``PullSlotStreamState`` copy of the current counts,
            capacities, and counters.

        Examples:
            >>> state = worker.pull_slot_stream_state()
            >>> print(f"open={state.open} busy={state.busy} idle={state.idle}")

        .. versionadded:: 1.45.7
        """
        return self._pull.slot_stream_state()

    def _start(self) -> None:
        attempt = _ShutdownAttempt()
        try:
            self._run_startup()
        finally:
            # A failed or ended start owns cleanup unless a stop took it first.
            cleanup_failure: BaseException | None = None
            try:
                with self._lifecycle:
                    if self._state in _STARTUP_STATES:
                        self._take_shutdown_locked(attempt)
                if self._shutdown_attempt is attempt:
                    self._release_resources(is_stop_requested=False)
            except BaseException as failure:
                cleanup_failure = failure
            finally:
                self._finish_shutdown(attempt, cleanup_failure)
            if cleanup_failure is not None:
                # The start error, if any, wins; a cleanup error is only logged.
                _LOGGER.warning(
                    "dex: release Worker resources after start ended",
                    exc_info=cleanup_failure,
                )

    def _run_startup(self) -> None:
        try:
            self._negotiate_and_sync_attribute_indexes()
        except Exception as failure:
            with self._lifecycle:
                has_stop_ended_rpc = (
                    self._has_stop_cancelled_startup_rpc
                    or self._has_stop_preceded_startup_rpc
                )
            if has_stop_ended_rpc:
                raise RuntimeError("Worker stopped during startup") from failure
            raise
        with self._lifecycle:
            if self._state != "starting":
                raise RuntimeError("Worker stopped during startup")
            self._state = "uploading"
        # Stop closes the channel, which cancels an in-flight upload.
        upload_worker_flow_definitions(
            lambda request, timeout: self._flow_service.UploadFlowDefinitions(
                request, timeout=timeout
            ),
            self._flow_definitions,
            self.registry._registered_flows.keys(),
            flow_definition_uploader(self._sdk_version),
            self.options.attribute_index_sync_timeout.total_seconds(),
        )
        with self._lifecycle:
            if self._state != "uploading":
                return
            self._state = "running"
        asyncio.run(self._run_pull_loop())

    async def _run_pull_loop(self) -> None:
        pull_channel_closed = asyncio.Event()
        # Publishing the loop under the lifecycle lock is the handoff with stop.
        with self._lifecycle:
            if self._state != "running":
                return
            self._pull_loop = asyncio.get_running_loop()
            self._pull_channel_closed = pull_channel_closed
        # A cancelled loop, for example on SIGINT, ends without waiting for the close.
        try:
            await self._pull.run(defer_outbound_close_failure=True)
        except Exception:
            await self._wait_until_pull_channel_closed(pull_channel_closed)
            raise
        else:
            await self._wait_until_pull_channel_closed(pull_channel_closed)
        finally:
            with self._lifecycle:
                self._pull_loop = None
                self._lifecycle.notify_all()

    async def _wait_until_pull_channel_closed(
        self, pull_channel_closed: asyncio.Event
    ) -> None:
        """Keep the pull loop running until its channel closes on this loop."""
        if not self._pull.has_unclosed_outbound_channel:
            return
        closing: Future[None] | None = None
        with self._lifecycle:
            if self._state in _STARTUP_STATES:
                # No stop will close the channel, so the loop retries once itself.
                closing = self._submit_pull_channel_close_locked(
                    asyncio.get_running_loop()
                )
        if closing is not None:
            try:
                await asyncio.wrap_future(closing)
            except Exception:
                _LOGGER.warning(
                    "dex: close the Worker task channel after the pull loop ended",
                    exc_info=True,
                )
        # A failed close waits here until a later stop or close retries it.
        await pull_channel_closed.wait()

    def _submit_pull_channel_close_locked(
        self, pull_loop: asyncio.AbstractEventLoop
    ) -> Future[None]:
        """Return the in-flight pull channel close, or start one on the pull loop.

        A new close starts only when none ran yet or the last one failed.

        Returns:
            The Future of the shared close; it completes on the pull loop.
        """
        closing = self._pull_channel_close
        if closing is not None and (
            not closing.done()
            or (not closing.cancelled() and closing.exception() is None)
        ):
            return closing
        closing = asyncio.run_coroutine_threadsafe(
            self._close_pull_channel_on_pull_loop(), pull_loop
        )
        closing.add_done_callback(lambda _: self._notify_lifecycle())
        self._pull_channel_close = closing
        return closing

    async def _close_pull_channel_on_pull_loop(self) -> None:
        await self._pull.close_outbound_channel()
        pull_channel_closed = self._pull_channel_closed
        if pull_channel_closed is not None:
            pull_channel_closed.set()

    def _call_startup_rpc(self, start_rpc: Callable[[], grpc.Future[Any]]) -> Any:
        """Start one startup RPC as a Future that Stop can cancel, then wait for it.

        Returns:
            The RPC response.

        Raises:
            RuntimeError: Stop ran before the RPC started.
            Exception: The RPC failure, including ``grpc.FutureCancelledError``
                after Stop cancelled it.
        """
        with self._lifecycle:
            if self._state != "starting":
                self._has_stop_preceded_startup_rpc = True
                raise RuntimeError("Worker stopped during startup")
            rpc = start_rpc()
            self._startup_rpc = rpc
        try:
            # Waits without the lifecycle lock, so Stop can cancel the RPC.
            return rpc.result()
        finally:
            with self._lifecycle:
                if self._startup_rpc is rpc:
                    self._startup_rpc = None

    def _negotiate_and_sync_attribute_indexes(self) -> None:
        timeout = self.options.attribute_index_sync_timeout.total_seconds()
        try:
            server_info = self._call_startup_rpc(
                lambda: self._flow_service.GetServerInfo.future(
                    empty_pb2.Empty(), timeout=timeout
                )
            )
        except grpc.RpcError as failure:
            raise server_info_request_error(self._sdk_version, failure) from failure
        except Exception as failure:
            raise RuntimeError("cannot get Dex server info") from failure
        self._server_protocol.record_version(
            negotiate_server_protocol(server_info, self._sdk_version)
        )
        self._server_protocol.require_named_task_queue_support(
            self.options.pull.task_queue
        )
        try:
            self._call_startup_rpc(
                lambda: self._flow_service.SyncAttributeIndexes.future(
                    pb.SyncAttributeIndexRequest(
                        attribute_indexes=dict(self.registry._attribute_indexes)
                    ),
                    timeout=timeout,
                )
            )
        except Exception as failure:
            raise RuntimeError("cannot synchronize Attribute indexes") from failure

    def stop(self) -> None:
        """Drain handlers and release Worker resources.

        Calls before ``start`` and repeated calls after shutdown are safe. Shutdown
        drains for ``PullWorkerOptions.stop_drain_timeout`` (30 seconds by default),
        then requests cancellation and waits for every handler to return. A
        synchronous handler must check ``Context.is_cancellation_requested`` to
        respond promptly to forced shutdown. Call ``stop`` from a thread other
        than the pull Worker's ``start`` thread.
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

        .. versionchanged:: 1.35.0
           Unstarted tasks return to Dex without consuming a retry.

        .. versionchanged:: 1.45.19
           A stop while ``start`` negotiates the Server protocol or synchronizes
           Attribute indexes ends those requests and no longer waits for them.
           A ``stop`` or ``close`` that arrives while another shutdown is in
           progress waits for that shutdown to finish instead of repeating it.
           If that shutdown fails, the waiting calls raise ``RuntimeError`` with
           its failure as the cause, and a later ``stop`` or ``close`` retries
           the cleanup. A stop that arrives before the pull loop starts keeps
           it from opening task streams and no longer waits up to 10 seconds
           for it. ``stop`` returns only after the task stream channel is
           closed. If the first close fails, ``stop`` retries it once; when the
           retry succeeds, ``stop`` returns and ``start`` raises the first close
           error. ``stop`` raises when the retry also fails, or raises
           ``TimeoutError`` when the channel is not closed within 30 seconds.
           A later ``stop`` or ``close`` then waits for a close that is still
           running, or retries a failed one.

        Raises:
            RuntimeError: If called on the pull Worker's ``start`` thread, or
                if a concurrent shutdown that this call waited for failed.
            TimeoutError: The task stream channel did not close within 30
                seconds; call ``stop`` or ``close`` again to keep waiting.
            Exception: A cleanup step, such as the task stream channel close,
                failed; call ``stop`` or ``close`` again to retry it.
        """
        attempt = _ShutdownAttempt()
        failure: BaseException | None = None
        # Entered before taking ownership, so the finally always publishes this attempt.
        try:
            with self._lifecycle:
                if self._state in ("stopped", "closed"):
                    return
                if self._pull.is_loop_thread():
                    raise RuntimeError(
                        "pull Worker.stop() must be called from another thread"
                    )
                if self._state == "stopping":
                    # The first stop, or a failed start, owns cleanup; later calls wait for it.
                    waited = self._shutdown_attempt
                    self._lifecycle.wait_for(lambda: waited.is_finished)
                    if waited.failure is not None:
                        raise RuntimeError("Worker shutdown failed") from waited.failure
                    return
                self._take_shutdown_locked(attempt)
                # cancel() is False once the RPC finished, so its own result stays.
                if self._startup_rpc is not None and self._startup_rpc.cancel():
                    self._has_stop_cancelled_startup_rpc = True
            self._release_resources(is_stop_requested=True)
        except BaseException as error:
            failure = error
            raise
        finally:
            self._finish_shutdown(attempt, failure)

    def _take_shutdown_locked(self, attempt: _ShutdownAttempt) -> None:
        self._shutdown_attempt = attempt
        self._state = "stopping"

    def _finish_shutdown(
        self, attempt: _ShutdownAttempt, failure: BaseException | None
    ) -> None:
        """Publish the result of ``attempt`` if this caller owns it.

        A failure leaves "stop_failed", so a later ``stop`` or ``close``
        retries cleanup.
        """
        with self._lifecycle:
            if self._shutdown_attempt is not attempt or attempt.is_finished:
                return
            attempt.failure = failure
            attempt.is_finished = True
            self._state = "stopped" if failure is None else "stop_failed"
            self._lifecycle.notify_all()

    def _release_resources(self, is_stop_requested: bool) -> None:
        # Only the owner of the current shutdown attempt runs this.
        if is_stop_requested:
            self._pull.registration.record_stopping()
        self._stop_pull_loop()
        self._flow_channel.close()
        self._executor.shutdown(wait=True, cancel_futures=True)
        if self._credential_runner is not None:
            self._credential_runner.close()

    def _stop_pull_loop(self) -> None:
        with self._lifecycle:
            pull_loop = self._pull_loop
            if pull_loop is None:
                # _run_pull_loop sees "stopping" and never opens task streams.
                return
            drained = asyncio.run_coroutine_threadsafe(self._pull.stop(), pull_loop)
            drained.add_done_callback(lambda _: self._notify_lifecycle())
            # The loop may end before running the drain; its exit also wakes this wait.
            self._lifecycle.wait_for(
                lambda: drained.done() or self._pull_loop is not pull_loop
            )
            # Only an ended loop makes a cancelled drain harmless; on a live loop it failed.
            should_read_result = drained.done() and (
                not drained.cancelled() or self._pull_loop is pull_loop
            )
        if should_read_result:
            drained.result()
        self._close_pull_channel(pull_loop)

    def _close_pull_channel(self, pull_loop: asyncio.AbstractEventLoop) -> None:
        """Close the pull channel on its own loop and wait a bounded time for it.

        Raises:
            TimeoutError: The close is still running; a later stop waits for it again.
            Exception: The close failed; a later stop retries it.
        """
        timeout = self._pull_channel_close_timeout_seconds
        with self._lifecycle:
            if self._pull_loop is not pull_loop:
                # The loop ends only after its channel closed, or when interrupted.
                return
            closing = self._submit_pull_channel_close_locked(pull_loop)
            if not self._lifecycle.wait_for(
                lambda: closing.done() or self._pull_loop is not pull_loop, timeout
            ):
                raise TimeoutError(
                    f"Worker task stream channel did not close within {timeout} seconds"
                )
            should_read_result = closing.done() and (
                not closing.cancelled() or self._pull_loop is pull_loop
            )
        if should_read_result:
            closing.result()

    def _notify_lifecycle(self) -> None:
        with self._lifecycle:
            self._lifecycle.notify_all()

    def close(self) -> None:
        """Stop the Worker and permanently mark it closed.

        Uses the same shutdown contract as stop: idle streams half-close, busy
        streams send final output before half-closing, and later tasks are dropped.
        A handler exceeding the drain timeout has its stream reset.
        Pull streams finish their bounded EOF wait before the channel closes; a
        stream still open at the deadline is reset.
        ``close`` is idempotent; a closed Worker cannot be started again.

        .. versionchanged:: 1.45.19
           If cleanup fails, ``close`` raises and leaves the Worker open, so a
           later ``stop`` or ``close`` retries the cleanup. ``close`` returns
           only after the task stream channel is closed. Channel close failures
           and the 30-second close timeout follow the same rules as ``stop``.

        Raises:
            RuntimeError: If called on the pull Worker's ``start`` thread, or
                if a concurrent shutdown that this call waited for failed.
            TimeoutError: The task stream channel did not close within 30
                seconds; call ``stop`` or ``close`` again to keep waiting.
            Exception: A cleanup step, such as the task stream channel close,
                failed; call ``stop`` or ``close`` again to retry it.
        """
        self.stop()
        with self._lifecycle:
            if self._state == "stopped":
                self._state = "closed"
