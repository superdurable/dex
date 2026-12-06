# Legacy Materials in this file remain under their original licenses.
# See LEGACY_NOTICES.md.

# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications after the Legacy Cutoff are licensed under the
# Sustainable Use License 1.0.
# Legacy Materials remain under their original licenses.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

import threading
from datetime import timedelta, timezone
from time import monotonic
from types import TracebackType
from collections.abc import Sequence
from typing import Any, Callable, TypeVar, cast, overload
from uuid import uuid4

import grpc
from google.protobuf import empty_pb2

from dex._attribute_reads import plan_attribute_reads
from dex._credential_transport import sync_channel
from dex._flow_definition_upload import (
    flow_definition_uploader,
    prepare_flow_definitions,
    upload_requests,
    upload_results_from_response,
)
from dex._grpc_errors import (
    FlowTargetRequirement,
    has_dex_error_details,
    service_error_texts,
    translate_clone_fork_flow_error,
    translate_rpc_error,
    with_service_error_texts,
)
from dex._payload_message_codec import PayloadMessageCodec, PayloadScope
from dex._history_point_mapping import (
    clone_fork_flow_result_from_proto,
    map_clone_fork_flow_request,
    map_time_travel_request,
)
from dex._server_protocol import (
    NegotiatedServerProtocol,
    ServerProtocolNegotiationTimeoutError,
    negotiate_server_protocol,
    remaining_negotiation_seconds,
    sdk_version,
)
from dex._stop_flow_mapping import map_stop_flow_request
from dex._utils import require_name
from dex._value_hydrator import ValueHydrator
from dex._value_mapper import ValueMapper
from dex._worker_dispatcher import WorkerDispatcher
from dex.attribute import (
    Attribute,
    AttributeMap,
    AttributeMapInstance,
    _apply_attribute_store_sync,
    _apply_hard_delete_on_null,
    _require_attribute_wait_supported,
    _require_matching_hard_delete_on_null,
)
from dex.attribute_match import AttributeMatch, _encode_attribute_match
from dex.attribute_values import AttributeValues
from dex.blob_cache import BlobCache
from dex.channel import Channel, ChannelMap
from dex.client_options import ClientOptions
from dex.context import Context
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc
from dex.flow import Flow, Registry, RPCResult, _RegisteredFlow
from dex.flow_definition import (
    FlowDefinitionDocument,
    FlowDefinitionUploadResult,
)
from dex.flow_config import ActiveStepSearchMode, FlowConfig
from dex.flow_info import FlowInfo, FlowStatus, SearchFlowEntry, SearchFlowsPage
from dex.flow_state import FlowState, flow_state_from_proto
from dex.flow_options import (
    CloneForkFlowOptions,
    CloneForkFlowResult,
    FlowTimeoutPolicy,
    IdReusePolicy,
    StartFlowOptions,
    StopFlowOptions,
    TimeTravelOptions,
    _AttributeInitialization,
    _resolve_flow_timeout_policy,
)
from dex.flow_result import FlowResult, flow_result_from_proto
from dex.payload_encryption import PayloadContext, PayloadEncryptionError
from dex.runtime_errors import (
    BlobMessageTooLargeError,
    DexServiceError,
    ErrorSubStatus,
    FlowErrorType,
    LongPollTimeoutError,
)
from dex.rpc_invoke_options import RPCInvokeOptions
from dex.step import RetryPolicy, StepDurability
from dex.step_execution import StepExecutionId, TimerId
from dex.stream import Stream, StreamMessage, StreamMessagesPage
from dex.wait_options import (
    WaitForAttributeOptions,
    WaitForStepCompletionOptions,
    _ClientRequestBudget,
)

InputT = TypeVar("InputT")
OutputT = TypeVar("OutputT")
ValueT = TypeVar("ValueT")


class Client:
    """Call Dex FlowService through registered, typed Flow definitions.

    Client methods are synchronous and may block on network I/O. Create one Client
    per Registry, share it across calling threads, and close it at application
    shutdown. The Client owns its gRPC channel but not the Registry or BlobCache.

    Construction performs no network I/O. The first service request negotiates
    Server protocol 4 with GetServerInfo. Service methods raise RuntimeError
    only when the Server reports a protocol range this SDK cannot use. The
    message names the Server version and says whether to upgrade the Server
    (server-zd newer than v0.1.16) or the SDK. That result is cached, and every
    later call raises it again. When GetServerInfo itself fails, for example
    because the Server is unreachable, the call raises the same DexServiceError
    as any other transport failure. Such failures are not cached, so the next
    call negotiates again. Negotiation counts against a call's request timeout.

    .. versionchanged:: 1.35.0
       Requires Server protocol 4, available in server-zd v0.1.17 and later.
       Compatibility is checked lazily on the first service request.

    Attributes:
        registry: Flow definitions used to validate typed calls.
        blob_cache: The open cache used to hydrate large values.
        options: The effective ClientOptions.

    Examples:
        >>> with Client(registry, cache) as client:
        ...     run_id = client.start_flow(orders, "order-42", OrderInput("42"))
        ...     result = client.wait_for_flow("order-42").single_output(OrderResult)
    """

    def __init__(
        self,
        registry: Registry,
        blob_cache: BlobCache,
        options: ClientOptions | None = None,
    ) -> None:
        """Construct a Client and its lazy gRPC channel, plaintext unless TLS is set.

        Args:
            registry: The Flow Registry used for call validation and codecs.
            blob_cache: An open cache used to hydrate large response values.
            options: Service address, optional TLS, and bearer credential;
                ``None`` uses defaults and sends no authorization metadata.

        Raises:
            ValueError: If the configured TLS address, server name, or CA bundle
                is invalid, or default roots cannot be loaded.
            TypeError: If ``options.payload_encryption`` holds an
                ``AsyncPayloadCodec``; use ``AsyncClient`` for it.

        .. versionchanged:: 1.45.16
           Applies ``options.payload_encryption``.
        """
        self.registry = registry
        self.blob_cache = blob_cache
        self.options = options or ClientOptions()
        self._channel = sync_channel(
            self.options.server_address,
            self.options.credential,
            self.options.flow_service_tls,
            grpc_max_message_bytes=self.options.grpc_max_message_bytes,
        )
        self._service = dex_pb2_grpc.FlowServiceStub(  # type: ignore[no-untyped-call]
            self._channel
        )
        self._values = ValueMapper(registry.codec_registry)
        self._payloads = PayloadMessageCodec(self.options.payload_encryption, registry)
        self._hydrator = ValueHydrator(self._service, blob_cache, self._payloads)
        self._server_protocol = NegotiatedServerProtocol()
        self._mappings = WorkerDispatcher(
            registry,
            self._values,
            self._hydrator,
            self._server_protocol,
        )
        self._server_protocol_lock = threading.Lock()
        self._server_protocol_error_message: str | None = None
        self._closed = False

    def __enter__(self) -> Client:
        """Return this open Client for context-manager use.

        Returns:
            This Client instance.
        """
        return self

    def __exit__(
        self,
        exception_type: type[BaseException] | None,
        exception: BaseException | None,
        traceback: TracebackType | None,
    ) -> None:
        """Close the Client when leaving a context-manager block.

        Args:
            exception_type: The active exception type, if any.
            exception: The active exception value, if any.
            traceback: The active traceback, if any.
        """
        self.close()

    def start_flow(
        self,
        flow: Flow[InputT],
        flow_id: str,
        input: InputT,
        options: StartFlowOptions = StartFlowOptions(),
    ) -> str:
        """Start a Flow and return its server-assigned run ID.

        The call returns after Dex accepts the Flow, not after completion. ``flow``
        must be the exact instance registered with this Client, and ``input`` must
        match its starting Step annotation. Options control timeout, reuse, retries,
        configuration, idempotency, and initial Attributes.

        The first request negotiates Server protocol 4 and caches compatibility.
        Construction performs no network I/O. An incompatible Server fails this
        and every later request; transient negotiation failures can be retried.

        The current Dex Server rejects a Flow-level retry_policy or positive
        start_delay with INVALID_ARGUMENT through DexServiceError. Retry work with
        StepOptions instead; put a Timer wait in the starting Step to delay work.

        Args:
            flow: The registered Flow instance to start.
            flow_id: A non-empty application ID stable across runs.
            input: The starting Step input, or ``None`` when no starting Step exists.
            options: Settings for the new Flow execution.

        Returns:
            The server-assigned run ID.

        Raises:
            FlowAlreadyStartedError: If reuse policy rejects an existing Flow ID.
            FlowDefinitionError: If ``flow`` is not registered.
            ValueMappingError: If ``input`` or an initial Attribute cannot be encoded,
                including a numeric or Boolean value for a hard-delete Attribute.
            ValueError: If an initial Attribute uses a different ``hard_delete_on_null``
                setting than the Flow's registered definition of that name.
            RuntimeError: If the Server reports a protocol range without protocol 4,
                or ``options.task_queue`` is set and the Server protocol is older
                than version 5. The request is not sent in either case.
            DexServiceError: If FlowService rejects or cannot perform the request.

        .. versionchanged:: 1.45.1
           Sends ``options.task_queue`` and checks Server protocol 5 first.

        Examples:
            >>> from dex import StartFlowOptions
            >>> options = StartFlowOptions(
            ...     request_id="create-order-42", ignore_already_started=True,
            ... )
            >>> run_id = client.start_flow(orders, "order-42", order_input, options)
            >>> result = client.wait_for_flow("order-42")
        """
        registered = self.registry._flow_for_instance(flow)
        request = pb.StartFlowRequest(
            flow_id=require_name(flow_id),
            flow_type=registered.name,
            request_id=options.request_id or str(uuid4()),
            flow_start_options=self._map_start_options(registered, options),
        )
        if registered.start_step is not None:
            start = registered.start_step
            request.start_step_type = start.name
            request.step_input.CopyFrom(self._values.encode(input, start.input_codec))
            step_options = self._mappings.map_target_step_options(
                registered, start, None
            )
            if step_options is not None:
                request.step_options.CopyFrom(step_options)
            request.step_options.skip_wait_for = start.skips_wait_for
        elif input is not None:
            raise ValueError("Flow without a start Step requires None input")
        if options.timeout is not None:
            request.flow_timeout_seconds = self._seconds32(options.timeout)
        timeout_policy = _resolve_flow_timeout_policy(
            registered.name,
            registered.has_timeout_handler,
            options.timeout,
            options.timeout_policy,
        )
        request.flow_timeout_policy = self._map_timeout_policy(timeout_policy)
        timeout_handler_options = self._mappings.map_flow_timeout_handler_options(
            registered,
            options.timeout,
            timeout_policy,
            options.timeout_handler_options,
        )
        if timeout_handler_options is not None:
            request.flow_start_options.timeout_handler_options.CopyFrom(
                timeout_handler_options
            )
        start_attributes = request.flow_start_options.attributes
        if options.task_queue or any(
            write.is_hard_delete_on_null for write in start_attributes
        ):
            self._negotiate_server_protocol_for_operation("start_flow", flow_id, "none")
            self._server_protocol.require_hard_delete_attribute_support(
                start_attributes
            )
            self._server_protocol.require_named_task_queue_support(options.task_queue)
        response = cast(
            pb.StartFlowResponse,
            self._call(
                self._service.StartFlow,
                request,
                "start_flow",
                flow_id,
                "none",
                payload_context=PayloadContext(registered.name, flow_id),
            ),
        )
        return response.run_id

    @overload
    def invoke_rpc(
        self,
        rpc_method: Callable[[Context, InputT], RPCResult[OutputT]],
        flow_id: str,
        input: InputT,
        *,
        run_id: str = "",
        options: RPCInvokeOptions = RPCInvokeOptions(),
    ) -> OutputT: ...

    @overload
    def invoke_rpc(
        self,
        rpc_method: Callable[[Context], RPCResult[OutputT]],
        flow_id: str,
        *,
        run_id: str = "",
        options: RPCInvokeOptions = RPCInvokeOptions(),
    ) -> OutputT: ...

    @overload
    def invoke_rpc(
        self,
        rpc_method: Callable[[Context, InputT], None],
        flow_id: str,
        input: InputT,
        *,
        run_id: str = "",
        options: RPCInvokeOptions = RPCInvokeOptions(),
    ) -> None: ...

    @overload
    def invoke_rpc(
        self,
        rpc_method: Callable[[Context], None],
        flow_id: str,
        *,
        run_id: str = "",
        options: RPCInvokeOptions = RPCInvokeOptions(),
    ) -> None: ...

    def invoke_rpc(
        self,
        rpc_method: Callable[..., Any],
        flow_id: str,
        input: object = None,
        *,
        run_id: str = "",
        options: RPCInvokeOptions = RPCInvokeOptions(),
    ) -> Any:
        """Synchronously invoke a registered RPC on a Flow execution.

        Pass the bound method from the same registered Flow instance. RPC timeout and
        Attribute locks come from its ``@rpc`` decorator. The call blocks until the
        handler returns, fails, or times out. A non-transactional RPC without Attribute
        locks uses a read-only execution path. If the handler returns no durable effects, a
        retained terminal execution can serve the RPC. Locks, transactional execution,
        returned effects, or server policy can require an active execution.

        RPC handlers are not automatically retried by this call. A timeout or
        transport error does not prove that external effects or committed writes
        did not happen. Use application idempotency before repeating a write.
        Without ``RPCInvokeOptions.request_id``, each call sends a new request ID,
        so calling the RPC again runs it again. To retry one logical call so that
        Dex applies its Flow state changes at most once, pass the same
        ``RPCInvokeOptions.request_id`` on every attempt.
        A repeat of a transactional or locking RPC returns the recorded reply
        without running the handler again. See ``RPCInvokeOptions.request_id``
        for the deduplication rules and an example.
        Acquire and load the same exact AttributeMap instance for a dynamic
        read-modify-write operation through RPCInvokeOptions. A lock alone does
        not request the instance's value in the handler snapshot.

        Examples:
            >>> from dex import FlowNotActiveOrNotFoundError, RpcLockConflictError
            >>> try:
            ...     status = client.invoke_rpc(orders.get_status, "order-42")
            ... except FlowNotActiveOrNotFoundError:
            ...     status = None
            ... except RpcLockConflictError:
            ...     raise

        Args:
            rpc_method: A bound method decorated with ``@rpc``.
            flow_id: The non-empty target Flow ID.
            input: The annotated RPC input, or ``None`` for an input-free RPC.
            run_id: Optional exact run. With ``""``, the server resolves the current
                execution. Pass a run ID, such as one ``start_flow`` returned, to
                invoke the RPC on that run of ``flow_id`` even when a newer run
                exists. A query-only RPC, one without locks, transactional
                execution, or durable effects, can read a closed run that Dex still
                retains. An RPC that needs an active execution raises
                ``FlowNotActiveOrNotFoundError`` when that run is closed; it never
                runs on a newer run of the same Flow ID. Request IDs are recorded
                per run, so a retry with the same ``options.request_id`` and
                ``run_id`` deduplicates against that run only.
            options: Additive runtime AttributeMap locks and exact map-instance loads,
                and an optional request ID. They cannot change timeout or
                transactionality. The Client unions, sorts, and deduplicates these
                selections with the registered ones. ``options.request_id`` is sent
                as the request ID; ``None`` sends a new UUID.

        Returns:
            The decoded ``RPCResult.output``, or ``None`` for a no-output RPC.

        Raises:
            FlowDefinitionError: If the method is not registered.
            RpcLockConflictError: If requested Attribute locks cannot be acquired.
            WorkerInvocationError: If the application handler fails.
            ValueMappingError: If input or output mapping fails.
            FlowNotActiveOrNotFoundError: If the Flow is missing or the selected path
                cannot use its closed execution. With ``run_id``, also if that run
                does not exist, belongs to another Flow ID, or is being deleted.
            DexServiceError: If the service call otherwise fails. Dex Server 0.1.36
                and earlier raise it with ``grpc.StatusCode.INVALID_ARGUMENT`` for
                a different request under a recorded ``options.request_id``. A
                ``run_id`` that is not a run ID in its canonical 36-character form
                raises it with ``grpc.StatusCode.INVALID_ARGUMENT``.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.17
           Sends ``options.request_id`` as the request ID when it is set.
        """
        registered_flow, rpc = self.registry._rpc_for_method(rpc_method)
        (
            invocation_locks,
            invocation_attribute_map_loads,
            invocation_channel_map_loads,
        ) = self.registry._resolve_rpc_invoke_options(registered_flow, options)
        encoded_input = (
            self._values.encode(input, rpc.input_codec)
            if rpc.input_codec is not None
            else self._values.encode_dynamic(None)
        )
        timeout = (
            self._seconds32(rpc.options.timeout)
            if rpc.options.timeout is not None
            else 0
        )
        payload_context = PayloadContext(registered_flow.name, flow_id)
        service_error: DexServiceError | None = None
        response = pb.InvokeRPCResponse()
        try:
            response = self._invoke_rpc_request(
                pb.InvokeRPCRequest(
                    flow_id=require_name(flow_id),
                    run_id=run_id,
                    rpc_name=rpc.name,
                    input=encoded_input,
                    timeout_seconds=timeout,
                    lock_wait_millis=rpc.options.lock_wait_millis,
                    lock_attribute_keys=tuple(
                        sorted(set(rpc.locks + invocation_locks))
                    ),
                    request_id=(
                        options.request_id
                        if options.request_id is not None
                        else str(uuid4())
                    ),
                    is_transactional=rpc.options.is_transactional,
                    load_attribute_map_instances=tuple(
                        sorted(
                            set(
                                rpc.load_attribute_map_instances
                                + invocation_attribute_map_loads
                            )
                        )
                    ),
                    load_channel_names=rpc.load_channel_names,
                    load_channel_map_instances=tuple(
                        sorted(
                            set(
                                rpc.load_channel_map_instances
                                + invocation_channel_map_loads
                            )
                        )
                    ),
                ),
                payload_context,
            )
        except DexServiceError as error:
            service_error = error
        if service_error is not None:
            # Decoded outside the handler, so a decode error never chains server text.
            raise self._decode_service_error_texts(service_error, payload_context)
        if rpc.output_codec is None:
            return None
        return self._values.decode(
            self._hydrator.hydrate(flow_id, response.output, payload_context),
            rpc.output_codec,
        )

    def _invoke_rpc_request(
        self, request: pb.InvokeRPCRequest, payload_context: PayloadContext
    ) -> pb.InvokeRPCResponse:
        return cast(
            pb.InvokeRPCResponse,
            self._call(
                self._service.InvokeRPC,
                request,
                "invoke_rpc",
                request.flow_id,
                "active",
                payload_context=payload_context,
            ),
        )

    def _decode_service_error_texts(
        self, error: DexServiceError, payload_context: PayloadContext
    ) -> DexServiceError:
        # A status without Dex details is a transport status; its text stays as is.
        if not has_dex_error_details(error):
            return error
        detail, worker_detail = service_error_texts(error)
        return with_service_error_texts(
            error,
            self._payloads.decode_text(detail, payload_context),
            self._payloads.decode_text(worker_detail, payload_context),
        )

    def write_stream(
        self,
        flow_id: str,
        stream: Stream[ValueT],
        source: str,
        value: ValueT,
    ) -> None:
        """Append one typed best-effort Stream message with source metadata.

        Args:
            flow_id: Logical Flow instance ID; the Flow need not exist or be active.
            stream: Exact Stream object registered in one Flow schema.
            source: Non-empty informational source. Repeated values still append.
            value: Typed message to append.

        Raises:
            ValueError: If the Flow ID or source is empty.
            FlowDefinitionError: If the Stream is not registered.
            ValueMappingError: If the message cannot be encoded.
            DexServiceError: If FlowService cannot append the message.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        require_name(source)
        flow = self.registry._flow_for_stream(stream)
        self._call(
            self._service.WriteStream,
            pb.WriteStreamRequest(
                flow_id=require_name(flow_id),
                flow_type=flow.name,
                stream_name=stream.name,
                stream_capacity_bytes=stream.stream_capacity_bytes,
                value=self._values.encode(
                    value,
                    self._values.codec(stream.value_type),
                ),
                source=source,
            ),
            "write_stream",
            flow_id,
            "none",
            payload_context=PayloadContext(flow.name, flow_id),
        )

    def read_stream(
        self,
        flow_id: str,
        stream: Stream[ValueT],
        resume_token: str = "",
        timeout: timedelta | None = None,
    ) -> StreamMessage[ValueT]:
        """Block for the next retained Stream message after a resume token.

        Args:
            flow_id: Logical Flow instance ID used as the Stream instance key.
            stream: Exact Stream object registered in one Flow schema.
            resume_token: Previous message token, or empty for the retained head.
            timeout: Optional non-negative server-side long-poll duration.

        Returns:
            The decoded message, next resume token, creation time, and source.

        Raises:
            LongPollTimeoutError: If no message arrives before the server wait expires.
            FlowDefinitionError: If the Stream is not registered.
            ValueMappingError: If the retained message cannot be decoded.
            DexServiceError: If FlowService cannot perform the read.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        flow = self.registry._flow_for_stream(stream)
        response = cast(
            pb.ReadStreamResponse,
            self._call(
                self._service.ReadStream,
                pb.ReadStreamRequest(
                    flow_id=require_name(flow_id),
                    flow_type=flow.name,
                    stream_name=stream.name,
                    resume_token=resume_token,
                    wait_time_seconds=(
                        0 if timeout is None else self._seconds32(timeout)
                    ),
                ),
                "read_stream",
                flow_id,
                "none",
            ),
        )
        response = self._payloads.decode_message(
            response, PayloadScope(PayloadContext(flow.name, flow_id))
        )
        if (
            not response.HasField("message")
            or not response.message.HasField("value")
            or not response.message.HasField("created_time")
            or not response.message.resume_token
        ):
            raise ValueError("Dex returned an incomplete Stream message")
        return StreamMessage(
            self._values.decode(
                response.message.value,
                self._values.codec(stream.value_type),
            ),
            response.message.resume_token,
            response.message.created_time.ToDatetime(tzinfo=timezone.utc),
            response.message.source,
        )

    def list_stream_messages(
        self,
        flow_id: str,
        stream: Stream[ValueT],
        page_size: int,
        before_page_token: str = "",
    ) -> StreamMessagesPage[ValueT]:
        """Return one newest-first page of retained Stream messages without waiting.

        An empty token starts at the retained tail. Pass the returned page token
        unchanged to read older messages. Trimming may remove messages between pages.

        Args:
            flow_id: Logical Flow instance ID used as the Stream instance key.
            stream: Exact Stream object registered in one Flow schema.
            page_size: Positive maximum message count within the server-configured limit.
            before_page_token: Opaque token from the preceding page, or ``""`` first.

        Returns:
            Decoded messages in newest-first order and the next-page token.

        Raises:
            ValueError: If ``page_size`` is not positive.
            FlowDefinitionError: If the Stream is not registered.
            ValueMappingError: If a retained message cannot be decoded.
            DexServiceError: If FlowService cannot list the Stream.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        if page_size < 1:
            raise ValueError("Stream page size must be positive")
        flow = self.registry._flow_for_stream(stream)
        response = cast(
            pb.ListStreamMessagesResponse,
            self._call(
                self._service.ListStreamMessages,
                pb.ListStreamMessagesRequest(
                    flow_id=require_name(flow_id),
                    flow_type=flow.name,
                    stream_name=stream.name,
                    page_size=page_size,
                    before_page_token=before_page_token,
                ),
                "list_stream_messages",
                flow_id,
                "none",
            ),
        )
        response = self._payloads.decode_message(
            response, PayloadScope(PayloadContext(flow.name, flow_id))
        )
        messages: list[StreamMessage[ValueT]] = []
        for message in response.messages:
            if (
                not message.HasField("value")
                or not message.HasField("created_time")
                or not message.resume_token
            ):
                raise ValueError("Dex returned an incomplete Stream message")
            messages.append(
                StreamMessage(
                    self._values.decode(
                        message.value,
                        self._values.codec(stream.value_type),
                    ),
                    message.resume_token,
                    message.created_time.ToDatetime(tzinfo=timezone.utc),
                    message.source,
                )
            )
        return StreamMessagesPage(messages, response.next_page_token)

    def wait_for_flow(
        self,
        flow_id: str,
        timeout: timedelta | None = None,
        *,
        run_id: str = "",
    ) -> FlowResult:
        """Block until a Flow closes and return its terminal result.

        ``timeout`` is the server-side long-poll duration. A long-poll timeout is
        retryable by calling this method again. Parallel completion order is not
        deterministic; select results by Step identity rather than position.

        By default the call waits for the latest run of ``flow_id``. Pass
        ``run_id`` to wait for one exact run instead, such as a child run whose
        run ID the caller recorded from ``start_flow``. When that run has already
        closed, the call returns its result at once, even while a newer run of
        the same Flow ID is running.

        Examples:
            >>> from dex import FlowNotFoundError
            >>> try:
            ...     result = client.wait_for_flow("order-42", run_id=child_run_id)
            ... except FlowNotFoundError:
            ...     result = None  # The tracked run is gone.

        Args:
            flow_id: The non-empty target Flow ID.
            timeout: Optional non-negative server-side wait duration.
            run_id: The run ID of one exact run of ``flow_id``, such as one
                ``start_flow`` returned. ``""``, the default, waits for the latest
                run.

        Returns:
            The terminal status, failure detail, and output-bearing completions.

        Raises:
            LongPollTimeoutError: If the Flow remains open when the wait expires.
            FlowNotFoundError: If ``flow_id`` does not exist. With ``run_id``, also
                if that run does not exist, belongs to another Flow ID, or is
                being deleted after its retention period.
            ValueMappingError: If Dex returns a malformed or incompatible hydrated value.
            DexServiceError: If FlowService cannot perform the wait. A ``run_id``
                that is not a run ID in its canonical 36-character form raises it
                with ``grpc.StatusCode.INVALID_ARGUMENT``.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.18
           Accepts ``run_id`` to wait for one exact run.
        """
        response = self._wait_for_flow_response(flow_id, run_id, timeout)
        mapped = self._hydrator.flow_result(
            flow_id, response, PayloadContext("", flow_id)
        )
        return flow_result_from_proto(
            mapped,
            lambda value, output_type: self._values.decode(
                value, self._values.codec(output_type)
            ),
        )

    def stop_flow(
        self,
        flow_id: str,
        options: StopFlowOptions = StopFlowOptions(),
        *,
        run_id: str = "",
    ) -> None:
        """Request cancellation, termination, failure, or completion of an active Flow.

        The call returns after Dex accepts the request and does not wait for terminal
        status.
        Use wait_for_flow afterward to observe closure. Cancellation is cooperative;
        Python handlers can still be unwinding after the request returns. External
        side effects are not undone by any stop mode.
        ``StopType.GRACEFUL_COMPLETE`` and ``StopType.FORCE_COMPLETE`` complete the
        Flow with ``StopFlowOptions.output`` as a result, like the graceful and force
        complete Step decisions; see :class:`StopType`.

        By default the call stops the active run of ``flow_id``. Pass ``run_id``
        to stop exactly the run the caller tracks. A stop with ``run_id`` never
        affects a newer run of the same Flow ID. When that run has already closed,
        the call raises ``FlowNotActiveOrNotFoundError``, so the caller can treat
        the tracked run as already stopped.

        Examples:
            >>> from dex import FlowNotActiveOrNotFoundError, StopFlowOptions, StopType
            >>> client.stop_flow("order-42", StopFlowOptions(type=StopType.CANCEL))
            >>> result = client.wait_for_flow("order-42")
            >>> try:
            ...     client.stop_flow("shipment-42", run_id=claimed_run_id)
            ... except FlowNotActiveOrNotFoundError:
            ...     pass  # The claimed run had already closed.

        Args:
            flow_id: The non-empty target Flow ID.
            options: Stop mode, optional recorded reason, and optional output.
            run_id: The run ID of one exact run of ``flow_id``, such as one
                ``start_flow`` returned. ``""``, the default, stops the active run.

        Raises:
            ValueError: If ``options.output`` is set for a stop type that does not
                complete the Flow.
            ValueMappingError: If ``options.output`` cannot be encoded.
            FlowNotActiveOrNotFoundError: If no active run exists. With ``run_id``,
                if that run has already closed, does not exist, or belongs to
                another Flow ID.
            DexServiceError: If FlowService rejects or cannot perform the request.
                A ``run_id`` that is not a run ID in its canonical 36-character
                form raises it with ``grpc.StatusCode.INVALID_ARGUMENT``.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.4
            Accepts ``StopType.GRACEFUL_COMPLETE``, ``StopType.FORCE_COMPLETE``, and
            ``StopFlowOptions.output``.

        .. versionchanged:: 1.45.18
            Accepts ``run_id`` to stop one exact run.
        """
        self._call(
            self._service.StopFlow,
            map_stop_flow_request(flow_id, run_id, options, self._values),
            "stop_flow",
            flow_id,
            "active",
            payload_context=PayloadContext("", flow_id),
        )

    def describe_flow(self, flow_id: str, *, run_id: str = "") -> FlowInfo:
        """Return summary metadata for the current or latest Flow run, or one exact run.

        The call reads committed state once and does not wait. Pass ``run_id`` to
        read one exact run instead, such as a child run whose run ID the caller
        recorded from ``start_flow``. The result describes that run even when a
        newer run of the same Flow ID exists, so the caller does not need to
        check that the latest run is still the tracked one. A closed run returns
        its final status.

        Examples:
            >>> from dex import FlowNotFoundError, FlowStatus
            >>> try:
            ...     info = client.describe_flow("shipment-42", run_id=claimed_run_id)
            ... except FlowNotFoundError:
            ...     info = None  # The tracked run is gone.
            >>> if info is not None and info.status is FlowStatus.RUNNING:
            ...     result = client.wait_for_flow("shipment-42", run_id=info.run_id)

        Args:
            flow_id: The non-empty Flow ID to describe.
            run_id: The run ID of one exact run of ``flow_id``, such as one
                ``start_flow`` returned. ``""``, the default, describes the
                current run, or the latest run when no run is open.

        Returns:
            Flow ID, run ID, Flow type, status, and UTC start time. With
            ``run_id``, the returned run ID equals ``run_id``.

        Raises:
            FlowNotFoundError: If ``flow_id`` does not exist. With ``run_id``, also
                if that run does not exist, belongs to another Flow ID, or is
                being deleted after its retention period.
            DexServiceError: If FlowService cannot return the summary. A
                ``run_id`` that is not a run ID in its canonical 36-character form
                raises it with ``grpc.StatusCode.INVALID_ARGUMENT``.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.18
           Accepts ``run_id`` to describe one exact run.
        """
        response = cast(
            pb.GetFlowSummaryResponse,
            self._call(
                self._service.GetFlowSummary,
                pb.GetFlowSummaryRequest(flow_id=require_name(flow_id), run_id=run_id),
                "describe_flow",
                flow_id,
                "existing",
            ),
        )
        return FlowInfo(
            response.flow_run_id.flow_id,
            response.flow_run_id.run_id,
            response.flow_type,
            self._map_flow_status(response.flow_status),
            response.start_time.ToDatetime(tzinfo=timezone.utc),
        )

    def get_flow_state(self, flow_id: str) -> FlowState:
        """Read the open Step executions, their latest failures, and the task queue.

        .. versionadded:: 1.45.2

        Use ``get_flow_state`` when a Flow is still running and you need to know
        why. It tells a healthy Flow apart from a Flow whose active Step keeps
        failing and retrying. Each ``ActiveStepExecution`` reports its Step type,
        execution number, and phase. While a WaitFor or Execute call is open,
        ``invocation`` reports its attempt and whether it is pending, running, or
        in retry backoff. ``last_failure`` reports the latest failed attempt of
        that call: its attempt number, error type, message, and stack trace. A
        Step that has not failed has no ``last_failure``.

        The result also reports the Flow's task queue in ``task_queue``. ``""``
        means the default task queue.

        The call reads committed server state once and does not wait. No Worker
        runs. Poll it, for example in a test harness, to wait for a Step to start
        failing. Use ``wait_for_flow`` or ``wait_for_step_completion`` to wait for
        completion instead. A closed run stays readable until Dex purges it and
        reports no open Step executions.

        Example:
            .. code-block:: python

                state = client.get_flow_state("order-42")
                print(f"task queue: {state.task_queue or 'default'}")
                for step in state.active_step_executions:
                    failure = step.last_failure
                    if failure is None:
                        phase = step.invocation.phase if step.invocation else step.phase
                        print(f"{step.step_execution_id} is {phase.value}")
                        continue
                    next_attempt = step.invocation.attempt if step.invocation else None
                    print(
                        f"{step.step_execution_id} attempt {failure.attempt} failed "
                        f"with {failure.error_type}: {failure.detail}; "
                        f"next attempt {next_attempt}"
                    )

        Args:
            flow_id: The non-empty ID of an existing Flow.

        Returns:
            The open Step executions and the task queue of the current run, or of
            the latest run when no run is open.

        Raises:
            ValueError: If ``flow_id`` is empty.
            FlowNotFoundError: If ``flow_id`` does not exist.
            DexServiceError: For other service or transport failures.
            RuntimeError: If the Server reports a protocol range without protocol
                4, or returns a malformed Step execution ID.
        """
        response = cast(
            pb.GetFlowStateResponse,
            self._call(
                self._service.GetFlowState,
                pb.GetFlowStateRequest(flow_id=require_name(flow_id)),
                "get_flow_state",
                flow_id,
                "existing",
            ),
        )
        # FlowState exposes failure text but no Values, so only text is decrypted.
        response = self._payloads.decode_message(
            response, PayloadScope(PayloadContext("", flow_id)), include_values=False
        )
        return flow_state_from_proto(flow_id, response)

    def get_attributes(
        self,
        flow_id: str,
        *reads: Attribute[Any] | AttributeMapInstance[Any],
        run_id: str = "",
    ) -> AttributeValues:
        """Read committed Attribute values from the current or latest run, or one exact run.

        .. versionadded:: 1.29.0

        .. versionchanged:: 1.45.18
           Accepts ``run_id`` to read one exact run.

        Use ``get_attributes`` to read Flow state from outside the Flow without
        defining an RPC. Pass one or more reads. A read is a singleton
        ``Attribute`` or one AttributeMap instance selected with
        ``AttributeMap.instance(key)``. To read one Attribute, pass a single read.
        The Client sends every key in one FlowService request, so all values come
        from the same committed state. No Worker runs.

        The call targets the current run, or the latest run when no run is open. A
        closed run stays readable until Dex purges it. The call sees only committed
        state. Unlike reading inside an RPC handler, it never sees writes that a
        running Step or RPC has staged but not yet committed.

        Pass the keyword argument ``run_id`` to read one exact run instead, such as
        a child run whose run ID the caller recorded from ``start_flow``. The call
        reads that run's values even when a newer run of the same Flow ID exists.
        A closed run returns the values it held when it closed.

        Each read must use a definition that some Flow in this Client's Registry
        declares in its ``PersistenceSchema``. The definition matches when it is
        equal to the registered one: same class (``Attribute`` or
        ``AttributeMap``), name, ``value_type``, ``index``,
        ``sync_to_attribute_store``, ``hard_delete_on_null``, and ``plaintext``.
        The definition may come from any registered Flow. The server does not check that the
        target Flow's type declares it, so a same-named Attribute of another type
        in the target Flow fails to decode.

        Attributes defined with ``hard_delete_on_null=True`` are readable; the
        server resolves their stored values. The Client resolves other large
        values through LoadBlobs and the Client's BlobCache, and then decodes every
        value. On any error the call returns nothing, so no partial result is
        visible. Every error message names the Flow ID. An error about one read or
        value also names its Attribute name or physical key.

        Example::

            ORDER_STATUS = Attribute("order-status", str)
            NOTES = AttributeMap("notes", Note)

            try:
                values = client.get_attributes(
                    "order-42", ORDER_STATUS, NOTES.instance("n1")
                )
            except FlowNotFoundError:
                return None
            status = values.get(ORDER_STATUS, "new")
            if NOTES.instance("n1") in values:
                note = values[NOTES.instance("n1")]

            # Read the run this caller tracks, even after a newer run starts.
            tracked = client.get_attributes(
                "order-42", ORDER_STATUS, run_id=claimed_run_id
            )

        Args:
            flow_id: The non-empty Flow ID.
            *reads: At least one ``Attribute`` or ``AttributeMapInstance``. Two
                reads of the same Attribute or AttributeMap instance are rejected.
            run_id: Keyword-only. The run ID of one exact run of ``flow_id``, such
                as one ``start_flow`` returned. ``""``, the default, reads the
                current run, or the latest run when no run is open.

        Returns:
            The set values, keyed by the reads passed to this call. An Attribute or
            AttributeMap instance without a stored value is absent from the result.

        Raises:
            ValueError: If ``flow_id`` is empty, no read is given, two reads select
                the same Attribute or AttributeMap instance, or the response has an
                unexpected key, a duplicate key, or an entry without a value.
            TypeError: If a read is not an ``Attribute`` or
                ``AttributeMapInstance``, such as an ``AttributeMap`` without an
                instance.
            FlowDefinitionError: If no Flow in the Registry declares a matching
                definition, including a same-named definition with another value
                type.
            FlowNotFoundError: If the Flow does not exist or its latest run is
                being purged. With ``run_id``, also if that run does not exist,
                belongs to another Flow ID, or is being deleted after its
                retention period.
            ValueMappingError: If a returned value cannot be resolved or decoded
                as its value type. This includes an empty or non-finite value, an
                unsupported object encoding, and a large value that LoadBlobs omits.
            DexServiceError: If FlowService or LoadBlobs otherwise fails. A LoadBlobs
                failure for a missing Flow raises ``FlowNotFoundError``. A
                ``run_id`` that is not a run ID in its canonical 36-character form
                raises it with ``grpc.StatusCode.INVALID_ARGUMENT``.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        plan = plan_attribute_reads(self.registry, self._values, flow_id, reads)
        try:
            self._negotiate_server_protocol()
            response = self._service.GetAttributes(plan.request(run_id))
        except grpc.RpcError as error:
            raise plan.service_error(error, "GetAttributes") from error
        entries = plan.set_entries(response)
        try:
            hydrated = self._hydrator.hydrate_all(
                flow_id,
                [entry.value for entry in entries],
                PayloadContext("", flow_id),
            )
        except grpc.RpcError as error:
            raise plan.service_error(error, "LoadBlobs") from error
        except (BlobMessageTooLargeError, PayloadEncryptionError):
            raise
        except (ValueError, RuntimeError) as error:
            raise plan.hydration_error(error) from error
        return plan.decode(self._values, entries, hydrated)

    def search_flows(
        self,
        query: str,
        page_size: int,
        next_page_token: str = "",
    ) -> SearchFlowsPage:
        """Return one page of Flow runs matching a visibility query.

        Args:
            query: A Dex visibility query; an empty string matches server defaults.
            page_size: The non-negative maximum result count requested.
            next_page_token: Opaque token from the preceding page, or ``""`` first.

        Returns:
            Server-ordered entries with hydrated indexed Attributes and a next token.

        Raises:
            ValueError: If ``page_size`` is negative.
            ValueMappingError: If an indexed Attribute cannot be hydrated.
            DexServiceError: If FlowService cannot execute the query.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        if page_size < 0:
            raise ValueError("search page size must not be negative")
        response = cast(
            pb.SearchFlowsResponse,
            self._call(
                self._service.SearchFlows,
                pb.SearchFlowsRequest(
                    query=query,
                    page_size=page_size,
                    next_page_token=next_page_token,
                ),
                "search_flows",
                None,
                "none",
            ),
        )
        flows = [self._map_search_entry(entry) for entry in response.flow_runs]
        return SearchFlowsPage(flows, response.next_page_token)

    def _map_search_entry(self, entry: pb.SearchFlowsResponseEntry) -> SearchFlowEntry:
        attributes = {
            kv.key: self._values.to_value(
                self._hydrator.hydrate(
                    entry.flow_id,
                    kv.value,
                    PayloadContext(entry.flow_type, entry.flow_id),
                )
            )
            for kv in entry.indexed_attributes
        }
        closed_at = (
            entry.close_time.ToDatetime(tzinfo=timezone.utc)
            if entry.HasField("close_time")
            else None
        )
        return SearchFlowEntry(
            entry.flow_id,
            entry.run_id,
            entry.flow_type,
            self._map_flow_status(entry.flow_status),
            entry.start_time.ToDatetime(tzinfo=timezone.utc),
            closed_at,
            attributes,
        )

    def time_travel(self, flow_id: str, options: TimeTravelOptions) -> str:
        """Re-run a Flow from a selected point in its existing history.

        Time travel keeps the current run ID. It does not create a new run.
        Re-run Steps can reuse their Step execution IDs. An idempotency key built
        from the Flow ID, run ID, or Step execution ID therefore repeats.

        Args:
            flow_id: The non-empty Flow ID to re-run.
            options: Time travel selector, reason, and replay controls.

        Returns:
            The run ID, which time travel leaves unchanged.

        Raises:
            FlowNotFoundError: If ``flow_id`` does not exist.
            ValueError: If time travel selector fields are invalid.
            DexServiceError: If FlowService cannot perform the time travel.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.3
           Accepts ``TimeTravelType.EVENT_ID`` with ``options.event_id`` and
           sends ``options.sub_flow_reset_policy``.
        """
        request = map_time_travel_request(require_name(flow_id), options)
        response = cast(
            pb.ResetFlowResponse,
            self._call(
                self._service.ResetFlow,
                request,
                "time_travel",
                flow_id,
                "existing",
                payload_context=PayloadContext("", flow_id),
            ),
        )
        return response.run_id

    def clone_fork_flow(
        self,
        flow: Flow[Any],
        source_flow_id: str,
        flow_id: str,
        options: CloneForkFlowOptions = CloneForkFlowOptions(),
    ) -> CloneForkFlowResult:
        """Create a new Flow whose first run starts from a copy of another run.

        The source run is the run of ``source_flow_id`` that
        ``options.source_run_id`` selects; the empty default selects the latest
        run. ``options`` selects the copied point, as for ``time_travel``; the
        default copies the latest committed state. Dex copies the source run's
        Attributes, pending Channel messages, Step executions, waits, and
        timers at that point. The new Flow gets the Flow ID ``flow_id``, a new
        run ID, and run attempt 1, and continues on its own from the copied
        state. The source run keeps running and never changes. A typical use is
        a session that branches into a new session while the old one continues.

        Steps that were running at the point start again in the new Flow. Steps
        that waited keep waiting, and their timers keep their fire times. The
        new Flow copies no history, Stream messages, request IDs of RPCs and
        Channel publications, parent Flow, or sticky Worker. Input that the
        source run received after the point, such as RPCs and Channel
        publications, is not applied. ``options.sub_flow_reset_policy`` decides
        what happens to SubFlow conditions of copied Steps.

        Args:
            flow: The registered Flow instance of the source run's Flow type.
                The new Flow keeps that type. The Client uses it to encode the
                Attribute writes of ``options``.
            source_flow_id: The non-empty Flow ID of the source run.
            flow_id: The non-empty Flow ID of the new Flow. It must differ from
                ``source_flow_id``; to return a Flow to an earlier point, use
                ``time_travel``.
            options: The copied point and the new Flow's start settings.

        Returns:
            The new run ID and the source run, run attempt, and last history
            event ID that the copied point includes.

        Raises:
            CloneForkFlowUnsupportedError: If the Server negotiated a protocol
                older than version 6; server-zd 0.1.33 and later support it.
                The request is not sent.
            FlowAlreadyStartedError: If the ID reuse policy rejects a run of
                ``flow_id``.
            FlowNotFoundError: If the source run does not exist. Its
                ``flow_id`` is ``source_flow_id``.
            FlowDefinitionError: If ``flow`` is not registered.
            ValueError: If a Flow ID is empty or both Flow IDs are equal.
            ValueMappingError: If an Attribute write cannot be encoded.
            DexServiceError: If FlowService rejects the call, for example with
                ``FAILED_PRECONDITION`` when the point is outside the source
                run's history window or its state is not running.

        Examples:
            >>> result = client.clone_fork_flow(
            ...     session_flow,
            ...     "session-1",
            ...     "session-1-branch",
            ...     CloneForkFlowOptions(
            ...         type=TimeTravelType.STEP_TYPE,
            ...         step_type="AnswerQuestion",
            ...         reason="explore another answer",
            ...     ),
            ... )
            >>> print(result.run_id, result.source_event_id)

        .. versionadded:: 1.45.3
        """
        registered = self.registry._flow_for_instance(flow)
        require_name(source_flow_id)
        require_name(flow_id)
        if source_flow_id == flow_id:
            raise ValueError(
                "clone_fork_flow flow_id must differ from source_flow_id; "
                "use time_travel to return a Flow to an earlier point"
            )
        request = map_clone_fork_flow_request(
            source_flow_id,
            flow_id,
            options,
            self._map_clone_fork_flow_config_override(options),
            self._map_attribute_initializations(
                registered, options._attribute_initializations
            ),
            0 if options.timeout is None else self._seconds32(options.timeout),
        )
        self._negotiate_server_protocol_for_operation(
            "clone_fork_flow", flow_id, "none"
        )
        self._server_protocol.require_clone_fork_flow_support()
        request = self._payloads.encode_message(
            request, PayloadScope(PayloadContext(registered.name, flow_id))
        )
        try:
            response = cast(
                pb.CloneForkFlowResponse, self._service.CloneForkFlow(request)
            )
        except grpc.RpcError as error:
            raise translate_clone_fork_flow_error(
                error, source_flow_id, flow_id
            ) from error
        return clone_fork_flow_result_from_proto(response)

    def skip_timer(
        self,
        flow_id: str,
        step_execution_id: StepExecutionId,
        timer_id: TimerId,
    ) -> None:
        """Make one waiting Timer condition immediately ready.

        Args:
            flow_id: The non-empty active Flow ID.
            step_execution_id: The Step type and positive execution number.
            timer_id: Exactly one Timer condition ID or zero-based index.

        Raises:
            FlowNotActiveOrNotFoundError: If the Flow is missing or closed.
            ValueError: If an identifier is invalid.
            DexServiceError: If FlowService cannot skip the Timer.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        request = pb.SkipTimerRequest(
            flow_id=require_name(flow_id),
            step_execution_id=(
                f"{step_execution_id.step_type}-{step_execution_id.number}"
            ),
        )
        if timer_id.condition_id is not None:
            request.timer_condition_id = timer_id.condition_id
        if timer_id.condition_index is not None:
            request.timer_condition_index = timer_id.condition_index
        self._call(self._service.SkipTimer, request, "skip_timer", flow_id, "active")

    def wait_for_step_completion(
        self,
        flow_id: str,
        step_execution_id: StepExecutionId,
        options: WaitForStepCompletionOptions,
    ) -> None:
        """Block until one Step execution completes or its request timeout expires.

        The Server does not read the request ID for this wait. Request timeout
        covers transparent transport reattachments.
        All long-poll waits on one Flow share a cap that defaults to 1,000
        (``limits.maxLongPollWaitersPerFlow``). A wait over the cap raises
        ``DexServiceError`` with RESOURCE_EXHAUSTED. A wait frees its slot when
        it returns or the caller disconnects.

        Args:
            flow_id: The non-empty active Flow ID.
            step_execution_id: The Step type and positive execution number.
            options: The optional request ID and request timeout.

        Raises:
            ValueError: If the Request ID or request timeout is invalid.
            RequestTimeoutError: If a positive request timeout expires first.
            FlowNotActiveOrNotFoundError: If the Flow is missing or closes first.
            DexServiceError: If FlowService cannot perform the wait.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        request_budget = _ClientRequestBudget(options.request_timeout)
        while True:
            self._negotiate_within_request_budget(
                request_budget, "wait_for_step_completion", flow_id
            )
            request_attempt = request_budget.next_attempt(
                "wait_for_step_completion", flow_id
            )
            try:
                self._call(
                    self._service.WaitForStepCompletion,
                    pb.WaitForStepCompletionRequest(
                        flow_id=require_name(flow_id),
                        step_type=step_execution_id.step_type,
                        step_execution_number=str(step_execution_id.number),
                        request_timeout_seconds=request_attempt.request_timeout_seconds,
                        request_id=options.request_id,
                    ),
                    "wait_for_step_completion",
                    flow_id,
                    "active",
                    request_attempt.transport_timeout_seconds,
                )
                return
            except LongPollTimeoutError:
                continue
            except DexServiceError as error:
                if request_budget.is_timeout(error.code):
                    raise request_budget.timeout_error(
                        "wait_for_step_completion", flow_id
                    ) from error
                raise

    @overload
    def wait_for_attribute_match(
        self,
        flow_id: str,
        attribute: Attribute[ValueT],
        match: AttributeMatch[ValueT],
        options: WaitForAttributeOptions,
    ) -> ValueT:
        """Wait for a singleton Attribute in the current run to satisfy ``match``.

        The Client returns the value observed by the successful wait. The server
        does not read the request ID for this wait. Request timeout covers
        transparent transport reattachments.
        JSON, bytes, and null operands raise ``ValueError`` before transport.
        All long-poll waits on one Flow share a cap that defaults to 1,000
        (``limits.maxLongPollWaitersPerFlow``). A wait over the cap raises
        ``DexServiceError`` with RESOURCE_EXHAUSTED. A wait frees its slot when
        it returns or the caller disconnects.

        Args:
            flow_id: The non-empty active Flow ID.
            attribute: The registered singleton Attribute to observe.
            match: The scalar predicate to await.
            options: The optional request ID and request timeout.

        Returns:
            The current Attribute value that satisfied ``match``.

        Raises:
            ValueError: If an identifier, option, or match operand is invalid.
                Also raised before transport when the Attribute uses
                ``hard_delete_on_null``.
            RequestTimeoutError: If a positive request timeout expires first.
            FlowNotActiveOrNotFoundError: If the Flow is missing or closes first.
            DexServiceError: If FlowService cannot perform the wait.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        ...

    @overload
    def wait_for_attribute_match(
        self,
        flow_id: str,
        attribute: AttributeMap[ValueT],
        instance: str,
        match: AttributeMatch[ValueT],
        options: WaitForAttributeOptions,
    ) -> ValueT:
        """Wait for one AttributeMap instance in the current run to match.

        ``instance`` is encoded as a map key. Match restrictions, Request ID,
        request-timeout and wait-cap behavior, and service errors match
        :meth:`wait_for_attribute_match`.

        Args:
            flow_id: The non-empty active Flow ID.
            attribute: The registered AttributeMap to observe.
            instance: The map instance to observe. Slash is prohibited because it is a reserved character.
            match: The scalar predicate to await.
            options: The optional request ID and request timeout.

        Returns:
            The current AttributeMap value that satisfied ``match``.

        Raises:
            ValueError: If an identifier, option, or match operand is invalid.
                Also raised before transport when the Attribute uses
                ``hard_delete_on_null``.
            RequestTimeoutError: If a positive request timeout expires first.
            FlowNotActiveOrNotFoundError: If the Flow is missing or closes first.
            DexServiceError: If FlowService cannot perform the wait.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        ...

    def wait_for_attribute_match(
        self,
        flow_id: str,
        attribute: Attribute[Any] | AttributeMap[Any],
        *args: object,
        **kwargs: object,
    ) -> Any:
        """Wait for a singleton Attribute or AttributeMap instance to match.

        Singleton form is ``wait_for_attribute_match(flow_id, attribute, match,
        options)``; map form adds ``instance`` before ``match``.

        Args:
            flow_id: The non-empty active Flow ID.
            attribute: The registered Attribute or AttributeMap to observe.
            *args: Positional match and options, optionally preceded by a map instance.
            **kwargs: The same arguments supplied by name.

        Returns:
            The current value that satisfied the match.

        Raises:
            TypeError: If arguments do not match the Attribute definition.
            ValueError: If an identifier, option, or expected value is invalid.
                Also raised before transport when the Attribute uses
                ``hard_delete_on_null``, or when ``payload_encryption`` would
                encrypt the Attribute: it has no index, is not declared with
                ``plaintext=True``, or is not registered.
            RequestTimeoutError: If a positive request timeout expires first.
            FlowNotActiveOrNotFoundError: If the Flow is missing or closes first.
            DexServiceError: If FlowService cannot perform the wait.
            RuntimeError: If the Server reports a protocol range without protocol 4.

        .. versionchanged:: 1.45.16
           Rejects an Attribute that payload encryption would encrypt.
        """
        instance, match, options = self._attribute_wait_arguments(
            attribute, args, kwargs
        )
        return self._wait_for_attribute_match(
            flow_id, attribute, instance, match, options
        )

    def _wait_for_attribute_match(
        self,
        flow_id: str,
        attribute: Attribute[Any] | AttributeMap[Any],
        instance: str | None,
        match: object,
        options: WaitForAttributeOptions,
    ) -> Any:
        _require_attribute_wait_supported(attribute)
        self._payloads.transformer.require_plaintext_attribute(
            self._payloads.transformer.registered_attribute(attribute),
            attribute.name,
            "wait_for_attribute_match",
        )
        encoded_match = _encode_attribute_match(
            cast(AttributeMatch[Any], match),
            self._values,
            self._values.codec(attribute.value_type),
        )
        encoded_match.key = self._definition_name(attribute, instance)
        payload_context = PayloadContext("", flow_id)
        request_budget = _ClientRequestBudget(options.request_timeout)
        while True:
            self._negotiate_within_request_budget(
                request_budget, "wait_for_attribute_match", flow_id
            )
            request_attempt = request_budget.next_attempt(
                "wait_for_attribute_match", flow_id
            )
            try:
                response = cast(
                    pb.WaitForAttributeResponse,
                    self._call(
                        self._service.WaitForAttribute,
                        pb.WaitForAttributeRequest(
                            flow_id=require_name(flow_id),
                            match=encoded_match,
                            request_timeout_seconds=(
                                request_attempt.request_timeout_seconds
                            ),
                            request_id=options.request_id,
                        ),
                        "wait_for_attribute_match",
                        flow_id,
                        "active",
                        request_attempt.transport_timeout_seconds,
                        payload_context=payload_context,
                    ),
                )
                if not response.HasField("matched_value"):
                    raise ValueError("wait_for_attribute_match response is incomplete")
                response = self._payloads.decode_message(
                    response, PayloadScope(payload_context)
                )
                return self._values.decode(
                    response.matched_value,
                    self._values.codec(attribute.value_type),
                )
            except LongPollTimeoutError:
                continue
            except DexServiceError as error:
                if request_budget.is_timeout(error.code):
                    raise request_budget.timeout_error(
                        "wait_for_attribute_match", flow_id
                    ) from error
                raise

    def update_flow_config(self, flow_id: str, config: FlowConfig) -> None:
        """Update specified mutable configuration fields for an active Flow.

        The update affects later decisions and does not recall work already
        dispatched. Unspecified fields and the existing Worker target remain
        unchanged. An empty ``FlowConfig()`` leaves all configuration unchanged.

        Args:
            flow_id: The non-empty active Flow ID.
            config: The new optional configuration fields.

        Raises:
            FlowNotActiveOrNotFoundError: If the Flow is missing or closed.
            ValueError: If a configuration value is invalid.
            DexServiceError: If FlowService cannot apply the update.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        self._call(
            self._service.UpdateFlowConfig,
            pb.UpdateFlowConfigRequest(
                flow_id=require_name(flow_id),
                flow_config=self._map_flow_config(config),
            ),
            "update_flow_config",
            flow_id,
            "active",
        )

    def upload_flow_definitions(
        self,
        documents: Sequence[FlowDefinitionDocument],
        force: bool = False,
    ) -> list[FlowDefinitionUploadResult]:
        """Store Flow Definition Graph documents on the Server for Dex Web.

        Use it from a CI or deploy script to publish definitions without
        starting a Worker. A Worker configured with ``flow_definition_paths`` or
        ``flow_definitions`` uploads its own definitions at start instead.

        The Server keeps one document for each Flow type. It stores an uploaded
        document when none exists, or when the stored one has a different digest
        and an earlier ``generated_at``. Otherwise it keeps the stored document
        and reports ``KEPT_EXISTING``. With ``force=True`` it replaces every
        stored document whose digest differs, whatever its ``generated_at``; use
        that to roll a definition back on purpose. An identical document is
        always ``UNCHANGED``.

        The SDK validates every document first and rewrites an absolute
        ``source.path`` as ``FlowDefinitionDocument`` describes. It sends at most
        256 documents, and at most 16 MiB of content, in each request; a larger
        single document goes alone. A larger upload therefore takes several
        requests and is not atomic: an error can leave earlier batches stored.
        An outcome this SDK does not know is reported as ``UNSPECIFIED``. The
        Server rejects a whole request, storing nothing from it, when any of
        its documents is invalid.

        .. versionadded:: 1.45.0

        Examples:
            >>> from datetime import datetime, timezone
            >>> from pathlib import Path
            >>> path = Path("build/flow-definitions/order-flow.json")
            >>> results = client.upload_flow_definitions(
            ...     [
            ...         FlowDefinitionDocument(
            ...             "OrderFlow",
            ...             path.read_bytes(),
            ...             datetime.fromtimestamp(path.stat().st_mtime, timezone.utc),
            ...         )
            ...     ]
            ... )
            >>> for result in results:
            ...     print(result.flow_type, result.outcome.value)

        Args:
            documents: Documents to store, each with a distinct Flow type. The
                Flow types do not need to be registered in this Client's
                Registry. An empty sequence sends no request.
            force: Whether to replace stored documents with a different digest
                even when they were generated later.

        Returns:
            One result for each document, in the order given.

        Raises:
            ValueError: If a document is not a JSON object whose
                ``schemaVersion`` starts with ``"2."`` and whose ``flow.name``
                equals its Flow type, or two documents share a Flow type.
            DexServiceError: If FlowService rejects or cannot store a batch,
                for example with ``INVALID_ARGUMENT`` for a document the Server
                rejects or ``UNIMPLEMENTED`` for a Server without this API.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        definitions = prepare_flow_definitions((), documents)
        results: list[FlowDefinitionUploadResult] = []
        for request, _ in upload_requests(
            definitions, flow_definition_uploader(sdk_version()), force
        ):
            response = cast(
                pb.UploadFlowDefinitionsResponse,
                self._call(
                    self._service.UploadFlowDefinitions,
                    request,
                    "upload_flow_definitions",
                    None,
                    "none",
                ),
            )
            results.extend(upload_results_from_response(response))
        return results

    def health_check(self) -> bool:
        """Call the FlowService health endpoint.

        Returns:
            ``True`` when the service returns successfully.

        Raises:
            DexServiceError: If the service is unhealthy or unreachable.
            RuntimeError: If the Server reports a protocol range without protocol 4.
        """
        from google.protobuf import empty_pb2

        self._call(
            self._service.HealthCheck,
            empty_pb2.Empty(),
            "health_check",
            None,
            "none",
        )
        return True

    def close(self) -> None:
        """Close the owned gRPC channel.

        ``close`` is idempotent. Other Client methods must not be called afterward.
        The Registry and BlobCache remain owned by the caller.
        """
        if self._closed:
            return
        self._closed = True
        self._channel.close()

    def _negotiate_server_protocol(self, deadline: float | None = None) -> None:
        if self._server_protocol.version != 0:
            return
        self._raise_cached_server_protocol_error()
        remaining = remaining_negotiation_seconds(deadline)
        if remaining is None:
            self._server_protocol_lock.acquire()
        elif remaining <= 0 or not self._server_protocol_lock.acquire(
            timeout=remaining
        ):
            raise ServerProtocolNegotiationTimeoutError()
        try:
            if self._server_protocol.version != 0:
                return
            self._raise_cached_server_protocol_error()
            remaining = remaining_negotiation_seconds(deadline)
            if remaining is None:
                server_info = self._service.GetServerInfo(empty_pb2.Empty())
            elif remaining <= 0:
                raise ServerProtocolNegotiationTimeoutError()
            else:
                server_info = self._service.GetServerInfo(
                    empty_pb2.Empty(), timeout=remaining
                )
            try:
                negotiated_version = negotiate_server_protocol(
                    server_info, sdk_version()
                )
            except RuntimeError as failure:
                self._server_protocol_error_message = str(failure)
                raise
            self._server_protocol.record_version(negotiated_version)
        finally:
            self._server_protocol_lock.release()

    def _raise_cached_server_protocol_error(self) -> None:
        # A fresh exception per call keeps tracebacks from accumulating.
        if self._server_protocol_error_message is not None:
            raise RuntimeError(self._server_protocol_error_message)

    def _negotiate_server_protocol_for_operation(
        self,
        operation: str,
        flow_id: str | None,
        requirement: FlowTargetRequirement,
        deadline: float | None = None,
    ) -> None:
        try:
            self._negotiate_server_protocol(deadline)
        except grpc.RpcError as error:
            raise translate_rpc_error(error, operation, flow_id, requirement) from error
        except ServerProtocolNegotiationTimeoutError as error:
            raise DexServiceError(
                grpc.StatusCode.DEADLINE_EXCEEDED,
                ErrorSubStatus.UNCATEGORIZED,
                "Server protocol negotiation did not finish before the request timeout",
                operation,
                flow_id,
            ) from error

    def _negotiate_within_request_budget(
        self,
        request_budget: _ClientRequestBudget,
        operation: str,
        flow_id: str,
    ) -> None:
        try:
            self._negotiate_server_protocol_for_operation(
                operation, flow_id, "active", request_budget.deadline
            )
        except DexServiceError as error:
            # Negotiation shares this budget, so its deadline is the budget deadline.
            if error.code is grpc.StatusCode.DEADLINE_EXCEEDED or (
                request_budget.is_timeout(error.code)
            ):
                raise request_budget.timeout_error(operation, flow_id) from error
            raise

    def _wait_for_flow_response(
        self,
        flow_id: str,
        run_id: str,
        timeout: timedelta | None,
    ) -> pb.FlowResult:
        request = pb.WaitForFlowRequest(
            flow_id=require_name(flow_id),
            run_id=run_id,
            needs_results=True,
        )
        if timeout is not None:
            request.wait_time_seconds = self._seconds32(timeout)
        response = cast(
            pb.FlowResult,
            self._call(
                self._service.WaitForFlow,
                request,
                "wait_for_flow",
                flow_id,
                "existing",
            ),
        )
        return response

    def _map_start_options(
        self, registered: _RegisteredFlow, options: StartFlowOptions
    ) -> pb.FlowStartOptions:
        mapped = pb.FlowStartOptions(
            id_reuse_policy={
                IdReusePolicy.DEFAULT: pb.ID_REUSE_POLICY_UNSPECIFIED,
                IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED: (
                    pb.ID_REUSE_POLICY_ALLOW_IF_PREVIOUS_EXISTS_ABNORMALLY
                ),
                IdReusePolicy.ALLOW_IF_NOT_RUNNING: (
                    pb.ID_REUSE_POLICY_ALLOW_IF_NO_RUNNING
                ),
                IdReusePolicy.ALLOW_TERMINATE_IF_RUNNING: (
                    pb.ID_REUSE_POLICY_ALLOW_TERMINATE_IF_RUNNING
                ),
                IdReusePolicy.DISALLOW: pb.ID_REUSE_POLICY_DISALLOW_REUSE,
            }[options.id_reuse_policy],
            flow_already_started_options=pb.FlowAlreadyStartedOptions(
                ignore_already_started_error=options.ignore_already_started
            ),
        )
        if options.start_delay is not None:
            mapped.flow_start_delay_seconds = self._seconds32(options.start_delay)
        if options.retry_policy is not None:
            mapped.retry_policy.CopyFrom(self._map_flow_retry(options.retry_policy))
        mapped.attributes.extend(
            self._map_attribute_initializations(
                registered, options._attribute_initializations
            )
        )
        mapped.attributes.extend(
            registered.initial_work_queue_permissions_writes(mapped.attributes)
        )
        mapped.flow_config_override.CopyFrom(
            self._map_flow_config(options.config_override)
        )
        mapped.flow_config_override.worker_target.CopyFrom(
            pb.WorkerTarget(is_pull_mode=True, task_queue=options.task_queue)
        )
        return mapped

    def _map_attribute_initializations(
        self,
        registered: _RegisteredFlow,
        initializations: tuple[_AttributeInitialization, ...],
    ) -> list[pb.AttributeWrite]:
        writes: list[pb.AttributeWrite] = []
        for initialization in initializations:
            definition = initialization.definition
            _require_matching_hard_delete_on_null(
                registered.name, registered.persistence.get(definition.name), definition
            )
            key = self._definition_name(definition, initialization.instance)
            write = pb.AttributeWrite(
                key=key,
                value=self._values.encode(
                    initialization.value,
                    self._values.codec(definition.value_type),
                ),
                index_config=self._values.index_config(
                    definition.index, isinstance(definition, AttributeMap)
                ),
            )
            _apply_attribute_store_sync(write, definition)
            _apply_hard_delete_on_null(write, definition)
            writes.append(write)
        return writes

    def _map_clone_fork_flow_config_override(
        self, options: CloneForkFlowOptions
    ) -> pb.FlowConfig | None:
        # No override keeps every FlowConfig value of the source run.
        if options.config_override is None and not options.task_queue:
            return None
        mapped = self._map_flow_config(options.config_override)
        if options.task_queue:
            mapped.worker_target.CopyFrom(
                pb.WorkerTarget(is_pull_mode=True, task_queue=options.task_queue)
            )
        return mapped

    def _map_flow_config(self, config: FlowConfig | None) -> pb.FlowConfig:
        mapped = pb.FlowConfig()
        if config is not None:
            if config.active_step_search_mode is not None:
                mapped.active_step_search_mode = {
                    ActiveStepSearchMode.DEFAULT: (
                        pb.ACTIVE_STEP_SEARCH_MODE_UNSPECIFIED
                    ),
                    ActiveStepSearchMode.ALL: (
                        pb.ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_ALL
                    ),
                    ActiveStepSearchMode.WITH_WAIT_FOR: (
                        pb.ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_STEPS_WITH_WAIT_FOR
                    ),
                    ActiveStepSearchMode.DISABLED: (
                        pb.ACTIVE_STEP_SEARCH_MODE_DISABLED
                    ),
                }[config.active_step_search_mode]
            if config.step_durability is not None:
                mapped.step_durability = {
                    StepDurability.DEFAULT: pb.STEP_DURABILITY_UNSPECIFIED,
                    StepDurability.SYNC: pb.STEP_DURABILITY_SYNC,
                    StepDurability.ASYNC: pb.STEP_DURABILITY_ASYNC,
                }[config.step_durability]
            if config.attribute_store_names is not None:
                mapped.attribute_store_names.CopyFrom(
                    pb.AttributeStoreNames(names=config.attribute_store_names)
                )
            if config.history_window_events is not None:
                mapped.history_window_events = config.history_window_events
            if config.offload_history is not None:
                mapped.offload_history = config.offload_history
        return mapped

    @staticmethod
    def _map_flow_retry(retry: RetryPolicy) -> pb.FlowRetryPolicy:
        mapped = pb.FlowRetryPolicy(
            backoff_coefficient=retry.backoff_coefficient,
            maximum_attempts=retry.maximum_attempts,
        )
        if retry.initial_interval is not None:
            mapped.initial_interval_seconds = Client._seconds32(retry.initial_interval)
        if retry.maximum_interval is not None:
            mapped.maximum_interval_seconds = Client._seconds32(retry.maximum_interval)
        return mapped

    @staticmethod
    def _definition_name(
        definition: Attribute[Any] | AttributeMap[Any] | Channel[Any] | ChannelMap[Any],
        instance: str | None,
    ) -> str:
        if isinstance(definition, (AttributeMap, ChannelMap)):
            if instance is None:
                raise ValueError("dynamic definition requires an instance")
            return Registry.physical_name(definition.name, instance)
        if instance is not None:
            raise ValueError("static definition cannot use an instance")
        return definition.name

    @staticmethod
    def _attribute_wait_arguments(
        definition: Attribute[Any] | AttributeMap[Any],
        args: tuple[object, ...],
        kwargs: dict[str, object],
    ) -> tuple[str | None, object, WaitForAttributeOptions]:
        parameter_names: tuple[str, ...]
        if isinstance(definition, Attribute):
            parameter_names = ("match", "options")
        elif isinstance(definition, AttributeMap):
            parameter_names = ("instance", "match", "options")
        else:
            raise TypeError("wait_for_attribute_match received invalid arguments")
        if len(args) > len(parameter_names):
            raise TypeError("wait_for_attribute_match received invalid arguments")
        arguments = dict(zip(parameter_names, args))
        for name, value in kwargs.items():
            if name not in parameter_names or name in arguments:
                raise TypeError("wait_for_attribute_match received invalid arguments")
            arguments[name] = value
        if set(arguments) != set(parameter_names):
            raise TypeError("wait_for_attribute_match received invalid arguments")
        options = arguments["options"]
        if not isinstance(options, WaitForAttributeOptions):
            raise TypeError("wait_for_attribute_match received invalid arguments")
        if isinstance(definition, Attribute):
            return None, arguments["match"], options
        instance = arguments["instance"]
        if not isinstance(instance, str):
            raise TypeError("wait_for_attribute_match received invalid arguments")
        return instance, arguments["match"], options

    @staticmethod
    def _resolve_timeout_policy(
        registered: Any, options: StartFlowOptions
    ) -> pb.FlowTimeoutPolicy:
        policy = _resolve_flow_timeout_policy(
            registered.name,
            registered.has_timeout_handler,
            options.timeout,
            options.timeout_policy,
        )
        return {
            FlowTimeoutPolicy.DEFAULT: pb.FLOW_TIMEOUT_POLICY_UNSPECIFIED,
            FlowTimeoutPolicy.FAIL: pb.FLOW_TIMEOUT_POLICY_FAIL,
            FlowTimeoutPolicy.CANCEL: pb.FLOW_TIMEOUT_POLICY_CANCEL,
            FlowTimeoutPolicy.HANDLER: pb.FLOW_TIMEOUT_POLICY_HANDLER,
        }[policy]

    @staticmethod
    def _map_timeout_policy(policy: FlowTimeoutPolicy) -> pb.FlowTimeoutPolicy:
        return {
            FlowTimeoutPolicy.DEFAULT: pb.FLOW_TIMEOUT_POLICY_UNSPECIFIED,
            FlowTimeoutPolicy.FAIL: pb.FLOW_TIMEOUT_POLICY_FAIL,
            FlowTimeoutPolicy.CANCEL: pb.FLOW_TIMEOUT_POLICY_CANCEL,
            FlowTimeoutPolicy.HANDLER: pb.FLOW_TIMEOUT_POLICY_HANDLER,
        }[policy]

    @staticmethod
    def _seconds32(duration: timedelta) -> int:
        seconds = duration.total_seconds()
        if seconds < 0 or not seconds.is_integer() or seconds > 2**31 - 1:
            raise ValueError("duration must be whole seconds within int32")
        return int(seconds)

    @staticmethod
    def _map_flow_status(status: int) -> FlowStatus:
        statuses: dict[int, FlowStatus] = {
            int(pb.FLOW_STATUS_RUNNING): FlowStatus.RUNNING,
            int(pb.FLOW_STATUS_COMPLETED): FlowStatus.COMPLETED,
            int(pb.FLOW_STATUS_FAILED): FlowStatus.FAILED,
            int(pb.FLOW_STATUS_SERVER_SIDE_TIMEOUT_INTERNAL_ONLY): (
                FlowStatus.SERVER_SIDE_TIMEOUT_INTERNAL_ONLY
            ),
            int(pb.FLOW_STATUS_TERMINATED): FlowStatus.TERMINATED,
            int(pb.FLOW_STATUS_CANCELED): FlowStatus.CANCELED,
        }
        try:
            return statuses[status]
        except KeyError as error:
            raise ValueError(f"unknown Flow status {status}") from error

    @staticmethod
    def _map_flow_error_type(error_type: int) -> FlowErrorType | None:
        error_types: dict[int, FlowErrorType] = {
            int(pb.FLOW_ERROR_TYPE_STEP_DECISION_FAILING_FLOW): (
                FlowErrorType.STEP_DECISION_FAILED
            ),
            int(
                pb.FLOW_ERROR_TYPE_CLIENT_API_FAILING_FLOW
            ): FlowErrorType.CLIENT_API_FAILED,
            int(pb.FLOW_ERROR_TYPE_WORKER_API_FAIL): FlowErrorType.WORKER_API_FAILED,
            int(pb.FLOW_ERROR_TYPE_INVALID_USER_FLOW_CODE): (
                FlowErrorType.INVALID_USER_FLOW_CODE
            ),
            int(pb.FLOW_ERROR_TYPE_INTERNAL): FlowErrorType.INTERNAL,
            int(pb.FLOW_ERROR_TYPE_FLOW_TIMEOUT): FlowErrorType.FLOW_TIMEOUT,
            int(pb.FLOW_ERROR_TYPE_SUB_FLOW_ABANDONED): (
                FlowErrorType.SUB_FLOW_ABANDONED
            ),
        }
        return error_types.get(error_type)

    def _call(
        self,
        method: Callable[..., Any],
        request: Any,
        operation: str,
        flow_id: str | None,
        requirement: FlowTargetRequirement,
        timeout: float | None = None,
        payload_context: PayloadContext | None = None,
    ) -> Any:
        deadline = None if timeout is None else monotonic() + timeout
        self._negotiate_server_protocol_for_operation(
            operation, flow_id, requirement, deadline
        )
        if payload_context is not None:
            request = self._payloads.encode_message(
                request, PayloadScope(payload_context)
            )
        elif self._payloads.transformer.might_encode(request):
            raise RuntimeError(f"{operation} request needs a PayloadContext")
        if deadline is not None:
            timeout = max(0.0, deadline - monotonic())
        try:
            if timeout is None:
                return method(request)
            return method(request, timeout=timeout)
        except grpc.RpcError as error:
            raise translate_rpc_error(error, operation, flow_id, requirement) from error
