# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Live event writing for the ``AgentEvents`` Stream."""

from __future__ import annotations

import asyncio
import json
import threading
from collections import deque
from collections.abc import Callable, Mapping
from enum import StrEnum

from dex_agents.values import AgentEvent, ToolCallStatus


class AgentEventType(StrEnum):
    """Name every event the session writes to ``AgentEvents``.

    ``AgentEvent.type`` holds one of these values as a string. Payloads are
    JSON objects with snake_case keys.

    Attributes:
        TURN_STARTED: A user message started a turn. Payload ``{"sequence"}``,
            the user message sequence.
        TURN_COMPLETED: The turn produced its final answer. Payload
            ``{"message_count"}``, the number of messages the turn appended.
        TURN_FAILED: ``RecordTurnFailure`` ended the turn. Payload ``{"error"}``.
        TURN_STEERED: Steering ended the turn before its final answer. Payload
            ``{"steered_message_count", "message_count"}``: the steered
            messages that start the next turn, and the messages the ended turn
            appended. Treat it like ``TURN_COMPLETED``.
        TURN_CANCELLED: ``cancel_turn`` ended the turn before its final
            answer. Payload ``{"message_count"}``. Treat it like
            ``TURN_COMPLETED``.
        TEXT_DELTA: Visible model text. Payload ``{"text"}``.
        REASONING_DELTA: A provider-authored reasoning summary. Payload ``{"text"}``.
        TOOL_CALL_STARTED: A tool started. Payload ``{"tool_call_id", "tool_name"}``.
        TOOL_CALL_FINISHED: A tool call's record became final, including a
            rejection. Payload ``{"tool_call_id", "tool_name", "status"}``.
            For a call whose tool Step returned
            ``ToolExecutionResult.is_finished_by_resumed_turn``, the runner
            writes it from the resumed turn's ``RunModel`` instead, when the
            call really ran.
        TOOL_CALL_DEFERRED: The model asked for a tool call, which runs in its own Step.
            Payload ``{"tool_call_id", "tool_name", "effect", "requires_approval"}``.
        TOOL_CALL_AUTO_APPROVED: A session rule or the session's approval mode
            approved a call that needs approval, so no interrupt was raised.
            Payload ``{"tool_call_id", "source"}`` with ``"rule_id"``,
            ``"mode"``, and ``"reason"`` when set, as in ``AgentAutoApproval``.
            Since 0.6.20.
        INTERRUPT_RAISED: A tool call waits for approval, or a question waits
            for an answer. Payload ``{"interrupt_id", "tool_call_id",
            "tool_name", "deadline", "kind", "question", "choices",
            "allows_free_text"}``. ``question`` is ``null`` and ``choices``
            empty for a tool approval.
        INTERRUPT_RESOLVED: An interrupt was answered, declined, or expired.
            Payload ``{"interrupt_id", "approved", "rejection_message",
            "kind", "answered", "cancellation_reason"}``. ``answered`` is
            ``true`` only for an answered question. ``cancellation_reason`` is
            ``"steered"`` or ``"turn_cancelled"`` when steering or
            ``cancel_turn`` abandoned the call, and ``null`` otherwise.
            Since 0.6.20, ``"resolver_name"`` holds the request's
            ``resolver_name``; the payload omits it when there is none.
        USAGE_RECORDED: The session added one model call's usage. Payload
            ``{"recorded", "session"}``, each an ``AgentUsage`` object.
        TIMER_STARTED: A ``durable_wait`` call started its Timer. Payload
            ``{"tool_call_id", "wait_until", "reason"}``; ``wait_until`` is
            RFC 3339.
        PLAN_UPDATED: ``write_todos`` replaced the plan, or an approval
            marked a draft ``active``. Payload ``{"revision", "status",
            "task_count"}``.
        PLAN_EXECUTION_STARTED: An approved plan revision started an
            ``executing`` turn, after its ``turn_started``. Payload ``{"revision"}``.
        TOOL_TASK_STARTED: A tool started remote work that ``PollToolTask``
            polls. Payload ``{"tool_call_id", "tool_name", "task_id"}``.
        COMPACTION_STARTED: ``CompactContext`` started summarizing the
            messages through a sequence. Payload ``{"through_sequence"}``. A
            retried attempt writes it again.
        COMPACTION_FINISHED: ``CompactContext`` wrote a ``ContextSummary``.
            Payload ``{"generation", "through_sequence"}``.
    """

    TURN_STARTED = "turn_started"
    TURN_COMPLETED = "turn_completed"
    TURN_FAILED = "turn_failed"
    TURN_STEERED = "turn_steered"
    TURN_CANCELLED = "turn_cancelled"
    TEXT_DELTA = "text_delta"
    REASONING_DELTA = "reasoning_delta"
    TOOL_CALL_STARTED = "tool_call_started"
    TOOL_CALL_FINISHED = "tool_call_finished"
    TOOL_CALL_DEFERRED = "tool_call_deferred"
    TOOL_CALL_AUTO_APPROVED = "tool_call_auto_approved"
    INTERRUPT_RAISED = "interrupt_raised"
    INTERRUPT_RESOLVED = "interrupt_resolved"
    USAGE_RECORDED = "usage_recorded"
    TIMER_STARTED = "timer_started"
    PLAN_UPDATED = "plan_updated"
    PLAN_EXECUTION_STARTED = "plan_execution_started"
    TOOL_TASK_STARTED = "tool_task_started"
    COMPACTION_STARTED = "compaction_started"
    COMPACTION_FINISHED = "compaction_finished"


class AgentEventWriter:
    """Write live events for one Step attempt to ``AgentEvents``.

    The session gives every runner call a writer bound to the current turn ID,
    Step execution ID, and Step attempt. Writes enqueue immediately and never
    block. They are best effort: a retry can repeat them and a consumer can miss
    them, so never put durable results only in events.

    Every method is safe to call from any thread, such as a synchronous tool
    running in an executor thread. A call from another thread hands the event
    to the event loop that created the writer, and the Stream receives it in
    call order. Events written after the runner call returns are dropped.

    Example:
        >>> async def run_model_step(self, turn: AgentTurnContext) -> AgentTurnOutcome:
        ...     async for chunk in model.stream(...):
        ...         turn.events.write_text_delta(chunk.text)
    """

    def __init__(
        self,
        write_agent_event: Callable[[AgentEvent], None],
        turn_id: str | None,
        attempt: int,
        step_execution_id: str = "",
    ) -> None:
        """Create a writer that stamps every event with its turn and Step attempt.

        The session constructs writers. Construct one yourself only to test a
        runner without a Dex Server. A writer created while an event loop runs
        calls ``write_agent_event`` only on that loop's thread.

        Args:
            write_agent_event: Callable that appends one event to the Stream.
            turn_id: Turn stamped on every event, or ``None``.
            attempt: One-based Step attempt stamped on every event.
            step_execution_id: Dex Step execution ID stamped on every event.
        """
        self._write_agent_event = write_agent_event
        self._turn_id = turn_id
        self._attempt = attempt
        self._step_execution_id = step_execution_id
        try:
            self._loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None
        self._loop_thread_id = threading.get_ident()
        self._pending_events_lock = threading.Lock()
        self._pending_events: deque[AgentEvent] = deque()

    @property
    def turn_id(self) -> str | None:
        """Return the turn ID stamped on every event.

        Returns:
            ``"turn-<n>"``, or ``None`` outside a turn.
        """
        return self._turn_id

    @property
    def attempt(self) -> int:
        """Return the Step attempt stamped on every event.

        Returns:
            The one-based attempt of the Step that owns this writer.
        """
        return self._attempt

    @property
    def step_execution_id(self) -> str:
        """Return the Dex Step execution ID stamped on every event.

        Returns:
            The ID shared by every attempt of the Step that owns this writer.
        """
        return self._step_execution_id

    def write_event(self, event_type: AgentEventType | str, payload: Mapping[str, object]) -> None:
        """Write one event with a JSON object payload.

        Prefer the typed methods below for the standard event types. Use this
        method for an adapter-specific type; give it an adapter prefix, such as
        ``"openai_agents.handoff"``, so it never collides with a standard type.

        Args:
            event_type: Event type stored in ``AgentEvent.type``.
            payload: JSON-compatible object stored as ``AgentEvent.payload`` text.

        Raises:
            TypeError: If ``payload`` is not JSON-serializable.
            RuntimeError: If called from another thread after the writer's
                event loop closed.
        """
        event = AgentEvent(
            type=str(event_type),
            turn_id=self._turn_id,
            attempt=self._attempt,
            payload=json.dumps(dict(payload), ensure_ascii=False, sort_keys=True),
            step_execution_id=self._step_execution_id,
        )
        if self._loop is None:
            self._write_agent_event(event)
            return
        if threading.get_ident() == self._loop_thread_id:
            # Earlier writes from other threads may still wait for their loop callback.
            self._write_pending_events()
            self._write_agent_event(event)
            return
        with self._pending_events_lock:
            self._pending_events.append(event)
        # The Dex Step output queue belongs to the event loop and is not thread-safe.
        try:
            self._loop.call_soon_threadsafe(self._write_pending_events)
        except RuntimeError:
            self._discard_pending_event(event)
            raise

    def _write_pending_events(self) -> None:
        while True:
            with self._pending_events_lock:
                if not self._pending_events:
                    return
                event = self._pending_events.popleft()
            self._write_agent_event(event)

    def _discard_pending_event(self, event: AgentEvent) -> None:
        # A closed loop never drains, so the failed write must not stay queued.
        with self._pending_events_lock:
            for index, pending_event in enumerate(self._pending_events):
                if pending_event is event:
                    del self._pending_events[index]
                    return

    def write_text_delta(self, text: str) -> None:
        """Write a chunk of visible model text.

        Every call writes one Stream message. Batch very small chunks when the
        framework emits one per token.

        Args:
            text: Text chunk, written as ``{"text": text}``.
        """
        if text:
            self.write_event(AgentEventType.TEXT_DELTA, {"text": text})

    def write_reasoning_delta(self, text: str) -> None:
        """Write a chunk of a provider-authored reasoning summary.

        Call it only for an explicit provider reasoning-summary event. Never
        label ordinary model text as reasoning.

        Args:
            text: Reasoning summary chunk, written as ``{"text": text}``.
        """
        if text:
            self.write_event(AgentEventType.REASONING_DELTA, {"text": text})

    def write_tool_call_started(self, tool_call_id: str, tool_name: str) -> None:
        """Report that a tool started running.

        The session writes this event when a tool call Step starts. A runner
        writes it only for a tool its framework cannot defer.

        Args:
            tool_call_id: Framework tool call ID.
            tool_name: Tool name.
        """
        self.write_event(
            AgentEventType.TOOL_CALL_STARTED,
            {"tool_call_id": tool_call_id, "tool_name": tool_name},
        )

    def write_tool_call_finished(
        self,
        tool_call_id: str,
        tool_name: str,
        status: ToolCallStatus,
    ) -> None:
        """Report that a tool finished running.

        The session writes it when a call's record becomes final. A runner
        writes it for a tool its framework cannot defer, and for a call whose
        tool Step returned ``ToolExecutionResult.is_finished_by_resumed_turn``,
        once the resumed turn runs that call.

        .. versionchanged:: 0.6.0
            A runner also writes it for a call that the resumed turn runs.

        Args:
            tool_call_id: Framework tool call ID.
            tool_name: Tool name.
            status: ``SUCCEEDED`` or ``FAILED`` for a call that ran, or another
                final status the session recorded. The session also records
                ``FAILED`` for a call whose tool Step failed before the tool ran.
        """
        self.write_event(
            AgentEventType.TOOL_CALL_FINISHED,
            {"tool_call_id": tool_call_id, "tool_name": tool_name, "status": str(status)},
        )
