# Legacy Materials in this file remain under their original licenses.
# See LEGACY_NOTICES.md.

# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications after the Legacy Cutoff are licensed under the
# Sustainable Use License 1.0.
# Legacy Materials remain under their original licenses.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, replace
from datetime import timedelta
from enum import Enum
from typing import Any, Generator, Generic, Iterator, TypeVar

from dex._utils import require_name
from dex.attribute import AttributeLock, AttributeMap, AttributeMapLoad
from dex.channel import Channel, ChannelMap, ChannelMapLoad
from dex.context import Context
from dex.dexpb import dex_pb2 as pb
from dex.wait import Wait

InputT = TypeVar("InputT")
StartT = TypeVar("StartT")
_NO_HEARTBEAT_VALUE = object()


class StepOutput:
    """Represent one progress frame yielded by a synchronous Step handler.

    Create outputs with :func:`heartbeat` or :meth:`dex.stream.Stream.write`.
    A synchronous generator yields these frames and returns its final Wait or
    StepDecision through the generator return value.
    """

    def __new__(cls, *args: object, **kwargs: object) -> StepOutput:
        """Reject direct construction of the abstract output marker."""
        if cls is StepOutput:
            raise TypeError("StepOutput must be created by heartbeat or Stream.write")
        return super().__new__(cls)


@dataclass(frozen=True)
class _HeartbeatStepOutput(StepOutput):
    has_value: bool
    value: object
    encoded_value: pb.Value | None = None


@dataclass(frozen=True)
class _StreamStepOutput(StepOutput):
    stream_write: pb.StepStreamWrite


def heartbeat(value: object = _NO_HEARTBEAT_VALUE) -> StepOutput:
    """Create a heartbeat frame for a synchronous Step generator.

    Yield ``heartbeat()`` to clear persisted heartbeat details. Passing a value,
    including ``None``, persists that codec-supported value for the next regular
    Step attempt. Heartbeat frames report progress in both durability modes.

    Args:
        value: Optional checkpoint value. Omitting it clears prior details.

    Returns:
        A StepOutput that must be yielded by the current synchronous handler.

    Examples:
        >>> def execute(context: Context, input: int) -> Generator[StepOutput, None, StepDecision]:
        ...     yield heartbeat({"completed": input})
        ...     return graceful_complete()
    """
    return _HeartbeatStepOutput(value is not _NO_HEARTBEAT_VALUE, value)


class StepDurability(Enum):
    """Control when a Step handler result is durably acknowledged.

    ASYNC gives lower latency and faster single Flows. Sustained throughput is
    about the same as SYNC.

    SYNC persists the attempt start before handing work to a Worker and persists
    its result before advancing the Flow. ASYNC can advance before its result is
    persisted; a Server node failure can repeat that method and later work.
    If an ASYNC start was not persisted, Dex may repeat the same attempt number
    without consuming a retry. The attempts can overlap and repeat Stream writes.
    Other interrupted handed-out attempts consume a retry in either mode.
    External side effects must tolerate repetition in both modes.
    Prefer SYNC when repeating an expensive or non-idempotent call is unsafe.
    Durability changes affect methods scheduled afterward, not method calls
    already in progress, including their retries.

    .. versionchanged:: 1.35.0
       Attempt starts follow SYNC or ASYNC durability as well as method results.

    Attributes:
        DEFAULT: Use FlowConfig, then the server's synchronous default.
        SYNC: Persist the result before acknowledging the Worker call.
        ASYNC: Allow acknowledgement before persistence completes.
    """

    DEFAULT = "default"
    SYNC = "sync"
    ASYNC = "async"


class WaitForFailurePolicy(Enum):
    """Control what Dex does when a Step's ``wait_for`` method fails.

    Attributes:
        FAIL_FLOW: Fail the Flow without invoking ``execute``.
        PROCEED: Invoke ``execute`` and expose the failure through Context.
    """

    FAIL_FLOW = "fail_flow"
    PROCEED = "proceed"


@dataclass(frozen=True)
class RetryPolicy:
    """Configure exponential retries for a Step method or Flow timeout handler.

    A ``None`` duration or zero numeric value uses the server default. The default
    total duration is four hours.
    The current Server supports Step and timeout-handler retries, but rejects a
    Flow-level policy on StartFlowOptions or SubFlowOptions. Use this policy on
    StepOptions or FlowTimeoutHandlerOptions to retry work.
    Attempts include the initial call. Retries stop at the first configured limit.
    Step total duration starts when the Step is first handed to a Worker.
    After an attempt fails, Dex uses the elapsed duration to decide whether to
    schedule another retry. It never ends a running attempt.
    Only the method timeout bounds the attempt's overall running duration;
    heartbeat timeout separately detects a silent handler.
    Waiting for locks or a Worker before the first hand-out uses no retry budget.
    Returning attempt 1 without running resets the retry clock. Later queue waits
    count toward elapsed duration, but Dex does not expire queued work against
    this budget. A scheduled retry can therefore start or finish after it expires.
    The next backoff must fit in the remaining budget when the failure is handled.
    Use ``maximum_attempts=1`` to disable retries. Zero does not disable retries.
    Raising ``retry_after(seconds, cause)`` overrides the next backoff interval;
    maximum attempts and total duration still apply.
    Durations must be non-negative whole seconds fitting a signed 32-bit integer.

    .. versionchanged:: 1.35.0
       Step total duration starts at hand-out and gates retry scheduling only.
       It no longer shortens the running attempt's deadline.

    Attributes:
        initial_interval: Delay before the first retry. None or zero uses one second.
        backoff_coefficient: Interval multiplier; zero uses 2.0.
        maximum_interval: Upper bound for calculated retry delays. None or zero
            uses 100 seconds. The default delays are 1, 2, 4, 8 seconds and so on,
            capped at 100 seconds.
        maximum_attempts: Total attempt limit, including the initial attempt.
            Zero leaves the attempt count unlimited within total_duration.
        total_duration: Retry scheduling budget counted from the first hand-out
            to a Worker. Checked only after an attempt fails; it does not end a
            running attempt. ``None`` or zero uses four hours.

    Examples:
        >>> from datetime import timedelta
        >>> from dex import RetryPolicy, StepOptions
        >>> retry = RetryPolicy(
        ...     initial_interval=timedelta(seconds=2),
        ...     backoff_coefficient=2.0,
        ...     maximum_interval=timedelta(seconds=30),
        ...     maximum_attempts=5,
        ...     total_duration=timedelta(minutes=10),
        ... )
        >>> options = StepOptions(execute_retry=retry)
    """

    initial_interval: timedelta | None = None
    backoff_coefficient: float = 0.0
    maximum_interval: timedelta | None = None
    maximum_attempts: int = 0
    total_duration: timedelta | None = None


@dataclass(frozen=True)
class StepOptions:
    """Configure timeouts, retries, durability, locks, and failure routing for a Step.

    Fields set to ``None`` or ``DEFAULT`` use Flow or server policy. Attribute
    locks are acquired separately for ``wait_for`` and ``execute`` and must reference
    definitions in the containing Flow's ``PersistenceSchema``. Asynchronous
    durability gives lower latency and faster single Flows. Sustained throughput
    is about the same as synchronous durability.

    Method timeouts bound each Python handler attempt, not the durable Wait
    returned by ``wait_for``. Durations must be non-negative whole seconds within
    a signed 32-bit integer. Zero method timeout uses the two-hour default.
    Method and heartbeat clocks start at hand-out; waiting for locks or a Worker
    does not consume them. See ``Context.deadline`` to budget external calls.
    Both durability modes use these same timeouts and retry policies.

    Each logical method call reuses its first attempt's state snapshot on retries.
    Attribute locks remain held through backoff and queued retries until that
    method call ends. WaitFor and Execute use independent snapshots; Execute
    loads after the winning Wait consumes its selected messages.
    A writing RPC that needs a held lock waits up to its ``lock_wait``, then
    receives ``RpcLockConflictError``.
    Unlocked snapshot values can become stale; retrying does not reload them.
    Use a Channel wait in a later Step to observe a concurrent writer instead.
    A first attempt awaiting a Worker has no acquired locks. A returned attempt
    can retain its snapshot and locks while awaiting a supporting Worker.

    Heartbeats and Stream frames report liveness. Only heartbeat values supply
    retry checkpoints. Stream progress preserves the last explicit checkpoint.
    A silent external call must finish within heartbeat_timeout or emit progress
    while it runs. A timeout may start a retry while the previous
    Python handler still runs; observe cancellation and make effects idempotent.

    .. versionchanged:: 1.35.0
       Attempts start at Worker hand-out. Unsupported Steps wait durably for a
       supporting Worker without consuming retries.

    Attributes:
        wait_for_method_timeout: Maximum duration of one ``wait_for``
            attempt; ``None`` uses two hours.
        execute_method_timeout: Maximum duration of one ``execute``
            attempt; ``None`` uses two hours.
        heartbeat_timeout: Handler progress deadline; ``None`` or zero uses
            one minute. The server-configured explicit minimum defaults to ten seconds.
            The Server rejects a shorter explicit value. ``start_flow`` raises
            DexServiceError with INVALID_ARGUMENT for the starting Step. A Step
            movement returned by a handler fails that attempt as an invalid
            response, and the attempt is retried under its retry policy.
        wait_for_retry: Optional retry policy for ``wait_for``.
        execute_retry: Optional retry policy for ``execute``.
        wait_for_failure: Behavior after all ``wait_for`` attempts fail.
        wait_for_durability: Durability used for the ``wait_for`` result.
        execute_durability: Durability used for the ``execute`` result.
        wait_for_lock_attributes: Attribute locks held during ``wait_for``.
        execute_lock_attributes: Attribute locks held during ``execute``.
        wait_for_load_attribute_maps: AttributeMaps fully loaded for ``wait_for``.
        wait_for_load_attribute_map_instances: Exact AttributeMap instances loaded for
            ``wait_for``.
        wait_for_load_channels: Channels whose pending messages load for ``wait_for``.
        wait_for_load_channel_maps: ChannelMaps fully loaded for ``wait_for``.
        wait_for_load_channel_map_instances: Exact ChannelMap instances loaded for
            ``wait_for``.
        execute_load_attribute_maps: AttributeMaps fully loaded for ``execute``.
        execute_load_attribute_map_instances: Exact AttributeMap instances loaded for
            ``execute``.
        execute_load_channels: Channels whose pending messages load for ``execute``.
        execute_load_channel_maps: ChannelMaps fully loaded for ``execute``.
        execute_load_channel_map_instances: Exact ChannelMap instances loaded for
            ``execute``.

    Raises:
        ValueError: When options are mapped with negative, fractional, or oversized
            durations.

    Examples:
        >>> from datetime import timedelta
        >>> from dex import RetryPolicy, StepDurability, StepOptions
        >>> options = StepOptions(
        ...     execute_method_timeout=timedelta(minutes=3),
        ...     heartbeat_timeout=timedelta(minutes=3),
        ...     execute_retry=RetryPolicy(maximum_attempts=3),
        ...     execute_durability=StepDurability.SYNC,
        ... )
    """

    wait_for_method_timeout: timedelta | None = None
    execute_method_timeout: timedelta | None = None
    heartbeat_timeout: timedelta | None = None
    wait_for_retry: RetryPolicy | None = None
    execute_retry: RetryPolicy | None = None
    wait_for_failure: WaitForFailurePolicy = WaitForFailurePolicy.FAIL_FLOW
    wait_for_durability: StepDurability = StepDurability.DEFAULT
    execute_durability: StepDurability = StepDurability.DEFAULT
    wait_for_lock_attributes: tuple[AttributeLock, ...] = ()
    execute_lock_attributes: tuple[AttributeLock, ...] = ()
    wait_for_load_attribute_maps: tuple[AttributeMap[Any], ...] = ()
    wait_for_load_attribute_map_instances: tuple[AttributeMapLoad, ...] = ()
    wait_for_load_channels: tuple[Channel[Any], ...] = ()
    wait_for_load_channel_maps: tuple[ChannelMap[Any], ...] = ()
    wait_for_load_channel_map_instances: tuple[ChannelMapLoad, ...] = ()
    execute_load_attribute_maps: tuple[AttributeMap[Any], ...] = ()
    execute_load_attribute_map_instances: tuple[AttributeMapLoad, ...] = ()
    execute_load_channels: tuple[Channel[Any], ...] = ()
    execute_load_channel_maps: tuple[ChannelMap[Any], ...] = ()
    execute_load_channel_map_instances: tuple[ChannelMapLoad, ...] = ()
    _execute_failure_target: StepTarget[Any] | None = None
    _execute_failure_options: StepOptions | None = None

    def on_execute_failure_proceed_to(
        self,
        step: StepTarget[Any],
        options: StepOptions | None = None,
    ) -> StepOptions:
        """Return a copy that routes exhausted ``execute`` retries to another Step.

        The fallback Step receives the failing Step's input, so Registry rejects a
        fallback whose input type differs. The check is skipped for ``Any``,
        ``object``, and unresolved TypeVar input types.

        .. versionchanged:: 1.28.0
           Targets accept registered instances and StepRef as well as unambiguous classes.

        Args:
            step: Fallback class, registered instance, or StepRef; validated at registration.
            options: Optional options applied to the fallback movement.

        Returns:
            A new StepOptions object with failure routing configured.
        """
        return replace(
            self,
            _execute_failure_target=step,
            _execute_failure_options=options,
        )


@dataclass(frozen=True)
class StepRef:
    """Address a registered Step by its stable Step type without an implementation.

    Use this reference with go_to, StepMovement, failure routing, or cancellation.
    It cannot execute or appear in a StepList. The constructor never checks that the
    Step type exists. Registry validates execute-failure routes declared by
    get_step_options. Client validates timeout-handler failure routes when it maps
    start options. A StepRef returned from a handler, in a movement or cancellation
    selection, is validated only when the Worker applies that returned result.
    Unknown types raise FlowDefinitionError. Input is checked by the destination's
    codec rather than inferred from the reference.

    .. versionadded:: 1.28.0

    Attributes:
        step_type: Non-empty Step type returned by the destination's get_step_type.

    Examples:
        >>> movement = StepMovement.of(StepRef("Charge"), 42)
    """

    step_type: str

    def __post_init__(self) -> None:
        """Validate the Step type after construction.

        Raises:
            ValueError: If step_type is empty or whitespace-only.
        """
        require_name(self.step_type)


class Step(Generic[InputT], ABC):
    """Define one typed unit of durable Flow application logic.

    Subclasses implement ``execute`` and may implement ``wait_for``. Handler methods
    must remain deterministic with respect to their inputs and Context state; external
    side effects belong behind idempotent application integrations.

    Examples:
        >>> class Charge(Step[ChargeInput]):
        ...     def execute(self, context: Context, input: ChargeInput) -> StepDecision:
        ...         status.set(context, "charged")
        ...         return graceful_complete(input.order_id)
    """

    @abstractmethod
    def execute(
        self,
        context: Context,
        input: InputT,
    ) -> StepDecision | Generator[StepOutput, None, StepDecision]:
        """Execute application logic and produce the next durable decision.

        An ordinary handler returns StepDecision directly. A progress handler yields
        heartbeat and Stream StepOutput values, then returns StepDecision as its
        generator return value.

        Args:
            context: Execution metadata and decision-local persistence operations.
            input: The decoded value passed by the incoming Step movement.

        Returns:
            A StepDecision, or a generator that yields StepOutput and returns the
            StepDecision describing movements or Flow completion.

        Raises:
            Exception: Application exceptions are retried according to StepOptions
                and may ultimately fail or reroute the Flow.
        """
        raise NotImplementedError

    def wait_for(
        self,
        context: Context,
        input: InputT,
    ) -> Wait | Generator[StepOutput, None, Wait]:
        """Describe durable conditions that must be ready before ``execute``.

        Override this method only when the Step waits. Dex skips the base
        implementation and invokes ``execute`` immediately. A progress handler
        yields heartbeat and Stream StepOutput values, then returns Wait as its
        generator return value.

        Args:
            context: Execution metadata and decision-local persistence operations.
            input: The same decoded input later passed to ``execute``.

        Returns:
            A durable Wait condition tree, or a generator that yields StepOutput
            and returns that Wait.
        """
        del context, input
        raise RuntimeError("framework must skip the default wait_for")

    def get_step_type(self) -> str:
        """Return the name used to register and address this Step.

        Override it to decouple the protocol Step type from the Python class name.
        Multiple instances of one class must return distinct Step types. Address
        them by their registered instance or StepRef; class targets are ambiguous.

        A Step whose Step type contains ``-`` cannot start SubFlows. A SubFlow
        Flow ID joins the parent Flow ID, the Step execution ID, and the SubFlow
        index with ``-``. The Step execution ID starts with the Step type, so a
        dash would let two parents produce the same child Flow ID. The default
        class name never contains ``-``. Such a Step may still wait on Timers
        and Channels.

        .. versionchanged:: 1.28.0
           Several instances of a Step class can register with distinct Step types.

        .. versionchanged:: 1.45.0
           A Step whose Step type contains ``-`` can no longer start SubFlows.
           When its returned Wait contains a SubFlow Condition, the server
           rejects the result and fails the attempt without retry. Rename the
           Step type to start SubFlows from it.

        Returns:
            A non-empty name unique within the containing Flow.
        """
        return type(self).__name__

    def get_input_type(self) -> object | None:
        """Return the input type that overrides this Step's handler annotations.

        .. versionadded:: 1.28.0

        Override it in a generic Step whose input annotation is a TypeVar, so each
        registered instance can declare its concrete input type. Registry calls it
        during registration and resolves the returned type through its
        CodecRegistry for both ``execute`` and ``wait_for``. Return ``type(None)``
        for a Step that receives no input value. Context and return annotations
        remain required.

        Returns:
            The input type for this instance, or ``None`` to infer it from the
            handler input annotations. The default returns ``None``.

        Raises:
            FlowDefinitionError: Raised by Registry, not by this method, when the
                CodecRegistry has no codec for the returned type.

        Examples:
            >>> class Relay(Step[InputT], Generic[InputT]):
            ...     def __init__(self, step_type: str, input_type: type[InputT]) -> None:
            ...         self._step_type = step_type
            ...         self._input_type = input_type
            ...
            ...     def get_step_type(self) -> str:
            ...         return self._step_type
            ...
            ...     def get_input_type(self) -> object | None:
            ...         return self._input_type
            ...
            ...     def execute(self, context: Context, input: InputT) -> StepDecision:
            ...         return graceful_complete(input)
            >>> numbers = Relay("RelayNumber", int)
            >>> texts = Relay("RelayText", str)
        """
        return None

    def get_step_options(self) -> StepOptions | None:
        """Return this Step's static execution options.

        Returns:
            Step-specific options, or ``None`` to use Flow and server defaults.
        """
        return None


#: Destination class, registered instance, or StepRef; classes must identify exactly one registered instance.
StepTarget = type[Step[InputT]] | Step[InputT] | StepRef
"""Select a Step by class, registered instance, or stable Step type reference.

Class targets require exactly one registered instance of that class. Multiple
instances make the class ambiguous; select the instance or use StepRef instead.

.. versionadded:: 1.28.0
"""


@dataclass(frozen=True)
class _StepDef:
    step: Step[Any]
    is_start_step: bool


@dataclass(frozen=True)
class StepList(Generic[StartT]):
    """Build the ordered Step definitions for a Flow.

    A Flow may have zero or one starting Step. Other Steps are reachable only through
    decisions, RPC results, or failure routing.

    .. versionchanged:: 1.28.0
       Multiple instances of one Step class may register with distinct Step types.

    """

    _definitions: tuple[_StepDef, ...]

    @classmethod
    def empty(cls) -> StepList[StartT]:
        """Create a StepList with no starting or other Steps.

        Returns:
            An empty StepList.
        """
        return cls(())

    @staticmethod
    def start_step(step: Step[StartT]) -> StepList[StartT]:
        """Create a StepList whose first definition is the Flow starting Step.

        Args:
            step: The Step receiving ``start_flow`` input.

        Returns:
            A StepList with exactly one starting Step.
        """
        return StepList((_StepDef(step, True),))

    @classmethod
    def without_start_step(cls, *steps: Step[Any]) -> StepList[StartT]:
        """Create a StepList with only non-starting Steps.

        Args:
            *steps: Registered Steps reachable through other entry paths.

        Returns:
            A StepList that requires ``None`` start input.
        """
        return cls(tuple(_StepDef(step, False) for step in steps))

    def other_steps(self, *steps: Step[Any]) -> StepList[StartT]:
        """Return a copy with additional non-starting Steps appended.

        Args:
            *steps: Steps to append in registration order.

        Returns:
            A new StepList.
        """
        return StepList(
            self._definitions + tuple(_StepDef(step, False) for step in steps)
        )

    def __iter__(self) -> Iterator[_StepDef]:
        """Iterate internal definitions in stable registration order.

        Returns:
            An iterator over the registered Step definitions.
        """
        return iter(self._definitions)


@dataclass(frozen=True)
class StepMovement(Generic[InputT]):
    """Schedule one registered Step with typed input and optional options.

    Code that reads ``step`` must narrow it before using class members, because it
    may hold a class, a registered instance, or a StepRef.

    Attributes:
        step: Destination class, registered instance, or StepRef in this Flow.
        input: The value decoded by the destination Step's input codec.
        options: Optional per-movement StepOptions override.
    """

    step: StepTarget[InputT]
    input: InputT
    options: StepOptions | None = None

    @staticmethod
    def of(
        step: StepTarget[InputT],
        input: InputT,
        *,
        options: StepOptions | None = None,
    ) -> StepMovement[InputT]:
        """Create a typed movement to a Step.

        The Worker validates the target when it applies the handler result that
        returns this movement. An unknown StepRef, ambiguous class, or unregistered
        instance raises FlowDefinitionError at that point.

        .. versionchanged:: 1.28.0
           Targets accept registered instances and StepRef as well as unambiguous classes.

        Args:
            step: Destination class, registered instance, or StepRef. A class must be unambiguous.
            input: A value compatible with the Step's input annotation.
            options: Optional per-movement options.

        Returns:
            A StepMovement.
        """
        return StepMovement(step, input, options)


class DecisionKind(Enum):
    NEXT = "next"
    GRACEFUL_COMPLETE = "graceful_complete"
    FORCE_COMPLETE = "force_complete"
    FORCE_COMPLETE_IF_CHANNELS_EMPTY = "force_complete_if_channels_empty"
    FORCE_FAIL = "force_fail"
    DEAD_END = "dead_end"


_NO_OUTPUT = object()


@dataclass(frozen=True)
class StepDecision:
    """Describe the durable state transition returned by ``Step.execute``.

    Prefer the module-level factory functions instead of constructing this class
    directly; they populate the fields required for each decision kind.

    Attributes:
        kind: The transition behavior interpreted by Dex.
        movements: Destination Steps for a next decision.
        output: Flow completion value, or an internal marker when omitted.
        reason: Human-readable force-failure reason.
        empty_channels: Channels that must be empty for conditional completion.
        fallback: Movement used when conditional completion cannot proceed.
        canceling_steps: Flow-wide Step type cancellation selectors. Each entry is a
            class, registered instance, or StepRef; narrow it before use.
        canceling_sibling_steps: Same-source Step type cancellation selectors with
            the same entry types as ``canceling_steps``.
    """

    kind: DecisionKind
    movements: tuple[StepMovement[Any], ...] = ()
    output: object = _NO_OUTPUT
    reason: str = ""
    empty_channels: tuple[Channel[Any] | ChannelMap[Any], ...] = ()
    fallback: StepMovement[Any] | None = None
    canceling_steps: tuple[StepTarget[Any], ...] = ()
    canceling_sibling_steps: tuple[StepTarget[Any], ...] = ()

    def _has_output(self) -> bool:
        return self.output is not _NO_OUTPUT

    def with_canceling_steps(self, *steps: StepTarget[Any]) -> StepDecision:
        """Return a decision canceling all current executions of selected Step types.

        Dex resolves one snapshot after this Execute succeeds. Finished, already-canceled,
        and absent executions are no-ops. Steps scheduled by this decision are excluded.
        Repeated calls take the union, and Flow-wide selection supersedes sibling selection.
        The Worker validates each target when it applies the returned decision. An
        invalid target raises FlowDefinitionError at that point.

        .. versionchanged:: 1.28.0
           Targets accept registered instances and StepRef as well as unambiguous classes.

        Args:
            *steps: Registered instances, StepRef values, or unambiguous Step classes.

        Returns:
            A new decision containing the combined Flow-wide selectors.
        """
        global_steps = _union_steps(self.canceling_steps, steps)
        sibling_steps = tuple(
            step
            for step in self.canceling_sibling_steps
            if all(step is not global_step for global_step in global_steps)
        )
        return replace(
            self,
            canceling_steps=global_steps,
            canceling_sibling_steps=sibling_steps,
        )

    def with_canceling_sibling_steps(self, *steps: StepTarget[Any]) -> StepDecision:
        """Return a decision canceling selected same-source Step executions.

        A sibling has the same ``Context.from_step_execution_id`` as the execution
        returning this decision. Snapshot, no-op, and validation behavior match
        ``with_canceling_steps``. Flow-wide selection wins for the same Step type.

        .. versionchanged:: 1.28.0
           Targets accept registered instances and StepRef as well as unambiguous classes.

        Args:
            *steps: Registered instances, StepRef values, or unambiguous Step classes.

        Returns:
            A new decision containing the combined sibling selectors.
        """
        siblings = _union_steps(self.canceling_sibling_steps, steps)
        siblings = tuple(
            step
            for step in siblings
            if all(step is not global_step for global_step in self.canceling_steps)
        )
        return replace(self, canceling_sibling_steps=siblings)


def _union_steps(
    existing: tuple[StepTarget[Any], ...],
    added: tuple[StepTarget[Any], ...],
) -> tuple[StepTarget[Any], ...]:
    combined = list(existing)
    for step in added:
        if all(step is not current for current in combined):
            combined.append(step)
    return tuple(combined)


def go_to(step: StepTarget[InputT], input: InputT) -> StepDecision:
    """Create a decision that schedules one next Step.

    The Worker validates the target when it applies the returned decision. An
    unknown StepRef, ambiguous class, or unregistered instance raises
    FlowDefinitionError at that point, not when this function is called.

    .. versionchanged:: 1.28.0
       Targets accept registered instances and StepRef as well as unambiguous classes.

    Args:
        step: Destination class, registered instance, or StepRef. A class must be unambiguous.
        input: A value compatible with the destination input annotation.

    Returns:
        A next decision containing one StepMovement.
    """
    return go_to_many(StepMovement.of(step, input))


def go_to_many(*movements: StepMovement[Any]) -> StepDecision:
    """Create a decision that schedules several next Steps.

    The Worker validates each movement target when it applies the returned decision,
    as described for ``go_to``.

    Args:
        *movements: Typed destination movements applied in argument order.

    Returns:
        A next decision with all movements.
    """
    return StepDecision(DecisionKind.NEXT, movements=movements)


def graceful_complete(output: object = _NO_OUTPUT) -> StepDecision:
    """Request successful completion after already-scheduled Steps finish.

    Args:
        output: Optional codec-supported Flow result. Omit it for no output.

    Returns:
        A graceful-completion decision.
    """
    return StepDecision(DecisionKind.GRACEFUL_COMPLETE, output=output)


def force_complete(output: object = _NO_OUTPUT) -> StepDecision:
    """Request immediate successful completion of the Flow.

    Args:
        output: Optional codec-supported Flow result. Omit it for no output.

    Returns:
        A force-completion decision that does not await other active Steps.
    """
    return StepDecision(DecisionKind.FORCE_COMPLETE, output=output)


def force_complete_if_channels_empty(
    output: object,
    fallback: StepMovement[Any],
    *channels: Channel[Any] | ChannelMap[Any],
) -> StepDecision:
    """Complete only when selected Channels are empty, otherwise schedule fallback.

    Args:
        output: The codec-supported completion result.
        fallback: Movement scheduled when any selected Channel is non-empty.
        *channels: Registered Channel or ChannelMap definitions to inspect.

    Returns:
        A conditional force-completion decision.
    """
    return StepDecision(
        DecisionKind.FORCE_COMPLETE_IF_CHANNELS_EMPTY,
        output=output,
        empty_channels=channels,
        fallback=fallback,
    )


def force_fail(reason: str) -> StepDecision:
    """Request immediate Flow failure with an application reason.

    Args:
        reason: Non-empty human-readable failure detail.

    Returns:
        A force-failure decision.
    """
    return StepDecision(DecisionKind.FORCE_FAIL, reason=reason)


def dead_end() -> StepDecision:
    """End this execution path without scheduling work or closing the Flow.

    Returns:
        A dead-end decision; other active paths may continue.
    """
    return StepDecision(DecisionKind.DEAD_END)
