# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Approval modes and approval rules on a real Dex Server."""

from __future__ import annotations

import asyncio
import json
from typing import Any

from dex import CodecRegistry
from dex.codec import Value, WireKind

from dex_agents import (
    AgentApprovalPolicy,
    AgentEventType,
    AgentSnapshot,
    AgentState,
    AgentToolCall,
    ApprovalModeDescriptor,
    ResolveInterruptRequest,
)
from dex_agents.testing import wait_for_agent_snapshot
from tests.conftest import ScriptedAgentHarness
from tests.scripted_agent import APPROVAL_MODES_ENVIRONMENT_VARIABLE

BOTH_MODES = {APPROVAL_MODES_ENVIRONMENT_VARIABLE: "low_risk,all"}
CODECS = CodecRegistry()


async def test_a_session_without_approval_modes_asks_and_refuses_every_change(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "a"}')
    waiting = await _wait_for_interrupt(harness, session_id)

    assert waiting.state is not None and waiting.state.approval_modes == []
    assert not await harness.sessions.set_approval_policy(session_id, mode="ask")
    (interrupt,) = waiting.pending_interrupts
    assert not await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True, remember_rule_kind="tool"
    )
    still_waiting = await harness.sessions.get_agent_snapshot(session_id)
    assert len(still_waiting.pending_interrupts) == 1
    assert still_waiting.approval_policy is None


async def test_a_mode_approves_only_the_calls_it_covers_and_never_lowers_the_floor(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker(BOTH_MODES)
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call edit_file {"path": "a"}')
    waiting = await _wait_for_interrupt(harness, session_id)
    assert waiting.state is not None
    assert [mode.mode for mode in waiting.state.approval_modes] == ["low_risk", "all"]
    (edit,) = waiting.pending_interrupts
    assert not await harness.sessions.set_approval_policy(session_id, mode="unknown")
    assert await harness.sessions.set_approval_policy(session_id, mode="low_risk")
    after_switch = await harness.sessions.get_agent_snapshot(session_id)
    assert [interrupt.interrupt_id for interrupt in after_switch.pending_interrupts] == [
        edit.interrupt_id
    ]
    assert await harness.sessions.resolve_interrupt(session_id, edit.interrupt_id, approved=True)
    await harness.wait_for_turns(session_id, 1)

    await harness.sessions.send_user_message(
        session_id, 'call edit_file {"path": "b"} && call shell {"command": "ls"}'
    )
    waiting = await _wait_for_interrupt(harness, session_id)
    assert [interrupt.tool_name for interrupt in waiting.pending_interrupts] == ["shell"]
    assert await harness.sessions.set_approval_policy(session_id, mode="all")
    assert await harness.sessions.resolve_interrupt(
        session_id, waiting.pending_interrupts[0].interrupt_id, approved=False
    )
    await harness.wait_for_turns(session_id, 2)

    await harness.sessions.send_user_message(
        session_id, 'call shell {"command": "ls"} && call deploy {"target": "prod"}'
    )
    waiting = await _wait_for_interrupt(harness, session_id)
    assert [interrupt.tool_name for interrupt in waiting.pending_interrupts] == ["deploy"]
    assert not await harness.sessions.resolve_interrupt(
        session_id,
        waiting.pending_interrupts[0].interrupt_id,
        approved=True,
        remember_rule_kind="tool",
    )
    assert await harness.sessions.resolve_interrupt(
        session_id, waiting.pending_interrupts[0].interrupt_id, approved=True
    )
    await harness.wait_for_turns(session_id, 3)

    approvals = await _auto_approved_payloads(harness, session_id)
    assert approvals == [
        {"tool_call_id": "turn-2-call-0", "source": "mode", "mode": "low_risk"},
        {"tool_call_id": "turn-3-call-0", "source": "mode", "mode": "all"},
    ]
    assert harness.invocations.count("edit_file") == 2


async def test_a_remembered_exact_command_approves_only_that_command_until_removed(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker(BOTH_MODES)
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call shell {"command": "git status"}')
    (interrupt,) = (await _wait_for_interrupt(harness, session_id)).pending_interrupts
    assert not await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=False, remember_rule_kind="exact_argument"
    )
    assert not await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True, remember_rule_kind="prefix"
    )
    assert await harness.sessions.resolve_interrupt(
        session_id,
        interrupt.interrupt_id,
        approved=True,
        remember_rule_kind="exact_argument",
        resolver_name="Alice",
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    policy = snapshot.approval_policy
    assert policy is not None and policy.mode == "ask"
    (rule,) = policy.rules
    assert (rule.rule_id, rule.kind, rule.tool_name, rule.argument_value, rule.created_by) == (
        "rule-1",
        "exact_argument",
        "shell",
        "git status",
        "Alice",
    )

    await harness.sessions.send_user_message(
        session_id, 'call shell {"command": "git status"} && call shell {"command": "rm -rf ."}'
    )
    waiting = await _wait_for_interrupt(harness, session_id)
    assert [interrupt.arguments for interrupt in waiting.pending_interrupts] == [
        '{"command": "rm -rf ."}'
    ]
    assert await harness.sessions.resolve_interrupt(
        session_id, waiting.pending_interrupts[0].interrupt_id, approved=False
    )
    await harness.wait_for_turns(session_id, 2)
    assert await _auto_approved_payloads(harness, session_id) == [
        {"tool_call_id": "turn-2-call-0", "source": "rule", "rule_id": "rule-1"}
    ]

    assert not await harness.sessions.set_approval_policy(session_id, remove_rule_id="rule-9")
    assert await harness.sessions.set_approval_policy(session_id, remove_rule_id="rule-1")
    await harness.sessions.send_user_message(session_id, 'call shell {"command": "git status"}')
    waiting = await _wait_for_interrupt(harness, session_id)
    assert len(waiting.pending_interrupts) == 1
    assert waiting.approval_policy == AgentApprovalPolicy(mode="ask", next_rule_number=2)


async def test_two_remembering_approvals_of_one_call_add_one_rule(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker(BOTH_MODES)
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call shell {"command": "make"}')
    (interrupt,) = (await _wait_for_interrupt(harness, session_id)).pending_interrupts
    results = await asyncio.gather(
        *(
            harness.sessions.resolve_interrupt(
                session_id, interrupt.interrupt_id, approved=True, remember_rule_kind="tool"
            )
            for _ in range(2)
        )
    )
    assert sorted(results) == [False, True]
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.approval_policy is not None
    assert [rule.rule_id for rule in snapshot.approval_policy.rules] == ["rule-1"]


async def test_a_mode_the_worker_no_longer_offers_counts_as_ask(
    harness: ScriptedAgentHarness,
) -> None:
    worker = await harness.stack.start_worker(BOTH_MODES)
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "hello")
    await harness.wait_for_turns(session_id, 1)
    assert await harness.sessions.set_approval_policy(session_id, mode="all")
    await worker.terminate()

    await harness.stack.start_worker({APPROVAL_MODES_ENVIRONMENT_VARIABLE: "low_risk"})
    await harness.sessions.send_user_message(session_id, 'call shell {"command": "ls"}')
    waiting = await _wait_for_interrupt(harness, session_id)
    assert waiting.state is not None
    assert [mode.mode for mode in waiting.state.approval_modes] == ["low_risk"]
    assert len(waiting.pending_interrupts) == 1
    assert waiting.approval_policy is not None and waiting.approval_policy.mode == "all"
    assert await _auto_approved_payloads(harness, session_id) == []


async def test_a_default_mode_other_than_ask_is_stored_when_the_session_starts(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker({APPROVAL_MODES_ENVIRONMENT_VARIABLE: "all;all"})
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call shell {"command": "ls"}')
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.approval_policy == AgentApprovalPolicy(mode="all")
    assert await _auto_approved_payloads(harness, session_id) == [
        {"tool_call_id": "turn-1-call-0", "source": "mode", "mode": "all"}
    ]


def test_values_without_approval_fields_decode_and_omit_them_when_encoded() -> None:
    state_codec = CODECS.resolve(AgentState)
    old_state = _decode(state_codec, {"status": "waiting_for_user_message"})
    assert old_state.approval_modes == []
    assert "approval_modes" not in json.loads(str(state_codec.encode(old_state).data))
    offered = AgentState(
        status=old_state.status,
        approval_modes=[ApprovalModeDescriptor(mode="low_risk", label="Accept edits")],
    )
    assert state_codec.decode(state_codec.encode(offered)) == offered

    record_codec = CODECS.resolve(AgentToolCall)
    old_record = _decode(
        record_codec,
        {
            "tool_call_id": "call-1",
            "turn_id": "turn-1",
            "tool_name": "shell",
            "arguments": "{}",
            "effect": "non_idempotent_write",
            "requires_approval": True,
            "status": "awaiting_approval",
        },
    )
    encoded = json.loads(str(record_codec.encode(old_record).data))
    assert not {"auto_approval", "auto_approval_tag", "approval_rule_argument"} & set(encoded)

    request_codec = CODECS.resolve(ResolveInterruptRequest)
    plain = ResolveInterruptRequest(interrupt_id="call-1", approved=True)
    assert "remember_rule_kind" not in json.loads(str(request_codec.encode(plain).data))

    policy_codec = CODECS.resolve(AgentApprovalPolicy)
    future = _decode(
        policy_codec,
        {"version": 2, "mode": "classifier", "rules": [], "next_rule_number": 1, "new": 1},
    )
    assert future.version == 2


async def _wait_for_interrupt(harness: ScriptedAgentHarness, session_id: str) -> AgentSnapshot:
    return await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: snapshot if snapshot.pending_interrupts else None,
        description="a pending approval",
    )


async def _auto_approved_payloads(
    harness: ScriptedAgentHarness, session_id: str
) -> list[dict[str, Any]]:
    events = await harness.agent_events(session_id)
    return [
        json.loads(event.payload)
        for event in events
        if event.type == AgentEventType.TOOL_CALL_AUTO_APPROVED
    ]


def _decode(codec: Any, value: dict[str, Any]) -> Any:
    return codec.decode(Value(WireKind.JSON, json.dumps(value)))
