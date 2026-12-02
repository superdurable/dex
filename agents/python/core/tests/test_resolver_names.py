# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Resolver display names on approvals and questions, on a real Dex Server."""

from __future__ import annotations

import json
from dataclasses import replace
from typing import Any

from dex import CodecRegistry
from dex.codec import Codec, Value, WireKind

from dex_agents import (
    AgentEventType,
    AgentInterrupt,
    AgentInterruptResolution,
    AgentSnapshot,
    AgentToolCall,
    ResolveInterruptRequest,
    ToolCallStatus,
)
from dex_agents.testing import wait_for_agent_snapshot
from tests.conftest import ScriptedAgentHarness

REFUSED_RESOLVER_NAMES = ["", " Alice", "A\nB", "‮Admin‬", "x" * 65]
CODECS = CodecRegistry()


async def test_an_approval_and_a_rejection_store_the_resolver_name_on_the_call_and_event(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call publish {"message": "a"} && call publish {"message": "b"}'
    )
    waiting = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: snapshot if len(snapshot.pending_interrupts) == 2 else None,
        description="two approvals",
    )
    first, second = waiting.pending_interrupts

    for name in REFUSED_RESOLVER_NAMES:
        assert not await harness.sessions.resolve_interrupt(
            session_id, first.interrupt_id, approved=True, resolver_name=name
        ), name
    still_waiting = await harness.sessions.get_agent_snapshot(session_id)
    assert len(still_waiting.pending_interrupts) == 2

    assert await harness.sessions.resolve_interrupt(
        session_id, first.interrupt_id, approved=True, resolver_name="Alice"
    )
    ran = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: _finished_call(snapshot, first.tool_call_id),
        description="the approved call finished",
    )
    assert (ran.status, ran.resolver_name) == (ToolCallStatus.SUCCEEDED, "Alice")

    assert await harness.sessions.resolve_interrupt(
        session_id,
        second.interrupt_id,
        approved=False,
        rejection_message="not today",
        resolver_name="Bob",
    )
    await harness.wait_for_turns(session_id, 1)
    resolved = await _resolved_payloads(harness, session_id)
    assert [payload.get("resolver_name") for payload in resolved] == ["Alice", "Bob"]


async def test_an_unnamed_resolution_has_no_resolver_name(harness: ScriptedAgentHarness) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "a"}')
    interrupt = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(iter(snapshot.pending_interrupts), None),
        description="a pending interrupt",
    )
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=False
    )
    await harness.wait_for_turns(session_id, 1)
    (payload,) = await _resolved_payloads(harness, session_id)
    assert "resolver_name" not in payload


async def test_a_question_answer_and_decline_carry_the_resolver_name(
    stepwise_harness: ScriptedAgentHarness,
) -> None:
    harness = stepwise_harness
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "ask-strict Which color? | red | blue")
    question = await _wait_for_interrupt(harness, session_id)
    assert not await harness.sessions.answer_question(
        session_id, question.interrupt_id, "red", resolver_name=" Alice"
    )
    assert await harness.sessions.answer_question(
        session_id, question.interrupt_id, "red", resolver_name="Alice"
    )
    await harness.wait_for_turns(session_id, 1)

    await harness.sessions.send_user_message(session_id, "ask-strict Which size? | S | M")
    question = await _wait_for_interrupt(harness, session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, question.interrupt_id, approved=False, resolver_name="Bob"
    )
    await harness.wait_for_turns(session_id, 2)
    resolved = await _resolved_payloads(harness, session_id)
    assert [(payload["answered"], payload.get("resolver_name")) for payload in resolved] == [
        (True, "Alice"),
        (False, "Bob"),
    ]


def test_old_values_without_a_resolver_name_decode_and_named_values_round_trip() -> None:
    record_codec = CODECS.resolve(AgentToolCall)
    released = {
        "tool_call_id": "call-1",
        "turn_id": "turn-1",
        "tool_name": "publish",
        "arguments": "{}",
        "effect": "non_idempotent_write",
        "requires_approval": True,
        "status": "rejected",
        "rejection_message": "not today",
    }
    old = _decode(record_codec, released)
    assert old.resolver_name is None
    assert "resolver_name" not in json.loads(str(record_codec.encode(old).data))
    named = replace(old, resolver_name="Alice")
    assert json.loads(str(record_codec.encode(named).data))["resolver_name"] == "Alice"
    assert record_codec.decode(record_codec.encode(named)) == named

    request_codec = CODECS.resolve(ResolveInterruptRequest)
    request = ResolveInterruptRequest(interrupt_id="call-1", approved=True, resolver_name="Alice")
    assert request_codec.decode(request_codec.encode(request)) == request
    resolution_codec = CODECS.resolve(AgentInterruptResolution)
    old_resolution = _decode(resolution_codec, {"approved": False, "rejection_message": "no"})
    assert old_resolution == AgentInterruptResolution(approved=False, rejection_message="no")


def _decode(codec: Codec[Any], wire: dict[str, Any]) -> Any:
    return codec.decode(Value(WireKind.JSON, json.dumps(wire)))


def _finished_call(snapshot: AgentSnapshot, tool_call_id: str) -> AgentToolCall | None:
    call = next((c for c in snapshot.tool_calls if c.tool_call_id == tool_call_id), None)
    return call if call is not None and call.status.is_final else None


async def _resolved_payloads(
    harness: ScriptedAgentHarness, session_id: str
) -> list[dict[str, Any]]:
    return [
        json.loads(event.payload)
        for event in await harness.agent_events(session_id)
        if event.type == AgentEventType.INTERRUPT_RESOLVED
    ]


async def _wait_for_interrupt(harness: ScriptedAgentHarness, session_id: str) -> AgentInterrupt:
    return await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(iter(snapshot.pending_interrupts), None),
        description="a pending interrupt",
    )
