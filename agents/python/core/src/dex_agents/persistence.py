# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Persistence definitions shared by every agent session Flow type.

Every ``AgentSessionFlow`` registers these exact definition objects, so a
Client can read any agent session with ``AsyncClient.get_attributes``. The
``AgentEvents`` Stream is not here: each Flow type owns its own Stream object,
available as ``AgentSessionFlow.agent_events``.

Example:
    >>> values = await client.get_attributes("session-42", AGENT_STATE, AGENT_USAGE)
    >>> state = values.get(AGENT_STATE)
"""

from __future__ import annotations

from typing import Any

from dex import Attribute, AttributeIndex, AttributeMap, Channel, ChannelMap, IndexType

from dex_agents.values import (
    AgentApprovalPolicy,
    AgentInterrupt,
    AgentInterruptResolution,
    AgentMessage,
    AgentMessageChunk,
    AgentMessageIndex,
    AgentPlan,
    AgentState,
    AgentToolCall,
    AgentUsage,
    AgentUserMessage,
    ContextSummary,
    PlanExecutionRequest,
    SessionTerminalLease,
    ToolCallCancellation,
    ToolCallCompleted,
    TurnCancellationRequest,
    TurnControlRequest,
    TurnReplySequence,
    TurnSessionSettings,
)

#: Current session position. Unset until ``StartAgentSession`` commits.
AGENT_STATE: Attribute[AgentState] = Attribute("AgentState", AgentState)

#: The newest conversation messages, the window, keyed by ``message_sequence_key(sequence)``.
#: ``AGENT_MESSAGE_INDEX`` says where the window starts; older messages are in chunks.
AGENT_MESSAGES: AttributeMap[AgentMessage] = AttributeMap("AgentMessages", AgentMessage)

#: Immutable archive chunks of older messages, keyed by ``message_sequence_key(first sequence)``.
AGENT_MESSAGE_CHUNKS: AttributeMap[AgentMessageChunk] = AttributeMap(
    "AgentMessageChunks", AgentMessageChunk
)

#: Where the stored messages are: the window start, the chunk size, and the oldest kept message.
AGENT_MESSAGE_INDEX: Attribute[AgentMessageIndex] = Attribute(
    "AgentMessageIndex", AgentMessageIndex
)

#: Where the latest turn's replies start; the Step that starts a turn writes it.
TURN_REPLY_SEQUENCE: Attribute[TurnReplySequence] = Attribute(
    "TurnReplySequence", TurnReplySequence
)

#: Opaque framework run state JSON text, set only while a turn is suspended.
FRAMEWORK_RUN_STATE: Attribute[str] = Attribute("FrameworkRunState", str)

#: Deferred tool call records of the active turn, keyed by tool call ID.
AGENT_TOOL_CALLS: AttributeMap[AgentToolCall] = AttributeMap("AgentToolCalls", AgentToolCall)

#: Interrupts that ``resolve_interrupt`` can still answer.
PENDING_INTERRUPTS: Attribute[list[AgentInterrupt]] = Attribute(
    "PendingInterrupts", list[AgentInterrupt]
)

#: Whether ``PendingInterrupts`` holds any interrupt, so ``resolve_interrupt`` can answer one.
#: Payload encryption leaves the condition Attributes in plaintext, so Dex Web can read them.
#: Every write of ``PendingInterrupts`` writes it in the same commit. The ``resolve_interrupt``
#: Action's condition reads it. Unset until the first such write by a 0.6.20 or later Worker.
#:
#: .. versionadded:: 0.6.20
HAS_PENDING_INTERRUPT: Attribute[bool] = Attribute("HasPendingInterrupt", bool, plaintext=True)

#: Whether ``PendingInterrupts`` holds a ``QUESTION`` interrupt, so ``answer_question`` can
#: answer it. Written with ``HAS_PENDING_INTERRUPT``; the ``answer_question`` Action's
#: condition reads it.
#:
#: .. versionadded:: 0.6.20
HAS_PENDING_QUESTION: Attribute[bool] = Attribute("HasPendingQuestion", bool, plaintext=True)

#: Whether a turn runs that accepts ``steer_user_message`` and ``cancel_turn``: the
#: ``AgentState`` has an ``active_turn_id`` and ``accepts_turn_control``. Every write of
#: ``AgentState`` writes it in the same commit. The ``steer_user_message`` and ``cancel_turn``
#: Actions' conditions read it.
#:
#: .. versionadded:: 0.6.20
HAS_CONTROLLABLE_TURN: Attribute[bool] = Attribute("HasControllableTurn", bool, plaintext=True)

#: Model usage of the whole session.
AGENT_USAGE: Attribute[AgentUsage] = Attribute("AgentUsage", AgentUsage)

#: User messages waiting for the session to start their turns.
QUEUED_USER_MESSAGES: Channel[AgentUserMessage] = Channel("QueuedUserMessages", AgentUserMessage)

#: Interrupt answers keyed by interrupt ID.
INTERRUPT_RESOLUTIONS: ChannelMap[AgentInterruptResolution] = ChannelMap(
    "InterruptResolutions", AgentInterruptResolution
)

#: Internal results of tool call Steps; ``ResumeTurn`` waits for one per tool call.
TOOL_CALL_RESULTS: Channel[ToolCallCompleted] = Channel("ToolCallResults", ToolCallCompleted)

#: Steered user messages that ``ApplyTurnControl`` has not applied yet.
STEERED_USER_MESSAGES: Channel[AgentUserMessage] = Channel("SteeredUserMessages", AgentUserMessage)

#: Internal wake-ups that ``steer_user_message`` publishes.
TURN_CONTROL_REQUESTS: Channel[TurnControlRequest] = Channel(
    "TurnControlRequests", TurnControlRequest
)

#: The latest ``cancel_turn`` request. Only ``cancel_turn`` writes it.
TURN_CANCELLATION_REQUEST: Attribute[TurnCancellationRequest] = Attribute(
    "TurnCancellationRequest", TurnCancellationRequest
)

#: Internal wake-ups of the Steps that wait on a tool call, keyed by tool call ID.
TOOL_CALL_CANCELLATIONS: ChannelMap[ToolCallCancellation] = ChannelMap(
    "ToolCallCancellations", ToolCallCancellation
)

#: W3C ``traceparent`` of the current activation's root span when valid, sampled or not.
AGENT_TRACE_CONTEXT: Attribute[str] = Attribute("AgentTraceContext", str)

#: The session's plan. Unset until ``write_todos`` first succeeds.
AGENT_PLAN: Attribute[AgentPlan] = Attribute("AgentPlan", AgentPlan)

#: Approved plan executions keyed by ``plan_execution_key(revision)``.
PLAN_EXECUTIONS: ChannelMap[PlanExecutionRequest] = ChannelMap(
    "PlanExecutions", PlanExecutionRequest
)

#: The execution ``execute_plan`` accepted and ``AwaitUserMessage`` has not consumed yet.
PENDING_PLAN_EXECUTION: Attribute[PlanExecutionRequest] = Attribute(
    "PendingPlanExecution", PlanExecutionRequest
)
#: Summary of the earlier messages that compaction left out of the model input; only
#: ``CompactContext`` writes it.
CONTEXT_SUMMARY: Attribute[ContextSummary] = Attribute("ContextSummary", ContextSummary)

#: The settings the next turn starts with: the start input's ``session_settings``, then
#: each ``update_session_settings``. Unset when the session has none.
SESSION_SETTINGS: Attribute[dict[str, Any]] = Attribute("SessionSettings", dict[str, Any])

#: The session's approval mode and rules. ``StartAgentSession`` writes a default mode
#: other than ask; then only ``set_approval_policy`` and ``resolve_interrupt`` with
#: ``remember_rule_kind`` write it. Since 0.6.20.
APPROVAL_POLICY: Attribute[AgentApprovalPolicy] = Attribute("ApprovalPolicy", AgentApprovalPolicy)

#: The terminal that has the session open, if any: see ``SessionTerminalLease``. Only the
#: ``acquire_session_terminal_lease`` and ``release_session_terminal_lease`` RPCs write it.
SESSION_TERMINAL_LEASE: Attribute[SessionTerminalLease] = Attribute(
    "SessionTerminalLease", SessionTerminalLease
)

#: The ``environment`` of the latest ``acquire_session_terminal_lease`` call that gave the
#: lease to a new holder. It stays after a release, so it says where the session was last
#: open. Unset until such a call carries an ``environment``. Since 0.6.8.
SESSION_LAST_TERMINAL_ENVIRONMENT: Attribute[dict[str, str]] = Attribute(
    "SessionLastTerminalEnvironment", dict[str, str]
)

#: The settings a turn started with, tagged with its turn, copied from ``SessionSettings``
#: when the turn began. A copy from an earlier turn reads as no settings.
TURN_SESSION_SETTINGS: Attribute[TurnSessionSettings] = Attribute(
    "TurnSessionSettings", TurnSessionSettings
)

#: The session's title: its first user message with each run of spaces, tabs, and line
#: breaks made one space, cut to the first 80 Unicode code points. Set by the session's
#: first turn only, so a session whose first turn ran without the option never has one. Indexed as
#: FULL_TEXT under ``text1``. A session Flow declares and writes it only with
#: ``AgentSessionOptions.summary_attributes_indexed``. See ``list_agent_sessions``.
#:
#: .. versionadded:: 0.6.0
AGENT_SESSION_TITLE: Attribute[str] = Attribute(
    "AgentSessionTitle", str, AttributeIndex(IndexType.FULL_TEXT, "text1")
)

#: When the latest turn started or ended, as RFC 3339 UTC text with milliseconds, such as
#: ``2026-11-02T09:30:00.000Z``. It is the time the first attempt of the Step that started
#: or ended the turn started, at one-second precision. Indexed as DATETIME under
#: ``datetime1``, only with ``AgentSessionOptions.summary_attributes_indexed``.
#:
#: .. versionadded:: 0.6.0
AGENT_SESSION_LAST_ACTIVITY_AT: Attribute[str] = Attribute(
    "AgentSessionLastActivityAt", str, AttributeIndex(IndexType.DATETIME, "datetime1")
)

#: ``AgentState.turn_count`` as of the latest turn start or end: the turns that completed,
#: failed, or ended by steering or cancellation. Indexed as INT under ``int1``, only with
#: ``AgentSessionOptions.summary_attributes_indexed``. A session that fails because its
#: state would exceed the server's limit can keep the values of its last turn start.
#:
#: .. versionadded:: 0.6.0
AGENT_SESSION_TURN_COUNT: Attribute[int] = Attribute(
    "AgentSessionTurnCount", int, AttributeIndex(IndexType.INT, "int1")
)

#: Default ``AgentEvents`` Stream capacity: 10 MiB.
DEFAULT_AGENT_EVENTS_CAPACITY_BYTES = 10 * 1024 * 1024

#: Default ``AgentSessionOptions.message_window_size``.
DEFAULT_MESSAGE_WINDOW_SIZE = 64

#: Default ``AgentSessionOptions.message_chunk_size``.
DEFAULT_MESSAGE_CHUNK_SIZE = 32

#: Default ``AgentSessionOptions.retained_message_limit``.
DEFAULT_RETAINED_MESSAGE_LIMIT = 1000

#: Default ``AgentSessionOptions.message_chunk_max_bytes``: 1 MiB.
DEFAULT_MESSAGE_CHUNK_MAX_BYTES = 1024 * 1024

#: Most chunks one Step moves out of the message window, so one commit stays small.
MESSAGE_ROLLOVER_MAX_CHUNKS_PER_COMMIT = 4

#: Most chunk bytes one Step moves out of the window, unless its first chunk alone is larger.
MESSAGE_ROLLOVER_MAX_BYTES_PER_COMMIT = 8 * 1024 * 1024


def message_sequence_key(sequence: int) -> str:
    """Return the instance key of a message sequence.

    A message in the window is the ``AGENT_MESSAGES`` instance with this key.
    An archive chunk is the ``AGENT_MESSAGE_CHUNKS`` instance with the key of
    its first sequence. ``AGENT_MESSAGE_INDEX`` says which holds a message.

    Args:
        sequence: Positive message sequence.

    Returns:
        The sequence as a 12-digit zero-padded decimal, such as ``"000000000007"``.

    Raises:
        ValueError: If ``sequence`` is not positive.
    """
    if sequence <= 0:
        raise ValueError("message sequence must be positive")
    return f"{sequence:012d}"


def plan_execution_key(revision: int) -> str:
    """Return the ``PlanExecutions`` map instance for a plan revision.

    Args:
        revision: Positive ``AgentPlan.revision``.

    Returns:
        The revision as a decimal, such as ``"3"``.

    Raises:
        ValueError: If ``revision`` is not positive.
    """
    if revision <= 0:
        raise ValueError("plan revision must be positive")
    return str(revision)
