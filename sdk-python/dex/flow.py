# Legacy Materials in this file remain under their original licenses.
# See LEGACY_NOTICES.md.

# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications after the Legacy Cutoff are licensed under the
# Sustainable Use License 1.0.
# Legacy Materials remain under their original licenses.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

from abc import ABC
from collections.abc import Generator as GeneratorABC
from dataclasses import dataclass, field, replace
from datetime import timedelta
from inspect import (
    isasyncgenfunction,
    iscoroutinefunction,
    isgeneratorfunction,
    signature,
)
from types import MappingProxyType
from typing import (
    Any,
    Callable,
    Generic,
    Iterable,
    Sequence,
    TypeVar,
    get_args,
    get_origin,
    get_type_hints,
    overload,
)
from urllib.parse import quote

from dex._utils import require_map_instance, require_name
from dex.action import (
    Action,
    _action_permission_mappings_for_writes,
    _compile_action,
    _initial_work_queue_permissions_write,
    _RegisteredAction,
    WORK_QUEUE_PERMISSIONS_INDEX_KEY,
)
from dex.attribute import Attribute, AttributeLock, AttributeMap, AttributeMapLoad
from dex.channel import Channel, ChannelMap, ChannelMapLoad
from dex.codec import Codec, CodecRegistry, WireKind
from dex.context import AsyncContext, Context
from dex.dexpb import dex_pb2 as pb
from dex.join import Join
from dex.runtime_errors import FlowDefinitionError
from dex.rpc_invoke_options import RPCInvokeOptions
from dex.step import (
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    StepOutput,
    StepRef,
    StepTarget,
    _StepDef,
)
from dex.stream import Stream
from dex.wait import Wait

OutputT = TypeVar("OutputT")
StartT = TypeVar("StartT")
CallableT = TypeVar("CallableT", bound=Callable[..., Any])
_PersistenceDefinition = (
    Attribute[Any] | AttributeMap[Any] | Channel[Any] | ChannelMap[Any] | Stream[Any]
)
_DeclaredPersistenceDefinition = _PersistenceDefinition | Join[Any]


@dataclass(frozen=True)
class _RPCOptions:
    name: str | None
    timeout: timedelta | None
    lock_attributes: tuple[AttributeLock, ...]
    is_transactional: bool
    load_attribute_maps: tuple[AttributeMap[Any], ...]
    load_attribute_map_instances: tuple[AttributeMapLoad, ...]
    load_channels: tuple[Channel[Any], ...]
    load_channel_maps: tuple[ChannelMap[Any], ...]
    load_channel_map_instances: tuple[ChannelMapLoad, ...]
    action: Action | None = None
    lock_wait_millis: int | None = None


@overload
def rpc(handler: CallableT) -> CallableT: ...


@overload
def rpc(
    *,
    name: str | None = None,
    timeout: timedelta | None = None,
    lock_wait: timedelta | None = None,
    lock_attributes: Sequence[AttributeLock] = (),
    is_transactional: bool = False,
    load_attribute_maps: Sequence[AttributeMap[Any]] = (),
    load_attribute_map_instances: Sequence[AttributeMapLoad] = (),
    load_channels: Sequence[Channel[Any]] = (),
    load_channel_maps: Sequence[ChannelMap[Any]] = (),
    load_channel_map_instances: Sequence[ChannelMapLoad] = (),
    action: Action | None = None,
) -> Callable[[CallableT], CallableT]: ...


def rpc(
    handler: CallableT | None = None,
    *,
    name: str | None = None,
    timeout: timedelta | None = None,
    lock_wait: timedelta | None = None,
    lock_attributes: Sequence[AttributeLock] = (),
    is_transactional: bool = False,
    load_attribute_maps: Sequence[AttributeMap[Any]] = (),
    load_attribute_map_instances: Sequence[AttributeMapLoad] = (),
    load_channels: Sequence[Channel[Any]] = (),
    load_channel_maps: Sequence[ChannelMap[Any]] = (),
    load_channel_map_instances: Sequence[ChannelMapLoad] = (),
    action: Action | None = None,
) -> CallableT | Callable[[CallableT], CallableT]:
    """Mark a Flow method as a typed RPC handler.

    Use ``@rpc`` with defaults or call ``@rpc(...)`` with configuration. A handler
    receives Context plus zero or one typed input and returns ``RPCResult[T]`` or
    ``None``. Registry construction validates annotations and Attribute locks.

    Args:
        handler: The decorated bound-method function when used as ``@rpc``.
        name: Optional protocol RPC name; defaults to the method name.
        timeout: Optional non-negative handler timeout.
        lock_wait: Maximum time to wait for all locks, in whole milliseconds up to
            4294967295. None uses half the handler timeout. Zero fails immediately on
            contention. Waiting uses the caller deadline and preserves the handler timeout.
            The server rejects a wait longer than the handler timeout with
            ``INVALID_ARGUMENT``. A server-zd release before 0.1.38 ignores
            ``lock_wait`` and raises ``RpcLockConflictError`` at once on contention.
        lock_attributes: Attribute locks held for the entire handler invocation.
        is_transactional: Request transactional reads and writes even without locks.
        load_attribute_maps: AttributeMaps whose current instances are loaded.
        load_attribute_map_instances: Exact instances created by ``AttributeMap.load``.
        load_channels: Channels whose pending messages are loaded.
        load_channel_maps: ChannelMaps whose current instance messages are loaded.
        load_channel_map_instances: Exact instances created by
            ``ChannelMap.load_messages``.
        action: Optional :class:`dex.Action` that lets a person invoke this RPC
            from Dex Web. Registry construction validates it against the Flow's
            persistence schema. ``None`` leaves the RPC outside Dex Web Actions
            and Work Queue permission projection.

    .. versionchanged:: 1.45.18
       Added ``lock_wait``.

    .. versionchanged:: 1.39.0
       Added ``action``.

    Returns:
        The original handler, or a decorator that returns it after attaching options.

    Raises:
        ValueError: If ``name`` is empty or ``timeout`` is negative.

    Examples:
        >>> class Orders(Flow[None]):
        ...     @rpc(timeout=timedelta(seconds=10), lock_attributes=(status.lock(),))
        ...     def cancel(self, context: Context, reason: str) -> RPCResult[bool]:
        ...         status.set(context, "canceled")
        ...         return RPCResult(True)
    """
    if name is not None:
        require_name(name)
    if timeout is not None and timeout < timedelta(0):
        raise ValueError("RPC timeout must not be negative")

    lock_wait_millis = None
    if lock_wait is not None:
        lock_wait_millis, remainder = divmod(lock_wait, timedelta(milliseconds=1))
        if remainder or not 0 <= lock_wait_millis <= 0xFFFFFFFF:
            raise ValueError("RPC lock_wait must be 0 to 4294967295 whole milliseconds")

    def decorate(handler: CallableT) -> CallableT:
        setattr(
            handler,
            "__dex_rpc_options__",
            _RPCOptions(
                name,
                timeout,
                tuple(lock_attributes),
                is_transactional,
                tuple(load_attribute_maps),
                tuple(load_attribute_map_instances),
                tuple(load_channels),
                tuple(load_channel_maps),
                tuple(load_channel_map_instances),
                action,
                lock_wait_millis,
            ),
        )
        return handler

    if handler is not None:
        return decorate(handler)
    return decorate


@dataclass(frozen=True)
class RPCResult(Generic[OutputT]):
    """Return typed RPC output, next-Step movements, and Step cancellation.

    Attributes:
        output: The value decoded into the Client caller's expected output type.
        next_steps: Step movements applied atomically with handler persistence writes.
        canceling_steps: Flow-wide Step types canceled before next Steps are queued.
            Each entry is a class, registered instance, or StepRef; narrow it before
            use. The Worker validates entries when it applies this result, and an
            invalid entry raises FlowDefinitionError.
    """

    output: OutputT
    next_steps: tuple[StepMovement[Any], ...] = ()
    canceling_steps: tuple[StepTarget[Any], ...] = ()

    def with_canceling_steps(self, *steps: StepTarget[Any]) -> RPCResult[OutputT]:
        """Return a result canceling all current executions of selected Step types.

        Dex resolves the selection after RPC persistence commits and before ``next_steps``.
        Finished, already-canceled, and absent executions are no-ops. RPCs cannot select
        siblings because an RPC has no Step execution lineage. The Worker validates
        each target when it applies the returned result.

        .. versionchanged:: 1.28.0
           Accepts registered instances and StepRef as well as unambiguous classes.

        Args:
            *steps: Registered instances, StepRef values, or unambiguous Step classes.

        Returns:
            A new RPCResult containing the combined cancellation selectors.
        """
        combined = list(self.canceling_steps)
        for step in steps:
            if all(step is not current for current in combined):
                combined.append(step)
        return replace(self, canceling_steps=tuple(combined))


@dataclass(frozen=True)
class PersistenceSchema:
    """Declare the Attributes, Channels, and Streams owned by a Flow type.

    Definitions must have unique names and are immutable after Registry creation.

    Attributes:
        attributes: Singleton and map Attribute definitions.
        channels: Singleton and map Channel definitions. ``of`` stores each Join
            as its underlying ChannelMap.
        streams: Best-effort Stream definitions.

    Examples:
        >>> schema = PersistenceSchema.of(status, balances, approvals, events)
    """

    attributes: tuple[Attribute[Any] | AttributeMap[Any], ...] = ()
    channels: tuple[Channel[Any] | ChannelMap[Any], ...] = ()
    streams: tuple[Stream[Any], ...] = ()

    @staticmethod
    def of(*definitions: _DeclaredPersistenceDefinition) -> PersistenceSchema:
        """Partition persistence definitions into Attributes, Channels, and Streams.

        A Join registers as its underlying ChannelMap, so its name must differ
        from every other definition of the Flow.

        .. versionchanged:: 1.44.0
           Accepts Join definitions.

        Args:
            *definitions: Attribute, AttributeMap, Channel, ChannelMap, Join, or
                Stream definitions.

        Returns:
            A schema with each category kept in argument order.

        Raises:
            TypeError: If a value is not a supported persistence definition.
        """
        attributes: list[Attribute[Any] | AttributeMap[Any]] = []
        channels: list[Channel[Any] | ChannelMap[Any]] = []
        streams: list[Stream[Any]] = []
        for definition in definitions:
            if isinstance(definition, (Attribute, AttributeMap)):
                attributes.append(definition)
            elif isinstance(definition, (Channel, ChannelMap)):
                channels.append(definition)
            elif isinstance(definition, Join):
                channels.append(definition.channel_map)
            elif isinstance(definition, Stream):
                streams.append(definition)
            else:
                raise TypeError("unsupported persistence definition")
        return PersistenceSchema(tuple(attributes), tuple(channels), tuple(streams))


class Flow(Generic[StartT], ABC):
    """Define a durable application Flow and its registered API surface.

    Subclasses return their Steps and persistence schema and may expose methods
    decorated with :func:`rpc`. Construct one Flow instance and pass it to Registry;
    Client calls must use that same registered instance.
    """

    def get_flow_type(self) -> str:
        """Return the protocol Flow type used by Client and Dex.

        Override it to decouple the type from the Python class name.

        Returns:
            A non-empty Flow type unique within the Registry.
        """
        return type(self).__name__

    def get_steps(self) -> StepList[StartT]:
        """Return the Step definitions for this Flow.

        Returns:
            A StepList with zero or one starting Step and all reachable Steps.
        """
        return StepList.empty()

    def get_persistence_schema(self) -> PersistenceSchema:
        """Return the Attributes and Channels owned by this Flow.

        Returns:
            The persistence schema; the default is empty.
        """
        return PersistenceSchema.of()

    def handle_timeout(self, context: Context) -> StepDecision:
        """Handle expiration of this Flow's durable soft-timeout timer.

        Override this method to make a positive timeout default to ``HANDLER``.
        Async Flow implementations may use ``async def`` with the same annotations.
        The returned StepDecision uses ordinary Execute validation and may transition,
        dead-end, complete, fail, or request graceful completion.

        Args:
            context: The timeout-handler invocation Context; do not retain it.

        Returns:
            The decision applied after the timeout timer completes or is skipped.

        Raises:
            NotImplementedError: If called without an application override.
        """
        raise NotImplementedError("Flow has no timeout handler")


@dataclass(frozen=True)
class _RegisteredStep:
    name: str
    step: Step[Any]
    input_type: object
    input_codec: Codec[Any]
    starting: bool
    skips_wait_for: bool


@dataclass(frozen=True)
class _StepLockKeys:
    """Registration-time lock keys of one Step; declared lock requirements count only these."""

    wait_for: frozenset[str] = frozenset()
    execute: frozenset[str] = frozenset()


@dataclass(frozen=True)
class _StepOptionsSnapshot:
    """Registration-time options of one Step in a Flow that declares a lock requirement.

    ``options`` has empty lock fields; default sends and the check use the keys.
    """

    options: StepOptions | None
    wait_for_lock_keys: tuple[str, ...] = ()
    execute_lock_keys: tuple[str, ...] = ()


def _declares_lock_requirement(
    definitions: Iterable[_PersistenceDefinition],
) -> bool:
    """Return whether any definition requires a lock for its writes or publishes."""
    for definition in definitions:
        if isinstance(definition, (Attribute, AttributeMap)):
            if definition.writes_require_lock is not False:
                return True
        elif isinstance(definition, (Channel, ChannelMap)):
            if definition.publishes_require_lock is not None:
                return True
    return False


@dataclass(frozen=True)
class _RegisteredRPC:
    name: str
    method: Callable[..., Any]
    options: _RPCOptions
    input_codec: Codec[Any] | None
    output_codec: Codec[Any] | None
    locks: tuple[str, ...]
    load_attribute_map_instances: tuple[str, ...]
    load_channel_names: tuple[str, ...]
    load_channel_map_instances: tuple[str, ...]


@dataclass(frozen=True)
class _RegisteredFlow:
    name: str
    flow: Flow[Any]
    has_timeout_handler: bool
    steps: MappingProxyType[str, _RegisteredStep]
    steps_by_class: MappingProxyType[type[Step[Any]], tuple[_RegisteredStep, ...]]
    start_step: _RegisteredStep | None
    rpcs: MappingProxyType[str, _RegisteredRPC]
    persistence: MappingProxyType[str, _PersistenceDefinition]
    actions: tuple[_RegisteredAction, ...] = ()
    step_lock_keys: MappingProxyType[str, _StepLockKeys] = field(
        default_factory=lambda: MappingProxyType({})
    )
    # Empty unless the Flow declares a lock requirement.
    step_options_snapshots: MappingProxyType[str, _StepOptionsSnapshot] = field(
        default_factory=lambda: MappingProxyType({})
    )

    def step_options_snapshot(
        self, step: _RegisteredStep
    ) -> _StepOptionsSnapshot | None:
        """Return the registration-time options of ``step``, or ``None`` to read them again."""
        return self.step_options_snapshots.get(step.name)

    def action_permission_mappings_for_writes(
        self, writes: Sequence[pb.AttributeWrite]
    ) -> pb.ActionPermissionMappings | None:
        return _action_permission_mappings_for_writes(self.actions, writes)

    def initial_work_queue_permissions_writes(
        self, initial_writes: Sequence[pb.AttributeWrite]
    ) -> list[pb.AttributeWrite]:
        write = _initial_work_queue_permissions_write(self.actions, initial_writes)
        return [] if write is None else [write]

    def step(self, name: str) -> _RegisteredStep:
        try:
            return self.steps[name]
        except KeyError as error:
            raise FlowDefinitionError(
                f"Flow {self.name} Step is not registered: {name}"
            ) from error

    def step_target(self, target: StepTarget[Any]) -> _RegisteredStep:
        if isinstance(target, StepRef):
            return self.step(target.step_type)
        if isinstance(target, type):
            candidates = self.steps_by_class.get(target, ())
            if len(candidates) > 1:
                raise FlowDefinitionError(
                    f"Flow {self.name} Step class {target.__qualname__} is ambiguous; "
                    "use a registered Step instance or StepRef"
                )
            if candidates:
                return candidates[0]
            raise FlowDefinitionError(
                f"Flow {self.name} Step class is not registered: {target.__qualname__}"
            )
        for registered in self.steps.values():
            if registered.step is target:
                return registered
        raise FlowDefinitionError(
            f"Flow {self.name} Step instance is not registered: "
            f"{type(target).__qualname__} {target.get_step_type()}"
        )

    def rpc(self, name: str) -> _RegisteredRPC:
        try:
            return self.rpcs[name]
        except KeyError as error:
            raise FlowDefinitionError(
                f"Flow {self.name} RPC is not registered: {name}"
            ) from error


@dataclass(frozen=True)
class Registry:
    """Validate and store Flow definitions shared by Client and Worker.

    Registry construction inspects Step and RPC signatures, resolves codecs, checks
    names and locks, and assembles Attribute indexes atomically. The result is safe
    for concurrent reads.

    .. versionchanged:: 1.28.0
       Multiple instances of one Step class may register with distinct Step types.
       A class target must resolve to exactly one registered instance.

    Attributes:
        flows: The registered Flow instances in input order.
        codec_registry: The codec registry used for every handler and persistence type.

    Examples:
        >>> orders = Orders()
        >>> registry = Registry([orders], CodecRegistry({Money: money_codec}))
    """

    flows: tuple[Flow[Any], ...]
    codec_registry: CodecRegistry
    _steps: tuple[_RegisteredStep, ...]
    _rpcs: tuple[_RegisteredRPC, ...]
    _registered_flows: MappingProxyType[str, _RegisteredFlow]
    _stream_flows: MappingProxyType[int, _RegisteredFlow]
    _attribute_indexes: MappingProxyType[str, pb.IndexType]

    def __init__(
        self,
        flows: Sequence[Flow[Any]],
        codec_registry: CodecRegistry | None = None,
        *,
        allow_async_handlers: bool = False,
    ) -> None:
        """Validate and assemble a set of Flow definitions.

        Args:
            flows: Flow instances with unique Flow types.
            codec_registry: Optional custom codecs; defaults to ``CodecRegistry()``.
            allow_async_handlers: Accept ``async def`` Step and RPC handlers. Async
                Steps annotate AsyncContext; async RPCs and timeout handlers keep
                Context. Sync Client/Worker construction leaves this ``False``.

        Raises:
            FlowDefinitionError: If any Flow, Step, RPC, persistence definition,
                annotation, codec, lock, or index is invalid.
        """
        immutable_flows = tuple(flows)
        resolved_codecs = codec_registry or CodecRegistry()
        try:
            attribute_indexes: dict[str, pb.IndexType] = {}
            registered_flows = self._assemble(
                immutable_flows,
                resolved_codecs,
                attribute_indexes,
                allow_async_handlers=allow_async_handlers,
            )
        except FlowDefinitionError:
            raise
        except (TypeError, ValueError) as error:
            raise FlowDefinitionError(str(error)) from error
        registered_steps = tuple(
            step
            for registered_flow in registered_flows.values()
            for step in registered_flow.steps.values()
        )
        registered_rpcs = tuple(
            registered_rpc
            for registered_flow in registered_flows.values()
            for registered_rpc in registered_flow.rpcs.values()
        )
        object.__setattr__(self, "flows", immutable_flows)
        object.__setattr__(self, "codec_registry", resolved_codecs)
        object.__setattr__(self, "_steps", registered_steps)
        object.__setattr__(self, "_rpcs", registered_rpcs)
        object.__setattr__(
            self,
            "_registered_flows",
            MappingProxyType(registered_flows),
        )
        stream_flows: dict[int, _RegisteredFlow] = {}
        for registered_flow in registered_flows.values():
            for definition in registered_flow.persistence.values():
                if not isinstance(definition, Stream):
                    continue
                stream = definition
                if id(stream) in stream_flows:
                    raise FlowDefinitionError(
                        f"Stream {stream.name} is registered by multiple Flows"
                    )
                stream_flows[id(stream)] = registered_flow
        object.__setattr__(self, "_stream_flows", MappingProxyType(stream_flows))
        object.__setattr__(
            self,
            "_attribute_indexes",
            MappingProxyType(attribute_indexes),
        )

    @staticmethod
    def _assemble(
        flows: tuple[Flow[Any], ...],
        codec_registry: CodecRegistry,
        attribute_indexes: dict[str, pb.IndexType],
        *,
        allow_async_handlers: bool,
    ) -> dict[str, _RegisteredFlow]:
        registered_flows: dict[str, _RegisteredFlow] = {}
        for flow in flows:
            flow_name: str | None = None
            try:
                if not isinstance(flow, Flow):
                    raise TypeError("Flow definition is invalid")
                flow_name = flow.get_flow_type()
                require_name(flow_name)
                if flow_name in registered_flows:
                    raise ValueError(f"duplicate Flow {flow_name}")
                registered_flows[flow_name] = Registry._assemble_flow(
                    flow_name,
                    flow,
                    codec_registry,
                    attribute_indexes,
                    allow_async_handlers=allow_async_handlers,
                )
            except FlowDefinitionError:
                raise
            except Exception as error:
                context = (
                    "Flow registration"
                    if flow_name is None
                    else f"Flow {flow_name} registration"
                )
                raise FlowDefinitionError(f"{context} failed: {error}") from error
        return registered_flows

    @staticmethod
    def _assemble_flow(
        flow_name: str,
        flow: Flow[Any],
        codec_registry: CodecRegistry,
        attribute_indexes: dict[str, pb.IndexType],
        *,
        allow_async_handlers: bool,
    ) -> _RegisteredFlow:
        definitions = flow.get_steps()
        if not isinstance(definitions, StepList):
            raise TypeError("Flow steps must be a StepList")
        registered_steps: dict[str, _RegisteredStep] = {}
        registered_steps_by_class: dict[
            type[Step[Any]], tuple[_RegisteredStep, ...]
        ] = {}
        start_step: _RegisteredStep | None = None
        for definition in definitions:
            if not isinstance(definition, _StepDef):
                raise TypeError("Flow StepList contains an invalid definition")
            if definition.is_start_step:
                if start_step is not None:
                    raise ValueError("Flow must not have multiple start Steps")
            step = definition.step
            step_name = step.get_step_type()
            require_name(step_name)
            if step_name in registered_steps:
                raise ValueError(f"duplicate Step {step_name}")
            step_class = type(step)
            input_type = Registry._step_handler_input_type(
                step,
                "execute",
                step.execute,
                StepDecision,
                allow_async_handlers=allow_async_handlers,
            )
            registered_step = _RegisteredStep(
                step_name,
                step,
                input_type,
                Registry._step_input_codec(
                    step,
                    codec_registry,
                    allow_async_handlers=allow_async_handlers,
                ),
                definition.is_start_step,
                type(step).wait_for is Step.wait_for,
            )
            registered_steps[step_name] = registered_step
            registered_steps_by_class[step_class] = (
                *registered_steps_by_class.get(step_class, ()),
                registered_step,
            )
            if definition.is_start_step:
                start_step = registered_step

        schema = flow.get_persistence_schema()
        if not isinstance(schema, PersistenceSchema):
            raise TypeError("Flow persistence schema must be a PersistenceSchema")
        persistence = Registry._assemble_persistence(schema, attribute_indexes)
        Registry._validate_hard_delete_attribute_codecs(schema, codec_registry)
        registered_rpcs: dict[str, _RegisteredRPC] = {}
        registered_actions: list[_RegisteredAction] = []
        for attribute_name in dir(flow):
            method = getattr(flow, attribute_name)
            function = getattr(method, "__func__", method)
            options = getattr(function, "__dex_rpc_options__", None)
            if not isinstance(options, _RPCOptions):
                continue
            rpc_name = options.name or attribute_name
            require_name(rpc_name)
            if rpc_name in registered_rpcs:
                raise ValueError(f"duplicate RPC {rpc_name}")
            Registry._validate_rpc_locks(rpc_name, options, schema)
            if options.action is not None:
                registered_actions.append(
                    _compile_action(
                        rpc_name, options.action, persistence, codec_registry
                    )
                )
            state_loads = Registry._validate_rpc_state_loads(rpc_name, options, schema)
            input_codec, output_codec = Registry._rpc_codecs(
                method,
                codec_registry,
                allow_async_handlers=allow_async_handlers,
            )
            registered_rpcs[rpc_name] = _RegisteredRPC(
                rpc_name,
                method,
                options,
                input_codec,
                output_codec,
                tuple(
                    Registry._physical_lock(lock) for lock in options.lock_attributes
                ),
                *state_loads,
            )
        registered_flow = _RegisteredFlow(
            flow_name,
            flow,
            Registry._validate_timeout_handler(
                flow, allow_async_handlers=allow_async_handlers
            ),
            MappingProxyType(registered_steps),
            MappingProxyType(registered_steps_by_class),
            start_step,
            MappingProxyType(registered_rpcs),
            MappingProxyType(persistence),
            tuple(registered_actions),
        )
        if registered_actions:
            existing = attribute_indexes.get(WORK_QUEUE_PERMISSIONS_INDEX_KEY)
            if existing is not None and existing != pb.INDEX_TYPE_KEYWORD_ARRAY:
                raise ValueError(
                    f"Attribute index {WORK_QUEUE_PERMISSIONS_INDEX_KEY} is reserved for "
                    "Action permissions"
                )
            attribute_indexes[WORK_QUEUE_PERMISSIONS_INDEX_KEY] = (
                pb.INDEX_TYPE_KEYWORD_ARRAY
            )
        declares_lock_requirement = _declares_lock_requirement(persistence.values())
        step_lock_keys: dict[str, _StepLockKeys] = {}
        step_options_snapshots: dict[str, _StepOptionsSnapshot] = {}
        for registered_step in registered_steps.values():
            # Read once, so validation and lock enforcement see the same options.
            step_options = registered_step.step.get_step_options()
            Registry._validate_step_targets(
                registered_flow,
                registered_step,
                step_options,
                set(),
            )
            # Without a declaration no write needs a lock, so registration maps no locks.
            if declares_lock_requirement:
                snapshot = Registry._step_options_snapshot(
                    registered_flow, registered_step.name, step_options
                )
                step_options_snapshots[registered_step.name] = snapshot
                step_lock_keys[registered_step.name] = _StepLockKeys(
                    frozenset(snapshot.wait_for_lock_keys),
                    frozenset(snapshot.execute_lock_keys),
                )
        return replace(
            registered_flow,
            step_lock_keys=MappingProxyType(step_lock_keys),
            step_options_snapshots=MappingProxyType(step_options_snapshots),
        )

    @staticmethod
    def _step_options_snapshot(
        flow: _RegisteredFlow, step_name: str, options: StepOptions | None
    ) -> _StepOptionsSnapshot:
        """Capture the options and ordered lock keys that every default send uses.

        Raises:
            FlowDefinitionError: A lock field is not a sequence of locks on
                definitions that ``flow`` registers.
        """
        if not isinstance(options, StepOptions):
            # Mapping a value that is not StepOptions reports the error at send time, as before.
            return _StepOptionsSnapshot(options)
        wait_for_lock_keys = Registry._ordered_lock_keys(
            flow,
            f"Flow {flow.name} Step {step_name} wait_for_lock_attributes",
            options.wait_for_lock_attributes,
        )
        execute_lock_keys = Registry._ordered_lock_keys(
            flow,
            f"Flow {flow.name} Step {step_name} execute_lock_attributes",
            options.execute_lock_attributes,
        )
        return _StepOptionsSnapshot(
            replace(options, wait_for_lock_attributes=(), execute_lock_attributes=()),
            wait_for_lock_keys,
            execute_lock_keys,
        )

    @staticmethod
    def _ordered_lock_keys(
        flow: _RegisteredFlow, field: str, locks: Sequence[AttributeLock]
    ) -> tuple[str, ...]:
        """Return the lock keys of the lock field ``field`` in order.

        Raises:
            FlowDefinitionError: ``locks`` is not a sequence of locks on
                definitions that ``flow`` registers.
        """
        try:
            entries = tuple(locks)
        except TypeError as error:
            raise FlowDefinitionError(f"{field} is not a sequence") from error
        return tuple(
            Registry._registered_lock_key(flow, f"{field}[{index}]", lock)
            for index, lock in enumerate(entries)
        )

    @staticmethod
    def _registered_lock_key(flow: _RegisteredFlow, location: str, lock: object) -> str:
        """Return the key of ``lock`` after checking it against ``flow``'s schema.

        Raises:
            FlowDefinitionError: ``lock`` is not an ``AttributeLock`` on a
                registered definition with a matching instance.
        """
        if not isinstance(lock, AttributeLock):
            raise FlowDefinitionError(
                f"{location} is {type(lock).__name__}, not an AttributeLock"
            )
        attribute: object = lock.attribute
        if not isinstance(attribute, (Attribute, AttributeMap)):
            raise FlowDefinitionError(
                f"{location} locks {type(attribute).__name__}, "
                "not an Attribute or AttributeMap"
            )
        is_map = isinstance(attribute, AttributeMap)
        kind = "AttributeMap" if is_map else "Attribute"
        registered = flow.persistence.get(attribute.name)
        if not isinstance(registered, AttributeMap if is_map else Attribute):
            raise FlowDefinitionError(
                f"{location} locks {kind} {attribute.name!r}, "
                f"which Flow {flow.name} does not register as an {kind}"
            )
        if not is_map:
            if lock.instance is not None:
                raise FlowDefinitionError(
                    f"{location} locks singleton Attribute {attribute.name!r} "
                    f"with instance {lock.instance!r}; a singleton lock has no instance"
                )
            return attribute.name
        if not isinstance(lock.instance, str):
            raise FlowDefinitionError(
                f"{location} locks AttributeMap {attribute.name!r} without an instance"
            )
        try:
            # UnicodeEncodeError, for an instance that is not valid UTF-8, is a ValueError.
            return Registry.physical_name(attribute.name, lock.instance)
        except ValueError as error:
            raise FlowDefinitionError(f"{location}: {error}") from error

    @staticmethod
    def _validate_step_targets(
        flow: _RegisteredFlow,
        source: _RegisteredStep,
        options: StepOptions | None,
        visited: set[int],
    ) -> None:
        if options is None or id(options) in visited:
            return
        visited.add(id(options))
        if options._execute_failure_target is None:
            return
        target = flow.step_target(options._execute_failure_target)
        if not Registry._is_input_type_compatible(source.input_type, target.input_type):
            raise FlowDefinitionError(
                f"Flow {flow.name} Step {source.name} execute failure target "
                f"{target.name} input {target.input_type!r} does not match "
                f"{source.input_type!r}"
            )
        # Nested failure options apply to the fallback Step, as in the Go SDK.
        Registry._validate_step_targets(
            flow, target, options._execute_failure_options, visited
        )

    @staticmethod
    def _is_input_type_compatible(source_type: object, target_type: object) -> bool:
        if any(
            input_type is Any or input_type is object or isinstance(input_type, TypeVar)
            for input_type in (source_type, target_type)
        ):
            return True
        return Registry._none_as_none_type(source_type) == Registry._none_as_none_type(
            target_type
        )

    @staticmethod
    def _none_as_none_type(input_type: object) -> object:
        return type(None) if input_type is None else input_type

    @staticmethod
    def _validate_timeout_handler(
        flow: Flow[Any],
        *,
        allow_async_handlers: bool,
    ) -> bool:
        if type(flow).handle_timeout is Flow.handle_timeout:
            return False
        handler = flow.handle_timeout
        if isasyncgenfunction(handler):
            raise TypeError("Flow handle_timeout must not be an async generator")
        if iscoroutinefunction(handler) and not allow_async_handlers:
            raise TypeError("Flow handle_timeout must be synchronous")
        parameters = tuple(signature(handler).parameters.values())
        hints = get_type_hints(handler)
        expected_context = AsyncContext if iscoroutinefunction(handler) else Context
        if (
            len(parameters) != 1
            or hints.get(parameters[0].name) is not expected_context
        ):
            raise TypeError(
                f"Flow handle_timeout must accept {expected_context.__name__}"
            )
        annotated_return = hints.get("return")
        if isgeneratorfunction(handler):
            arguments = get_args(annotated_return)
            if (
                get_origin(annotated_return) is not GeneratorABC
                or len(arguments) != 3
                or arguments[0] is not StepOutput
                or arguments[1] not in (None, type(None))
                or arguments[2] is not StepDecision
            ):
                raise TypeError(
                    "Flow handle_timeout generator must return "
                    "Generator[StepOutput, None, StepDecision]"
                )
        elif annotated_return is not StepDecision:
            raise TypeError("Flow handle_timeout must return StepDecision")
        return True

    @staticmethod
    def _assemble_persistence(
        schema: PersistenceSchema,
        attribute_indexes: dict[str, pb.IndexType],
    ) -> dict[str, _PersistenceDefinition]:
        persistence: dict[str, _PersistenceDefinition] = {}
        for definition in (*schema.attributes, *schema.channels, *schema.streams):
            if definition.name in persistence:
                raise ValueError(f"duplicate persistence definition {definition.name}")
            persistence[definition.name] = definition
            Registry._register_attribute_index(definition, attribute_indexes)
        Registry._validate_required_lock_attributes(persistence)
        return persistence

    @staticmethod
    def _validate_required_lock_attributes(
        persistence: dict[str, _PersistenceDefinition],
    ) -> None:
        for definition in persistence.values():
            if isinstance(definition, (Attribute, AttributeMap)):
                requirement: object = definition.writes_require_lock
                usage = "writes_require_lock"
            elif isinstance(definition, (Channel, ChannelMap)):
                requirement = definition.publishes_require_lock
                usage = "publishes_require_lock"
            else:
                continue
            if not isinstance(requirement, Attribute):
                continue
            if persistence.get(requirement.name) is not requirement:
                raise ValueError(
                    f"{definition.name} {usage} names Attribute {requirement.name}, "
                    "which is not registered in the Flow's PersistenceSchema"
                )

    @staticmethod
    def _register_attribute_index(
        definition: _PersistenceDefinition,
        attribute_indexes: dict[str, pb.IndexType],
    ) -> None:
        if not isinstance(definition, (Attribute, AttributeMap)):
            return
        index = definition.index
        if index is None:
            return
        if isinstance(definition, AttributeMap) and not index.index_key:
            raise ValueError(
                f"indexed AttributeMap {definition.name} requires an index key"
            )
        key = index.index_key or definition.name
        index_type = Registry._map_index_type(index.type)
        existing = attribute_indexes.get(key)
        if existing is not None and existing != index_type:
            raise ValueError(
                f"Attribute index {key} has conflicting types {existing} and {index_type}"
            )
        attribute_indexes[key] = index_type

    @staticmethod
    def _validate_hard_delete_attribute_codecs(
        schema: PersistenceSchema,
        codec_registry: CodecRegistry,
    ) -> None:
        for definition in schema.attributes:
            if not definition.hard_delete_on_null:
                continue
            wire_kind = codec_registry.resolve(definition.value_type).wire_kind
            if wire_kind in (WireKind.BOOL, WireKind.INT64, WireKind.DOUBLE):
                raise TypeError(
                    f"hard-delete Attribute {definition.name} supports only string "
                    f"and object values, not {wire_kind.name} codec values"
                )

    @staticmethod
    def _map_index_type(index_type: Any) -> pb.IndexType:
        from dex.attribute import IndexType

        return {
            IndexType.KEYWORD: pb.INDEX_TYPE_KEYWORD,
            IndexType.FULL_TEXT: pb.INDEX_TYPE_TEXT,
            IndexType.KEYWORD_ARRAY: pb.INDEX_TYPE_KEYWORD_ARRAY,
            IndexType.INT: pb.INDEX_TYPE_INT,
            IndexType.DOUBLE: pb.INDEX_TYPE_DOUBLE,
            IndexType.BOOL: pb.INDEX_TYPE_BOOL,
            IndexType.DATETIME: pb.INDEX_TYPE_DATETIME,
        }[index_type]

    @staticmethod
    def _validate_rpc_locks(
        rpc_name: str,
        options: _RPCOptions,
        schema: PersistenceSchema,
    ) -> None:
        lock_identities: set[tuple[int, str | None]] = set()
        for lock in options.lock_attributes:
            if not isinstance(lock, AttributeLock):
                raise TypeError(f"RPC {rpc_name} has an invalid attribute lock")
            if all(lock.attribute is not attribute for attribute in schema.attributes):
                raise ValueError(f"RPC {rpc_name} locks an unregistered attribute")
            if isinstance(lock.attribute, AttributeMap):
                if lock.instance is None:
                    raise ValueError(
                        f"RPC {rpc_name} attribute-map lock needs an instance"
                    )
                require_map_instance(lock.instance)
            elif lock.instance is not None:
                raise ValueError(
                    f"RPC {rpc_name} attribute lock cannot have an instance"
                )
            identity = (id(lock.attribute), lock.instance)
            if identity in lock_identities:
                raise ValueError(f"RPC {rpc_name} has a duplicate attribute lock")
            lock_identities.add(identity)

    @staticmethod
    def _validate_rpc_state_loads(
        rpc_name: str,
        options: _RPCOptions,
        schema: PersistenceSchema,
    ) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
        attribute_map_instances: list[str] = []
        for attribute_map in options.load_attribute_maps:
            if not isinstance(attribute_map, AttributeMap):
                raise TypeError(f"RPC {rpc_name} has an invalid AttributeMap load")
            Registry._require_registered_rpc_state(
                rpc_name, attribute_map, schema.attributes, "AttributeMap"
            )
            attribute_map_instances.append(f"{attribute_map.name}/")
        for attribute_map_load in options.load_attribute_map_instances:
            if not isinstance(attribute_map_load, AttributeMapLoad):
                raise TypeError(f"RPC {rpc_name} has an invalid AttributeMapLoad load")
            Registry._require_registered_rpc_state(
                rpc_name,
                attribute_map_load.attribute_map,
                schema.attributes,
                "AttributeMap",
            )
            attribute_map_instances.append(attribute_map_load.physical_name)

        channel_names: list[str] = []
        for channel in options.load_channels:
            if not isinstance(channel, Channel):
                raise TypeError(f"RPC {rpc_name} has an invalid Channel load")
            Registry._require_registered_rpc_state(
                rpc_name, channel, schema.channels, "Channel"
            )
            channel_names.append(channel.name)

        channel_map_instances: list[str] = []
        for channel_map in options.load_channel_maps:
            if not isinstance(channel_map, ChannelMap):
                raise TypeError(f"RPC {rpc_name} has an invalid ChannelMap load")
            Registry._require_registered_rpc_state(
                rpc_name, channel_map, schema.channels, "ChannelMap"
            )
            channel_map_instances.append(f"{channel_map.name}/")
        for channel_map_load in options.load_channel_map_instances:
            if not isinstance(channel_map_load, ChannelMapLoad):
                raise TypeError(f"RPC {rpc_name} has an invalid ChannelMapLoad load")
            Registry._require_registered_rpc_state(
                rpc_name,
                channel_map_load.channel_map,
                schema.channels,
                "ChannelMap",
            )
            channel_map_instances.append(channel_map_load.physical_name)

        for kind, instances in (
            ("AttributeMap", attribute_map_instances),
            ("Channel", channel_names),
            ("ChannelMap", channel_map_instances),
        ):
            if len(instances) != len(set(instances)):
                raise ValueError(f"RPC {rpc_name} has a duplicate {kind} load")
        return (
            tuple(sorted(attribute_map_instances)),
            tuple(sorted(channel_names)),
            tuple(sorted(channel_map_instances)),
        )

    @staticmethod
    def _require_registered_rpc_state(
        rpc_name: str,
        selection: object,
        registered: tuple[object, ...],
        kind: str,
    ) -> None:
        if all(selection is not candidate for candidate in registered):
            raise ValueError(f"RPC {rpc_name} loads an unregistered {kind}")

    @staticmethod
    def _step_input_codec(
        step: Step[Any],
        codec_registry: CodecRegistry,
        *,
        allow_async_handlers: bool,
    ) -> Codec[Any]:
        input_type = Registry._step_handler_input_type(
            step,
            "execute",
            step.execute,
            StepDecision,
            allow_async_handlers=allow_async_handlers,
        )
        if type(step).wait_for is not Step.wait_for:
            wait_input_type = Registry._step_handler_input_type(
                step,
                "wait_for",
                step.wait_for,
                Wait,
                allow_async_handlers=allow_async_handlers,
            )
            if wait_input_type != input_type:
                raise TypeError(
                    f"Step {step.get_step_type()} handlers must use the same input type"
                )
        return codec_registry.resolve(input_type)

    @staticmethod
    def _step_handler_input_type(
        step: Step[Any],
        handler_name: str,
        handler: Callable[..., Any],
        return_type: type[Any],
        *,
        allow_async_handlers: bool,
    ) -> Any:
        if isasyncgenfunction(handler):
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} must not be an async generator"
            )
        if iscoroutinefunction(handler) and not allow_async_handlers:
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} must be synchronous"
            )
        parameters = tuple(signature(handler).parameters.values())
        hints = get_type_hints(handler)
        if len(parameters) != 2:
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} must accept context and input"
            )
        context_parameter, input_parameter = parameters
        expected_context = AsyncContext if iscoroutinefunction(handler) else Context
        if hints.get(context_parameter.name) is not expected_context:
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} context must be "
                f"{expected_context.__name__}"
            )
        input_type = step.get_input_type()
        if input_type is None:
            input_type = hints.get(input_parameter.name)
        if input_type is None:
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} input must be annotated"
            )
        annotated_return = hints.get("return")
        if isgeneratorfunction(handler):
            arguments = get_args(annotated_return)
            if (
                get_origin(annotated_return) is not GeneratorABC
                or len(arguments) != 3
                or arguments[0] is not StepOutput
                or arguments[1] not in (None, type(None))
                or arguments[2] is not return_type
            ):
                raise TypeError(
                    f"Step {step.get_step_type()} {handler_name} generator must return "
                    f"Generator[StepOutput, None, {return_type.__name__}]"
                )
        elif annotated_return is not return_type:
            raise TypeError(
                f"Step {step.get_step_type()} {handler_name} must return "
                f"{return_type.__name__}"
            )
        return input_type

    @staticmethod
    def _rpc_codecs(
        method: Callable[..., Any],
        codec_registry: CodecRegistry,
        *,
        allow_async_handlers: bool,
    ) -> tuple[Codec[Any] | None, Codec[Any] | None]:
        if iscoroutinefunction(method) and not allow_async_handlers:
            raise TypeError("RPC must be synchronous")
        parameters = tuple(signature(method).parameters.values())
        hints = get_type_hints(method)
        if len(parameters) not in (1, 2) or "return" not in hints:
            raise TypeError("RPC must annotate Context, optional input, and return")
        if hints.get(parameters[0].name) is not Context:
            raise TypeError("RPC context must be Context")
        if len(parameters) == 2 and parameters[1].name not in hints:
            raise TypeError("RPC input must be annotated")
        input_codec = (
            codec_registry.resolve(hints[parameters[1].name])
            if len(parameters) == 2
            else None
        )
        return_type = hints["return"]
        output_codec = None
        if get_origin(return_type) is RPCResult:
            arguments = get_args(return_type)
            if len(arguments) != 1:
                raise TypeError("RPCResult must declare one output type")
            output_codec = codec_registry.resolve(arguments[0])
        elif return_type not in (None, type(None)):
            raise TypeError("RPC must return RPCResult[O] or None")
        return input_codec, output_codec

    @staticmethod
    def physical_name(name: str, instance: str) -> str:
        """Return the physical name for a map instance.

        Args:
            name: The AttributeMap or ChannelMap name.
            instance: The map instance. Slash is prohibited because it is a reserved character.

        Returns:
            The physical name.

        Raises:
            ValueError: If ``instance`` is empty or contains ``/``.
        """
        require_map_instance(instance)
        return f"{name}/{quote(instance, safe='')}"

    @staticmethod
    def _physical_lock(lock: AttributeLock) -> str:
        if lock.instance is None:
            return lock.attribute.name
        return Registry.physical_name(lock.attribute.name, lock.instance)

    def _flow_by_type(self, flow_type: str) -> _RegisteredFlow:
        try:
            return self._registered_flows[flow_type]
        except KeyError as error:
            raise FlowDefinitionError(f"Flow is not registered: {flow_type}") from error

    def _flow_for_instance(self, flow: Flow[Any]) -> _RegisteredFlow:
        registered = self._flow_by_type(flow.get_flow_type())
        if registered.flow is not flow:
            raise FlowDefinitionError(
                f"Flow instance is not registered: {flow.get_flow_type()}"
            )
        return registered

    def _flow_for_stream(self, stream: Stream[Any]) -> _RegisteredFlow:
        """Return the Flow owning an exact registered Stream definition.

        Args:
            stream: Stream object registered in one Flow schema.

        Returns:
            The owning registered Flow.

        Raises:
            FlowDefinitionError: If the exact Stream object is not registered.
        """
        try:
            return self._stream_flows[id(stream)]
        except KeyError as error:
            raise FlowDefinitionError(
                f"Stream is not registered: {stream.name}"
            ) from error

    def _require_registered_attribute(
        self,
        definition: Attribute[Any] | AttributeMap[Any],
    ) -> None:
        """Require some registered Flow to declare an equal Attribute definition.

        Args:
            definition: The Attribute or AttributeMap definition to find.

        Raises:
            FlowDefinitionError: If no Flow declares an equal definition.
        """
        flows_with_name: list[str] = []
        for flow in self._registered_flows.values():
            registered = flow.persistence.get(definition.name)
            if registered == definition:
                return
            if isinstance(registered, (Attribute, AttributeMap)):
                flows_with_name.append(flow.name)
        kind = "AttributeMap" if isinstance(definition, AttributeMap) else "Attribute"
        if flows_with_name:
            raise FlowDefinitionError(
                f"{kind} {definition.name} does not match the definition registered "
                f"by Flow {', '.join(flows_with_name)}; the kind, value type, index, "
                "sync_to_attribute_store, and hard_delete_on_null must be equal"
            )
        raise FlowDefinitionError(
            f"{kind} {definition.name} is not registered by any Flow in the Registry"
        )

    def _rpc_for_method(
        self,
        method: Callable[..., Any],
    ) -> tuple[_RegisteredFlow, _RegisteredRPC]:
        receiver = getattr(method, "__self__", None)
        function = getattr(method, "__func__", method)
        for flow in self._registered_flows.values():
            if receiver is not flow.flow:
                continue
            for registered_rpc in flow.rpcs.values():
                registered_function = getattr(
                    registered_rpc.method,
                    "__func__",
                    registered_rpc.method,
                )
                if registered_function is function:
                    return flow, registered_rpc
        raise FlowDefinitionError("RPC method is not registered")

    def _resolve_rpc_invoke_options(
        self,
        flow: _RegisteredFlow,
        options: RPCInvokeOptions,
    ) -> tuple[tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
        lock_attribute_map_instances: list[str] = []
        for lock in options.lock_attribute_map_instances:
            if not isinstance(lock, AttributeLock) or not isinstance(
                lock.attribute, AttributeMap
            ):
                raise FlowDefinitionError(
                    "RPCInvokeOptions lock must target an AttributeMap instance"
                )
            if lock.instance is None:
                raise FlowDefinitionError(
                    "RPCInvokeOptions AttributeMap lock needs an instance"
                )
            self._require_rpc_invoke_definition(flow, lock.attribute, "AttributeMap")
            lock_attribute_map_instances.append(
                lock.attribute.load(lock.instance).physical_name
            )

        load_attribute_map_instances: list[str] = []
        for attribute_map_load in options.load_attribute_map_instances:
            if not isinstance(attribute_map_load, AttributeMapLoad):
                raise FlowDefinitionError(
                    "RPCInvokeOptions has an invalid AttributeMap load"
                )
            self._require_rpc_invoke_definition(
                flow, attribute_map_load.attribute_map, "AttributeMap"
            )
            load_attribute_map_instances.append(attribute_map_load.physical_name)

        load_channel_map_instances: list[str] = []
        for channel_map_load in options.load_channel_map_instances:
            if not isinstance(channel_map_load, ChannelMapLoad):
                raise FlowDefinitionError(
                    "RPCInvokeOptions has an invalid ChannelMap load"
                )
            self._require_rpc_invoke_definition(
                flow, channel_map_load.channel_map, "ChannelMap"
            )
            load_channel_map_instances.append(channel_map_load.physical_name)

        return (
            tuple(sorted(set(lock_attribute_map_instances))),
            tuple(sorted(set(load_attribute_map_instances))),
            tuple(sorted(set(load_channel_map_instances))),
        )

    @staticmethod
    def _require_rpc_invoke_definition(
        flow: _RegisteredFlow,
        definition: object,
        kind: str,
    ) -> None:
        registered = flow.persistence.get(getattr(definition, "name", ""))
        if registered is not definition:
            raise FlowDefinitionError(
                f"Flow {flow.name} does not register {kind} definition"
            )
