# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The Attributes that session Action conditions read follow the session, on a real Dex Server."""

from __future__ import annotations

import json

from dex_agents import (
    HAS_CONTROLLABLE_TURN,
    HAS_PENDING_INTERRUPT,
    HAS_PENDING_QUESTION,
    AgentInterrupt,
    InterruptKind,
    render_session_flow_graph,
)
from dex_agents.testing import wait_for_agent_snapshot
from tests.conftest import ScriptedAgentHarness

CONDITION_ATTRIBUTES = (HAS_PENDING_INTERRUPT, HAS_PENDING_QUESTION, HAS_CONTROLLABLE_TURN)
IDLE = {"HasPendingInterrupt": False, "HasPendingQuestion": False, "HasControllableTurn": False}


def test_each_session_action_reads_the_attribute_of_its_state() -> None:
    graph = json.loads(render_session_flow_graph("SupportAgent", "support-agent.operate"))
    conditions = {action["rpcName"]: action.get("condition") for action in graph["v2"]["actions"]}
    expected_keys = {
        "resolve_interrupt": "HasPendingInterrupt",
        "answer_question": "HasPendingQuestion",
        "steer_user_message": "HasControllableTurn",
        "cancel_turn": "HasControllableTurn",
    }
    for rpc_name, attribute_key in expected_keys.items():
        assert conditions[rpc_name] == {
            "attributeKey": attribute_key,
            "operator": "in",
            "values": [True],
        }
    assert conditions["set_approval_policy"] is None
    # Dex Web reads them, so payload encryption must leave them in plaintext.
    assert all(attribute.plaintext for attribute in CONDITION_ATTRIBUTES)
    attributes = {node["name"] for node in graph["nodes"] if node["kind"] == "attribute"}
    assert set(expected_keys.values()) <= attributes


async def test_the_approval_conditions_hold_only_while_the_approval_waits(
    stepwise_harness: ScriptedAgentHarness,
) -> None:
    harness = stepwise_harness
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "publish launch notes")
    approval = await _wait_for_pending_interrupt(harness, session_id)
    assert approval.kind is InterruptKind.TOOL_APPROVAL
    assert await _condition_values(harness, session_id) == {
        "HasPendingInterrupt": True,
        "HasPendingQuestion": False,
        "HasControllableTurn": True,
    }

    assert await harness.sessions.resolve_interrupt(
        session_id, approval.interrupt_id, approved=True
    )
    await harness.wait_for_turns(session_id, 1)
    assert await _condition_values(harness, session_id) == IDLE


async def test_the_question_conditions_hold_only_while_the_question_waits(
    stepwise_harness: ScriptedAgentHarness,
) -> None:
    harness = stepwise_harness
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "ask Which build? | a | b")
    question = await _wait_for_pending_interrupt(harness, session_id)
    assert question.kind is InterruptKind.QUESTION
    assert await _condition_values(harness, session_id) == {
        "HasPendingInterrupt": True,
        "HasPendingQuestion": True,
        "HasControllableTurn": True,
    }

    assert await harness.sessions.answer_question(session_id, question.interrupt_id, "a")
    await harness.wait_for_turns(session_id, 1)
    assert await _condition_values(harness, session_id) == IDLE


async def test_cancel_turn_clears_every_condition(
    stepwise_harness: ScriptedAgentHarness,
) -> None:
    harness = stepwise_harness
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "ask Which build? | a | b")
    await _wait_for_pending_interrupt(harness, session_id)

    assert await harness.sessions.cancel_turn(session_id)
    await harness.wait_for_turns(session_id, 1)
    assert await _condition_values(harness, session_id) == IDLE
    assert not await harness.sessions.cancel_turn(session_id)


async def _condition_values(
    harness: ScriptedAgentHarness, session_id: str
) -> dict[str, bool | None]:
    stored = await harness.stack.client.get_attributes(session_id, *CONDITION_ATTRIBUTES)
    return {attribute.name: stored.get(attribute) for attribute in CONDITION_ATTRIBUTES}


async def _wait_for_pending_interrupt(
    harness: ScriptedAgentHarness, session_id: str
) -> AgentInterrupt:
    return await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(iter(snapshot.pending_interrupts), None),
        description="a pending interrupt",
    )
