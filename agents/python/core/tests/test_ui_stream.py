# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Server-Sent Events and snapshot JSON for browsers, resumed with Last-Event-ID."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncGenerator, Callable, Generator
from dataclasses import dataclass
from datetime import timedelta
from pathlib import Path
from typing import Any

from dex import BlobCacheConfig, Client, ClientOptions, Registry, StreamMessage, open_blob_cache

from dex_agents import (
    AgentEvent,
    AgentEventType,
    AgentInterrupt,
    AgentMessage,
    AgentPlan,
    AgentPlanTask,
    AgentSessionStatus,
    AgentSnapshot,
    AgentState,
    AgentToolCall,
    AgentUsage,
    ContextSummary,
    InteractionMode,
    InterruptKind,
    MessageRole,
    PlanStatus,
    PlanTaskStatus,
    QuestionAnswer,
    ToolCallStatus,
    ToolEffect,
)
from dex_agents.testing import AgentTestStack, wait_for_agent_snapshot, wait_until
from dex_agents.testing.worker import TEST_BLOB_CACHE_BYTES
from dex_agents.ui_stream import (
    AGENT_EVENT_STREAM_HEADERS,
    KEEP_ALIVE_FRAME,
    InvalidAgentEventResumeTokenError,
    _parse_turn_number,
    agent_event_to_json,
    agent_snapshot_to_json,
    read_agent_event_stream_snapshot,
    read_agent_event_stream_snapshot_sync,
    stream_agent_event_frames,
    stream_agent_event_frames_sync,
)
from tests.conftest import CORE_DIR, WORKER_MODULE, ScriptedAgentHarness
from tests.scripted_agent import STATE_DIR_ENVIRONMENT_VARIABLE, build_scripted_agent_flow

POLL_TIMEOUT = timedelta(seconds=1)
# The TypeScript core's snapshot JSON test expects exactly this text.
BROWSER_SNAPSHOT_JSON = (
    '{"state":{"status":"running_tools","turn_count":1,"active_turn_id":"turn-2",'
    '"next_message_sequence":4,"last_turn_error":null,"interaction_mode":"executing",'
    '"accepts_turn_control":false},'
    '"messages":[{"sequence":3,"turn_id":"turn-2","role":"user","text":"refund order 42",'
    '"tool_call_id":null,"tool_name":null,"tool_arguments":null,"tool_output":null,'
    '"created_at":"2026-11-01T12:00:00.000Z","images":[],"origin":null}],'
    '"pending_interrupts":[{"interrupt_id":"call-1-input-2","kind":"question",'
    '"tool_call_id":"call-1","tool_name":"refund_order","arguments":"{\\"order_id\\":\\"42\\"}",'
    '"created_at":"2026-11-01T12:00:01.000Z","deadline":null,"question":"Refund to the card?",'
    '"choices":["yes","no"],"allows_free_text":false,"display":null}],'
    '"tool_calls":[{"tool_call_id":"call-1","turn_id":"turn-2","tool_name":"refund_order",'
    '"arguments":"{\\"order_id\\":\\"42\\"}","effect":"idempotent_write","requires_approval":false,'
    '"status":"awaiting_answer","output":null,"error":null,"rejection_message":null,'
    '"deferral_order":0,"wait_until":null,"input_question":"Refund to the card?",'
    '"input_choices":["yes","no"],"input_allows_free_text":false,"cancellation_reason":null,'
    '"task_id":null,"task_poll_interval_seconds":null,"ordered_write":false,'
    '"write_queued":false,"skipped":false,"truncated_output_bytes":null,"images":[],'
    '"approval_display":null}],'
    '"usage":{"model_calls":1,"input_tokens":10,"output_tokens":5,"cached_input_tokens":0,'
    '"reasoning_tokens":0},"queued_message_count":0,"plan":{"revision":2,"status":"active",'
    '"tasks":[{"content":"Refund the order","status":"in_progress"}],'
    '"updated_at":"2026-11-01T12:00:02.000Z"},"queued_messages":[],"steered_messages":[],'
    '"context_summary":{"generation":1,"first_sequence":1,"last_sequence":2,'
    '"text":"The user asked to refund order 42.","created_at":"2026-11-01T12:00:03.000Z"},'
    '"session_settings":{"model":"gpt-5-mini"},"approval_policy":null}'
)


@dataclass(frozen=True)
class ServerSentAgentEvent:
    id: str
    data: dict[str, Any]


async def test_event_frames_resume_from_the_last_event_id_with_no_repeated_or_missing_event(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker()
    client = harness.stack.client
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "say hello")
    await harness.wait_for_turns(session_id, 1)
    opening = await read_agent_event_stream_snapshot(client, harness.flow, session_id)
    opening_json = opening.to_json()
    assert json.loads(json.dumps(opening_json)) == opening_json
    assert opening_json["snapshot"]["state"]["status"] == "waiting_for_user_message"
    assert [message["role"] for message in opening_json["snapshot"]["messages"]] == [
        "user",
        "assistant",
    ]
    assert opening.resume_token != ""
    assert AGENT_EVENT_STREAM_HEADERS["content-type"] == "text/event-stream"

    first_reading = asyncio.create_task(
        _read_frames_until(
            await stream_agent_event_frames(
                client,
                harness.flow,
                session_id,
                resume_token=opening.resume_token,
                poll_timeout=POLL_TIMEOUT,
            ),
            lambda data: data["type"] == AgentEventType.TOOL_CALL_STARTED,
        )
    )
    assert await harness.sessions.send_user_message(
        session_id, 'call lookup {"query": "q", "gate": "lookup-gate"}'
    )
    first_events = await first_reading
    harness.gate("lookup-gate").release()
    await harness.wait_for_turns(session_id, 2)
    second_events = await _read_frames_until(
        await stream_agent_event_frames(
            client,
            harness.flow,
            session_id,
            resume_token=first_events[-1].id,
            poll_timeout=POLL_TIMEOUT,
        ),
        lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
    )

    expected = await _retained_messages_after(harness, session_id, opening.resume_token)
    received = [*first_events, *second_events]
    assert [event.id for event in received] == [message.resume_token for message in expected]
    assert [event.data for event in received] == [
        agent_event_to_json(message.value) for message in expected
    ]
    assert received[0].data["type"] == AgentEventType.TURN_STARTED
    assert received[0].data["turn_id"] == "turn-2"


async def test_snapshot_json_and_event_frames_carry_a_tool_task_until_it_finishes(
    task_harness: ScriptedAgentHarness,
) -> None:
    harness = task_harness
    await harness.stack.start_worker()
    client = harness.stack.client
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call report {"topic": "ui", "poll_gate": "ui-gate"}'
    )
    gate = harness.gate("ui-gate")
    await gate.wait_until_reached()

    opening_json = (
        await read_agent_event_stream_snapshot(client, harness.flow, session_id)
    ).to_json()
    [tool_call] = opening_json["snapshot"]["tool_calls"]
    assert (
        tool_call["tool_name"],
        tool_call["status"],
        tool_call["task_poll_interval_seconds"],
    ) == (
        "report",
        "waiting_for_task",
        1,
    )
    assert tool_call["task_id"].startswith("task-")
    assert opening_json["snapshot"]["pending_interrupts"] == []
    assert opening_json["snapshot"]["state"]["status"] == "running_tools"
    reading = asyncio.create_task(
        _read_frames_until(
            await stream_agent_event_frames(
                client, harness.flow, session_id, poll_timeout=POLL_TIMEOUT
            ),
            lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
        )
    )
    gate.release()
    events = await reading

    types = [event.data["type"] for event in events]
    assert types.index(AgentEventType.TOOL_TASK_STARTED) < types.index(
        AgentEventType.TOOL_CALL_FINISHED
    )
    started = next(event for event in events if event.data["type"] == "tool_task_started")
    assert json.loads(started.data["payload"]) == {
        "tool_call_id": "turn-1-call-0",
        "tool_name": "report",
        "task_id": tool_call["task_id"],
    }


async def test_event_frames_show_the_new_attempt_after_a_worker_killed_during_run_model(
    harness: ScriptedAgentHarness,
) -> None:
    worker = await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "stall model-gate")
    reading = asyncio.create_task(
        _read_frames_until(
            await stream_agent_event_frames(
                harness.stack.client, harness.flow, session_id, poll_timeout=POLL_TIMEOUT
            ),
            lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
        )
    )
    gate = harness.gate("model-gate")
    await gate.wait_until_reached()
    await wait_until("the first attempt's text", lambda: _has_text_delta(harness, session_id))

    worker.kill()
    gate.release()
    await harness.stack.start_worker()
    events = await reading

    deltas = [event.data for event in events if event.data["type"] == AgentEventType.TEXT_DELTA]
    assert [(delta["attempt"], json.loads(delta["payload"])["text"]) for delta in deltas] == [
        (1, "thinking before model-gate"),
        (2, "thinking before model-gate"),
    ]
    assert deltas[0]["step_execution_id"] == deltas[1]["step_execution_id"]
    assert deltas[0]["step_execution_id"].startswith("RunModel-")
    assert events[-1].data["attempt"] == 2
    assert events[-1].data["step_execution_id"] == deltas[1]["step_execution_id"]


async def test_snapshot_json_and_event_frames_carry_an_approval_round_trip(
    harness: ScriptedAgentHarness,
) -> None:
    await harness.stack.start_worker()
    client = harness.stack.client
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "launch"}')
    interrupt = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(iter(snapshot.pending_interrupts), None),
        description="a pending approval",
    )

    opening = await read_agent_event_stream_snapshot(client, harness.flow, session_id)
    opening_json = opening.to_json()
    assert [
        (pending["interrupt_id"], pending["kind"], pending["tool_name"])
        for pending in opening_json["snapshot"]["pending_interrupts"]
    ] == [(interrupt.interrupt_id, "tool_approval", "publish")]
    assert [
        (call["tool_name"], call["effect"], call["status"])
        for call in opening_json["snapshot"]["tool_calls"]
    ] == [("publish", "non_idempotent_write", "awaiting_approval")]
    replayed = await _read_frames_until(
        await stream_agent_event_frames(
            client,
            harness.flow,
            session_id,
            resume_token=opening.resume_token,
            poll_timeout=POLL_TIMEOUT,
        ),
        lambda data: data["type"] == AgentEventType.INTERRUPT_RAISED,
    )
    assert [event.data["type"] for event in replayed] == [
        AgentEventType.TURN_STARTED,
        AgentEventType.TOOL_CALL_DEFERRED,
        AgentEventType.INTERRUPT_RAISED,
    ]
    assert json.loads(replayed[-1].data["payload"])["interrupt_id"] == interrupt.interrupt_id

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    rest = await _read_frames_until(
        await stream_agent_event_frames(
            client,
            harness.flow,
            session_id,
            resume_token=replayed[-1].id,
            poll_timeout=POLL_TIMEOUT,
        ),
        lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
    )
    payloads = {
        event.data["type"]: json.loads(event.data["payload"])
        for event in rest
        if event.data["type"]
        in (AgentEventType.INTERRUPT_RESOLVED, AgentEventType.TOOL_CALL_FINISHED)
    }
    assert payloads[AgentEventType.INTERRUPT_RESOLVED] == {
        "answered": False,
        "approved": True,
        "cancellation_reason": None,
        "interrupt_id": interrupt.interrupt_id,
        "kind": "tool_approval",
        "rejection_message": None,
    }
    assert payloads[AgentEventType.TOOL_CALL_FINISHED]["status"] == "succeeded"
    assert harness.invocations.count("publish") == 1
    # turn_completed reaches the Stream before the turn's commit.
    await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: snapshot.state is not None and snapshot.state.turn_count == 1,
        description="the committed turn",
    )
    closing = await read_agent_event_stream_snapshot(client, harness.flow, session_id)
    assert closing.to_json()["snapshot"]["messages"][-1]["text"] == "publish: published launch"
    assert closing.resume_token == rest[-1].id


async def test_sync_snapshot_and_event_frames_serve_wsgi_frameworks(
    harness: ScriptedAgentHarness,
    tmp_path: Path,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "say hi")
    await harness.wait_for_turns(session_id, 1)
    blob_cache = open_blob_cache(
        BlobCacheConfig(str(tmp_path / "sync-client-cache"), TEST_BLOB_CACHE_BYTES)
    )
    client = Client(
        Registry([harness.flow], allow_async_handlers=True),
        blob_cache,
        ClientOptions(server_address=harness.stack.engine.address),
    )
    try:
        opening = await asyncio.to_thread(
            read_agent_event_stream_snapshot_sync, client, harness.flow, session_id
        )
        frames = await asyncio.to_thread(
            stream_agent_event_frames_sync,
            client,
            harness.flow,
            session_id,
            poll_timeout=POLL_TIMEOUT,
        )
        events = await asyncio.to_thread(
            _read_sync_frames_until,
            frames,
            lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
        )
    finally:
        client.close()
        blob_cache.close()

    expected = await _retained_messages_after(harness, session_id, "")
    assert [event.id for event in events] == [message.resume_token for message in expected]
    assert opening.snapshot.state is not None
    assert opening.snapshot.state.turn_count == 1
    assert opening.resume_token == expected[-1].resume_token


async def test_a_resume_token_of_another_session_is_rejected_before_the_first_frame(
    harness: ScriptedAgentHarness,
    tmp_path: Path,
) -> None:
    await harness.stack.start_worker()
    client = harness.stack.client
    other_session_id = harness.new_session_id()
    await harness.sessions.start_session(other_session_id, "say elsewhere")
    await harness.wait_for_turns(other_session_id, 1)
    other_token = (
        await read_agent_event_stream_snapshot(client, harness.flow, other_session_id)
    ).resume_token
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, "say here")
    await harness.wait_for_turns(session_id, 1)

    try:
        await stream_agent_event_frames(client, harness.flow, session_id, resume_token=other_token)
    except InvalidAgentEventResumeTokenError as error:
        assert error.session_id == session_id
    else:
        raise AssertionError("a token of another session must be rejected")
    blob_cache = open_blob_cache(
        BlobCacheConfig(str(tmp_path / "sync-client-cache"), TEST_BLOB_CACHE_BYTES)
    )
    sync_client = Client(
        Registry([harness.flow], allow_async_handlers=True),
        blob_cache,
        ClientOptions(server_address=harness.stack.engine.address),
    )
    try:
        try:
            await asyncio.to_thread(
                stream_agent_event_frames_sync,
                sync_client,
                harness.flow,
                session_id,
                resume_token=other_token,
            )
        except InvalidAgentEventResumeTokenError:
            pass
        else:
            raise AssertionError("the synchronous variant must reject the token too")
    finally:
        sync_client.close()
        blob_cache.close()


async def test_snapshot_and_event_frames_work_with_the_stream_store_disabled(
    tmp_path: Path,
) -> None:
    config_path = tmp_path / "server-zd.yaml"
    config_path.write_text(
        "streamStore:\n  backend: disabled\ndev:\n  durabilityMode: processCrashSafe\n"
    )
    state_dir = tmp_path / "agent-state"
    state_dir.mkdir()
    flow = build_scripted_agent_flow(state_dir)
    async with AgentTestStack(
        tmp_path,
        [flow],
        WORKER_MODULE,
        worker_cwd=CORE_DIR,
        worker_env={STATE_DIR_ENVIRONMENT_VARIABLE: str(state_dir)},
        server_zd_config=config_path,
    ) as stack:
        await stack.start_worker()
        sessions = stack.sessions(flow)
        session_id = "disabled-stream-session"
        await sessions.start_session(session_id, "say quietly")
        await wait_for_agent_snapshot(
            sessions,
            session_id,
            lambda snapshot: snapshot.state is not None and snapshot.state.turn_count == 1,
            description="the finished turn",
        )

        opening = await read_agent_event_stream_snapshot(stack.client, flow, session_id)
        assert opening.resume_token == ""
        assert opening.to_json()["snapshot"]["messages"][-1]["text"] == "said: quietly"
        frames = await stream_agent_event_frames(
            stack.client, flow, session_id, poll_timeout=POLL_TIMEOUT
        )
        try:
            assert await anext(frames) == KEEP_ALIVE_FRAME
        finally:
            await frames.aclose()


def test_snapshot_json_leaves_out_the_fields_only_the_session_steps_use() -> None:
    snapshot = AgentSnapshot(
        state=AgentState(
            status=AgentSessionStatus.RUNNING_TOOLS,
            turn_count=1,
            active_turn_id="turn-2",
            next_message_sequence=4,
            interaction_mode=InteractionMode.EXECUTING,
        ),
        messages=[
            AgentMessage(
                sequence=3,
                turn_id="turn-2",
                role=MessageRole.USER,
                text="refund order 42",
                framework_item='{"instructions":"Never refund more than $50."}',
                created_at="2026-11-01T12:00:00.000Z",
            )
        ],
        pending_interrupts=[
            AgentInterrupt(
                interrupt_id="call-1-input-2",
                kind=InterruptKind.QUESTION,
                tool_call_id="call-1",
                tool_name="refund_order",
                arguments='{"order_id":"42"}',
                created_at="2026-11-01T12:00:01.000Z",
                question="Refund to the card?",
                choices=["yes", "no"],
                allows_free_text=False,
            )
        ],
        tool_calls=[
            AgentToolCall(
                tool_call_id="call-1",
                turn_id="turn-2",
                tool_name="refund_order",
                arguments='{"order_id":"42"}',
                effect=ToolEffect.IDEMPOTENT_WRITE,
                requires_approval=False,
                status=ToolCallStatus.AWAITING_ANSWER,
                tool_source_reference='{"server":"payments","tool":"refund_order"}',
                trace_context="00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
                input_continuation='{"refund_draft":"rf_1"}',
                input_answers=[
                    QuestionAnswer(
                        interrupt_id="call-1-input-1", question="Which order?", answer="42"
                    )
                ],
                input_question="Refund to the card?",
                input_choices=["yes", "no"],
                input_allows_free_text=False,
                runner_tool_state='{"writes":[]}',
            )
        ],
        usage=AgentUsage(model_calls=1, input_tokens=10, output_tokens=5),
        plan=AgentPlan(
            revision=2,
            status=PlanStatus.ACTIVE,
            tasks=[AgentPlanTask(content="Refund the order", status=PlanTaskStatus.IN_PROGRESS)],
            updated_at="2026-11-01T12:00:02.000Z",
        ),
        context_summary=ContextSummary(
            generation=1,
            first_sequence=1,
            last_sequence=2,
            text="The user asked to refund order 42.",
            created_at="2026-11-01T12:00:03.000Z",
        ),
        session_settings={"model": "gpt-5-mini"},
    )

    snapshot_json = agent_snapshot_to_json(snapshot)

    assert json.dumps(snapshot_json, separators=(",", ":")) == BROWSER_SNAPSHOT_JSON


async def test_snapshot_json_and_event_frames_carry_the_plan_through_an_executing_turn(
    plan_harness: ScriptedAgentHarness,
) -> None:
    await plan_harness.stack.start_worker()
    client = plan_harness.stack.client
    session_id = plan_harness.new_session_id()
    await plan_harness.sessions.start_session(session_id)
    assert await plan_harness.sessions.send_user_message(
        session_id, "plan stall ui-execution | finish up", plan_mode=True
    )
    await plan_harness.wait_for_turns(session_id, 1)
    assert await plan_harness.sessions.execute_plan(session_id, 1)
    gate = plan_harness.gate("ui-execution")
    await gate.wait_until_reached()

    opening = await read_agent_event_stream_snapshot(client, plan_harness.flow, session_id)
    opening_json = opening.to_json()
    assert json.loads(json.dumps(opening_json)) == opening_json
    assert opening_json["snapshot"]["state"]["interaction_mode"] == "executing"
    assert opening_json["snapshot"]["plan"] == {
        "revision": 1,
        "status": "active",
        "tasks": [
            {"content": "stall ui-execution", "status": "pending"},
            {"content": "finish up", "status": "pending"},
        ],
        "updated_at": opening_json["snapshot"]["plan"]["updated_at"],
    }
    reading = asyncio.create_task(
        _read_frames_until(
            await stream_agent_event_frames(
                client,
                plan_harness.flow,
                session_id,
                resume_token=opening.resume_token,
                poll_timeout=POLL_TIMEOUT,
            ),
            lambda data: data["type"] == AgentEventType.TURN_COMPLETED,
        )
    )
    gate.release()
    events = await reading

    assert events[0].data["type"] == AgentEventType.TURN_STARTED
    assert [
        (event.data["type"], json.loads(event.data["payload"]))
        for event in events
        if event.data["type"].startswith("plan_")
    ] == [
        (AgentEventType.PLAN_EXECUTION_STARTED, {"revision": 1}),
        (AgentEventType.PLAN_UPDATED, {"revision": 1, "status": "active", "task_count": 2}),
        (AgentEventType.PLAN_UPDATED, {"revision": 2, "status": "completed", "task_count": 2}),
    ]
    assert AgentEventType.INTERRUPT_RAISED not in [event.data["type"] for event in events]
    closing = await read_agent_event_stream_snapshot(client, plan_harness.flow, session_id)
    assert closing.to_json()["snapshot"]["plan"]["status"] == "completed"


def test_turn_numbers_accept_only_ascii_digits() -> None:
    assert _parse_turn_number("turn-12") == 12
    assert _parse_turn_number("turn-\u0661\u0662") is None
    assert _parse_turn_number("turn-") is None
    assert _parse_turn_number("step-3") is None


async def _read_frames_until(
    frames: AsyncGenerator[str, None],
    is_last_event: Callable[[dict[str, Any]], bool],
) -> list[ServerSentAgentEvent]:
    events: list[ServerSentAgentEvent] = []
    try:
        async for frame in frames:
            event = _parse_frame(frame)
            if event is None:
                continue
            events.append(event)
            if is_last_event(event.data):
                return events
    finally:
        await frames.aclose()
    raise AssertionError("the event stream ended early")


def _read_sync_frames_until(
    frames: Generator[str, None, None],
    is_last_event: Callable[[dict[str, Any]], bool],
) -> list[ServerSentAgentEvent]:
    events: list[ServerSentAgentEvent] = []
    try:
        for frame in frames:
            event = _parse_frame(frame)
            if event is None:
                continue
            events.append(event)
            if is_last_event(event.data):
                return events
    finally:
        frames.close()
    raise AssertionError("the event stream ended early")


def _parse_frame(frame: str) -> ServerSentAgentEvent | None:
    assert frame.endswith("\n\n")
    if frame == KEEP_ALIVE_FRAME:
        return None
    fields = dict(line.split(": ", 1) for line in frame.rstrip("\n").split("\n"))
    assert set(fields) == {"id", "data"}
    return ServerSentAgentEvent(fields["id"], json.loads(fields["data"]))


async def _retained_messages_after(
    harness: ScriptedAgentHarness,
    session_id: str,
    resume_token: str,
) -> list[StreamMessage[AgentEvent]]:
    page = await harness.stack.client.list_stream_messages(
        session_id, harness.flow.agent_events, 500
    )
    retained = list(reversed(page.messages))
    if resume_token == "":
        return retained
    start = next(
        index for index, message in enumerate(retained) if message.resume_token == resume_token
    )
    return retained[start + 1 :]


async def _has_text_delta(harness: ScriptedAgentHarness, session_id: str) -> bool:
    return any(
        event.type == AgentEventType.TEXT_DELTA for event in await harness.agent_events(session_id)
    )
