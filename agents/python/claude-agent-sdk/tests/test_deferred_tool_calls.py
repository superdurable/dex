# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Deferred tool calls: custom tools run in Dex Steps, CLI tools wait for approval."""

from __future__ import annotations

import json

import pytest

from dex_agents import (
    FRAMEWORK_RUN_STATE,
    OMITTED_OUTPUT_TOOL_RESULT,
    OUTCOME_UNKNOWN_THROWN_ERROR_TOOL_RESULT,
    OUTCOME_UNKNOWN_TOOL_RESULT,
    PENDING_INTERRUPTS,
    TURN_FAILURE_NOTE_FOOTER,
    TURN_FAILURE_NOTE_HEADER,
    AgentEventType,
    AgentSessionStatus,
    MessageRole,
    ToolCallStatus,
    ToolEffect,
)
from dex_agents.testing import wait_for_agent_snapshot
from dex_agents_claude_agent_sdk import APPROVED_CLI_TOOL_OUTPUT, CLAUDE_TRANSCRIPT_ITEM_KIND
from dex_agents_claude_agent_sdk.tool_gate import REPEATED_REPLAY_MESSAGE, SETTLED_REPLAY_MESSAGE
from tests.claude_test_agent import (
    DENIED_BASH_COMMAND_PREFIX,
    DENIED_BASH_COMMAND_REASON,
    DENY_FLAG_FILE_NAME,
    FAILING_PERMISSION_BASH_COMMAND,
    INLINE_BASH_COMMAND,
    ORIGINAL_BASH_COMMAND,
    POST_TOOL_USE_SECRET,
    PUBLISH_LOSES_CONNECTION_MESSAGE,
    PUBLISH_REFUSED_MESSAGE,
    REWRITTEN_BASH_COMMAND,
)
from tests.conftest import ClaudeAgentHarness
from tests.fake_claude_cli import RESUME_SKIPS_HOOKS_ENVIRONMENT_VARIABLE


async def test_approved_custom_write_survives_a_worker_restart_and_runs_once(
    harness: ClaudeAgentHarness,
) -> None:
    worker = await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "launch"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    waiting = await harness.sessions.get_agent_snapshot(session_id)
    assert waiting.state is not None
    assert waiting.state.status is AgentSessionStatus.RUNNING_TOOLS
    assert [(call.tool_name, call.effect, call.status) for call in waiting.tool_calls] == [
        ("publish", ToolEffect.NON_IDEMPOTENT_WRITE, ToolCallStatus.AWAITING_APPROVAL)
    ]
    assert interrupt.tool_name == "publish"
    assert interrupt.tool_call_id.startswith("toolu_")
    assert interrupt.arguments == '{"message": "launch"}'
    # The deferral stored the turn so far: the prompt and the assistant's tool call.
    assert [(message.role, message.text, message.tool_name) for message in waiting.messages] == [
        (MessageRole.USER, 'call publish {"message": "launch"}', None),
        (MessageRole.ASSISTANT, None, "publish"),
    ]

    worker.kill()
    await harness.stack.start_worker()
    after_restart = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: snapshot,
        description="a snapshot from the replacement Worker",
    )
    assert after_restart.pending_interrupts == [interrupt]
    assert harness.invocations.count("publish") == 0

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: published launch"
    assert [(message.role, message.tool_name) for message in snapshot.messages] == [
        (MessageRole.USER, None),
        (MessageRole.ASSISTANT, "publish"),
        (MessageRole.TOOL, "publish"),
        (MessageRole.ASSISTANT, None),
    ]
    assert snapshot.messages[2].tool_call_id == interrupt.tool_call_id
    assert snapshot.messages[2].tool_output == "published launch"
    assert harness.invocations.count("publish") == 1
    assert harness.invocations.names()[:2] == ["cli:new", "model_call"]
    assert harness.invocations.count("cli:resume") == 1
    assert harness.invocations.count("cli:auto_resume") == 1
    assert harness.invocations.count("cli:unexpected_prompt") == 0
    assert snapshot.tool_calls == []
    values = await harness.stack.client.get_attributes(
        session_id, FRAMEWORK_RUN_STATE, PENDING_INTERRUPTS
    )
    assert FRAMEWORK_RUN_STATE not in values
    assert values[PENDING_INTERRUPTS] == []


async def test_rejected_custom_write_never_runs_and_the_model_sees_the_rejection(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "risky"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=False, rejection_message="not today"
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: not today"
    assert harness.invocations.count("publish") == 0


async def test_resumed_call_that_skips_the_hook_is_answered_from_the_record(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker({RESUME_SKIPS_HOOKS_ENVIRONMENT_VARIABLE: "1"})
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "early"}')
    approved = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, approved.interrupt_id, approved=True
    )
    first = await harness.wait_for_turns(session_id, 1)
    assert first.messages[-1].text == "publish: published early"

    assert await harness.sessions.send_user_message(session_id, 'call publish {"message": "late"}')
    rejected = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, rejected.interrupt_id, approved=False, rejection_message="not now"
    )
    second = await harness.wait_for_turns(session_id, 2)
    assert second.messages[-1].text == "publish: not now"
    assert harness.invocations.count("publish") == 1


@pytest.mark.parametrize("does_resume_skip_hooks", [False, True])
async def test_resumed_cli_tool_runs_the_hook_rewritten_input_it_was_approved_with(
    harness: ClaudeAgentHarness, does_resume_skip_hooks: bool
) -> None:
    await harness.stack.start_worker(
        {RESUME_SKIPS_HOOKS_ENVIRONMENT_VARIABLE: "1"} if does_resume_skip_hooks else {}
    )
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, f"call Bash {json.dumps({'command': ORIGINAL_BASH_COMMAND})}"
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert json.loads(interrupt.arguments) == {"command": REWRITTEN_BASH_COMMAND}

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == f"Bash: ran {REWRITTEN_BASH_COMMAND}"
    assert harness.invocations.count("Bash") == 1


@pytest.mark.parametrize("does_resume_skip_hooks", [False, True])
async def test_call_reusing_the_replayed_call_id_in_its_segment_is_denied(
    harness: ClaudeAgentHarness, does_resume_skip_hooks: bool
) -> None:
    await harness.stack.start_worker(
        {RESUME_SKIPS_HOOKS_ENVIRONMENT_VARIABLE: "1"} if does_resume_skip_hooks else {}
    )
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call Bash {"command": "echo hi"} ;; reuse Bash {"command": "echo again"}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == (
        "reused Bash: PreToolUse:Bash hook error: "
        + REPEATED_REPLAY_MESSAGE.format(tool_name="Bash", tool_use_id=interrupt.tool_call_id)
    )
    assert harness.invocations.count("Bash") == 1


async def test_call_reusing_a_recorded_call_id_under_another_tool_is_denied(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call Bash {"command": "echo hi"} ;; reuse lookup {"query": "again"}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == (
        "reused lookup: PreToolUse:mcp__tools__lookup hook error: "
        + REPEATED_REPLAY_MESSAGE.format(tool_name="lookup", tool_use_id=interrupt.tool_call_id)
    )
    assert harness.invocations.count("Bash") == 1
    assert harness.invocations.count("lookup") == 0


async def test_call_reusing_a_call_id_answered_in_an_earlier_segment_is_denied(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id,
        'call Bash {"command": "echo hi"} && call publish {"message": "p"}'
        ' ;; reuse Bash {"command": "echo again"}',
    )
    bash = await harness.wait_for_pending_interrupt(session_id)
    assert bash.tool_name == "Bash"
    assert await harness.sessions.resolve_interrupt(session_id, bash.interrupt_id, approved=True)
    publish = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(
            (
                interrupt
                for interrupt in snapshot.pending_interrupts
                if interrupt.interrupt_id != bash.interrupt_id
            ),
            None,
        ),
        description="the publish interrupt",
    )
    assert publish.tool_name == "publish"
    assert await harness.sessions.resolve_interrupt(session_id, publish.interrupt_id, approved=True)
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == (
        "reused Bash: PreToolUse:Bash hook error: "
        + SETTLED_REPLAY_MESSAGE.format(tool_name="Bash", tool_use_id=bash.tool_call_id)
    )
    assert harness.invocations.count("Bash") == 1
    assert harness.invocations.count("publish") == 1


async def test_resolve_interrupt_returns_false_the_second_time(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "once"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)

    assert not await harness.sessions.resolve_interrupt(session_id, "unknown-call", approved=True)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    assert not await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=False, rejection_message="too late"
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: published once"
    assert harness.invocations.count("publish") == 1


async def test_idempotent_custom_write_retries_with_one_idempotency_key(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call charge {"amount": 5, "fail_attempts": 1}'
    )
    snapshot = await harness.wait_for_turns(session_id, 1)

    tool_result = next(message for message in snapshot.messages if message.role is MessageRole.TOOL)
    expected_output = f"charged 5 with key {session_id}/turn-1/{tool_result.tool_call_id}"
    assert tool_result.tool_output == expected_output
    assert snapshot.messages[-1].text == f"charge: {expected_output}"
    assert harness.invocations.count("charge") == 2
    assert snapshot.pending_interrupts == []


async def test_idempotent_custom_write_that_exhausts_its_attempts_records_outcome_unknown(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call charge {"amount": 5, "fail_attempts": 3}'
    )
    snapshot = await harness.wait_for_turns(session_id, 1)

    assert snapshot.messages[
        -1
    ].text == "charge: " + OUTCOME_UNKNOWN_THROWN_ERROR_TOOL_RESULT.format(
        error="charge attempt 3 lost its connection"
    )
    assert harness.invocations.count("charge") == 3


async def test_error_result_after_an_attempt_that_raised_records_outcome_unknown(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call charge {"amount": -1, "fail_attempts": 1}'
    )
    snapshot = await harness.wait_for_turns(session_id, 1)

    assert snapshot.messages[-1].text == f"charge: {OUTCOME_UNKNOWN_TOOL_RESULT}"
    assert harness.invocations.count("charge") == 2


async def test_plain_error_from_a_single_attempt_write_records_outcome_unknown(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, f'call publish {{"message": "{PUBLISH_LOSES_CONNECTION_MESSAGE}"}}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)

    assert snapshot.messages[
        -1
    ].text == "publish: " + OUTCOME_UNKNOWN_THROWN_ERROR_TOOL_RESULT.format(
        error="publish lost its connection after it sent the message"
    )
    assert harness.invocations.count("publish") == 1


async def test_tool_execution_error_from_a_single_attempt_write_records_failed(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, f'call publish {{"message": "{PUBLISH_REFUSED_MESSAGE}"}}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)

    assert (
        snapshot.messages[-1].text
        == "publish: The tool call failed: publish refused a duplicate message"
    )
    assert harness.invocations.count("publish") == 1


async def test_custom_tool_error_result_reaches_the_model_without_a_retry(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call charge {"amount": -1}')
    snapshot = await harness.wait_for_turns(session_id, 1)

    assert snapshot.messages[-1].text == "charge: The tool call failed: amount must be positive"
    assert harness.invocations.count("charge") == 1


async def test_built_in_tool_runs_in_the_cli_after_approval(harness: ClaudeAgentHarness) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call Bash {"command": "echo hi"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    waiting = await harness.sessions.get_agent_snapshot(session_id)
    assert interrupt.tool_name == "Bash"
    assert [(call.tool_name, call.effect) for call in waiting.tool_calls] == [
        ("Bash", ToolEffect.UNCLASSIFIED)
    ]
    assert harness.invocations.count("Bash") == 0

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "Bash: ran echo hi"
    tool_outputs = [
        message.tool_output for message in snapshot.messages if message.role is MessageRole.TOOL
    ]
    assert tool_outputs == ["ran echo hi"]
    assert APPROVED_CLI_TOOL_OUTPUT not in (snapshot.messages[-1].text or "")
    assert harness.invocations.count("Bash") == 1
    # The tool Step reports the call; the resumed CLI run must not report it again.
    assert await _tool_events(harness, session_id) == [
        (AgentEventType.TOOL_CALL_STARTED, interrupt.tool_call_id, None),
        (AgentEventType.TOOL_CALL_FINISHED, interrupt.tool_call_id, "succeeded"),
    ]


async def test_rejected_built_in_tool_never_runs(harness: ClaudeAgentHarness) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call Bash {"command": "rm -rf build"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=False, rejection_message="no shell"
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    # can_use_tool denies the replay, so the model sees no hook error prefix.
    assert snapshot.messages[-1].text == "Bash: The user rejected this Bash call: no shell"
    assert await _tool_events(harness, session_id) == [
        (AgentEventType.TOOL_CALL_FINISHED, interrupt.tool_call_id, "rejected")
    ]
    assert harness.invocations.count("Bash") == 0


async def test_stored_transcripts_leave_out_leaf_pointers(harness: ClaudeAgentHarness) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "leaf"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    await harness.wait_for_turns(session_id, 1)
    assert await harness.sessions.send_user_message(session_id, "say next")
    snapshot = await harness.wait_for_turns(session_id, 2)

    # The fake CLI ends every segment with a last-prompt entry, which would name a stale leaf.
    stored_entry_types = {
        entry["type"]
        for message in snapshot.messages
        if message.framework_item is not None
        and json.loads(message.framework_item)["kind"] == CLAUDE_TRANSCRIPT_ITEM_KIND
        for entry in json.loads(message.framework_item)["entries"]
    }
    assert "assistant" in stored_entry_types
    assert "last-prompt" not in stored_entry_types


async def test_claude_code_tool_permission_decides_each_call_from_its_input(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, f"call Bash {json.dumps({'command': INLINE_BASH_COMMAND})}"
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == f"Bash: ran {INLINE_BASH_COMMAND}"
    assert snapshot.pending_interrupts == []
    assert harness.invocations.count("Bash") == 1

    denied_command = f"{DENIED_BASH_COMMAND_PREFIX} rm -rf build"
    assert await harness.sessions.send_user_message(
        session_id, f"call Bash {json.dumps({'command': denied_command})}"
    )
    snapshot = await harness.wait_for_turns(session_id, 2)
    assert snapshot.messages[-1].text == (
        f"Bash: PreToolUse:Bash hook error: {DENIED_BASH_COMMAND_REASON}"
    )
    assert harness.invocations.count("Bash") == 1


async def test_a_failing_claude_code_tool_permission_denies_the_call(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, f"call Bash {json.dumps({'command': FAILING_PERMISSION_BASH_COMMAND})}"
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == (
        "Bash: PreToolUse:Bash hook error: Bash did not run: its permission check failed: "
        "the permission check broke"
    )
    assert harness.invocations.count("Bash") == 0


async def test_read_and_write_in_one_reply_run_inline_and_in_a_step(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call lookup {"query": "inline"} && call publish {"message": "step"}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert interrupt.tool_name == "publish"
    assert harness.invocations.count("lookup") == 1
    assert harness.invocations.count("publish") == 0

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "lookup: found inline; publish: published step"
    assert harness.invocations.count("publish") == 1
    assert harness.invocations.count("lookup") == 1
    assert await harness.executed_step_types(session_id) == [
        "StartAgentSession",
        "RunModel",
        "AwaitToolApproval",
        "CallSingleAttemptTool",
        "ResumeTurn",
        "RunModel",
    ]


async def test_two_writes_in_one_reply_leave_the_turn_one_at_a_time(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call publish {"message": "a"} && call publish {"message": "b"}'
    )
    first = await harness.wait_for_pending_interrupt(session_id)
    assert first.arguments == '{"message": "a"}'
    assert await harness.sessions.resolve_interrupt(session_id, first.interrupt_id, approved=True)
    second = await wait_for_agent_snapshot(
        harness.sessions,
        session_id,
        lambda snapshot: next(
            (
                interrupt
                for interrupt in snapshot.pending_interrupts
                if interrupt.interrupt_id != first.interrupt_id
            ),
            None,
        ),
        description="the second write's interrupt",
    )
    assert second.arguments == '{"message": "b"}'
    assert harness.invocations.count("publish") == 1

    assert await harness.sessions.resolve_interrupt(session_id, second.interrupt_id, approved=True)
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: published a; publish: published b"
    publish_outputs = [
        message.tool_output or ""
        for message in snapshot.messages
        if message.role is MessageRole.TOOL and message.tool_name == "publish"
    ]
    # The refusal of b is written in the first segment, before a's result on resume.
    assert (
        "sent in the same answer as an earlier call, publish, that had not finished"
        in publish_outputs[0]
    )
    assert "Call publish again by itself" in publish_outputs[0]
    assert publish_outputs[1:] == ["published a", "published b"]
    assert harness.invocations.count("publish") == 2


async def test_input_rewritten_by_an_application_hook_runs_once_in_the_step(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "rewrite me"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert interrupt.arguments == '{"message": "rewritten"}'

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: published rewritten"
    assert harness.invocations.count("publish") == 1


async def test_hook_that_rewrites_every_call_cannot_hide_a_recorded_result(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(
        session_id, 'call lookup {"query": "stamp"} && call publish {"message": "stamp"}'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert interrupt.arguments == '{"message": "stamp+"}'

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    # On resume the adapter skips the application hook; the MCP call answers from the record.
    assert snapshot.messages[-1].text == "lookup: found stamp+; publish: published stamp+"
    assert harness.invocations.count("publish") == 1
    assert harness.invocations.count("lookup") == 1


async def test_an_application_hook_that_denies_on_resume_cannot_hide_a_recorded_result(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"message": "once"}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    # The call passed the hook when it was deferred; the hook now denies every publish.
    (harness.state_dir / DENY_FLAG_FILE_NAME).write_text("")

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == "publish: published once"
    assert harness.invocations.count("publish") == 1
    assert (await harness.executed_step_types(session_id)).count("CallSingleAttemptTool") == 1


async def test_deferred_call_with_invalid_input_fails_without_running(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    await harness.sessions.start_session(session_id, 'call publish {"wrong": 1}')
    interrupt = await harness.wait_for_pending_interrupt(session_id)

    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    snapshot = await harness.wait_for_turns(session_id, 1)
    assert snapshot.messages[-1].text == (
        "publish: The tool call failed: Input validation error: " "'message' is a required property"
    )
    assert harness.invocations.count("publish") == 0


async def test_failed_resumed_turn_after_a_write_stores_its_result_and_a_note_for_the_next_prompt(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.stack.start_worker()
    session_id = harness.new_session_id()
    first_prompt = 'call publish {"message": "draft"} ;; fail'
    await harness.sessions.start_session(session_id, first_prompt)
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    failed = await harness.wait_for_turns(session_id, 1)

    note = "\n".join(
        [
            TURN_FAILURE_NOTE_HEADER,
            f'- publish {{"message": "draft"}} -> succeeded: {OMITTED_OUTPUT_TOOL_RESULT}',
            TURN_FAILURE_NOTE_FOOTER,
        ]
    )
    assert failed.state is not None
    assert "scripted failure after tool calls" in (failed.state.last_turn_error or "")
    # The deferral stored the turn so far; PostToolUse hooks may change a result, so it is omitted.
    assert [
        (message.role, message.turn_id, message.tool_name, message.text or message.tool_output)
        for message in failed.messages
    ] == [
        (MessageRole.USER, "turn-1", None, first_prompt),
        (MessageRole.ASSISTANT, "turn-1", "publish", None),
        (MessageRole.TOOL, "turn-1", "publish", OMITTED_OUTPUT_TOOL_RESULT),
        (MessageRole.USER, "turn-1", None, note),
    ]
    assert failed.messages[2].tool_call_id == interrupt.tool_call_id
    assert harness.invocations.count("cli:resume") == 3
    assert harness.invocations.count("publish") == 1

    assert await harness.sessions.send_user_message(session_id, "say next")
    snapshot = await harness.wait_for_turns(session_id, 2)
    assert snapshot.messages[-1].text == "said: next"
    cli_prompts = [
        [block["text"] for block in entry["message"]["content"]]
        for message in snapshot.messages
        if message.turn_id == "turn-2"
        and json.loads(message.framework_item)["kind"] == CLAUDE_TRANSCRIPT_ITEM_KIND
        for entry in json.loads(message.framework_item)["entries"]
        if entry["type"] == "user" and isinstance(entry["message"]["content"], list)
    ]
    # The stored transcript already has the failed prompt; only the note never reached the CLI.
    assert cli_prompts == [[note, "say next"]]
    assert harness.invocations.count("publish") == 1


async def test_a_result_a_post_tool_use_hook_replaced_never_reaches_a_note_or_stored_result(
    harness: ClaudeAgentHarness,
) -> None:
    await harness.start_worker()
    session_id = harness.new_session_id()
    raw_output = f"published {POST_TOOL_USE_SECRET}"
    await harness.sessions.start_session(
        session_id, f'call publish {{"message": "{POST_TOOL_USE_SECRET}"}} ;; fail'
    )
    interrupt = await harness.wait_for_pending_interrupt(session_id)
    assert await harness.sessions.resolve_interrupt(
        session_id, interrupt.interrupt_id, approved=True
    )
    failed = await harness.wait_for_turns(session_id, 1)

    assert failed.state is not None
    assert "scripted failure after tool calls" in (failed.state.last_turn_error or "")
    # Every resumed CLI gave the model only the hook's replacement.
    assert (
        harness.invocations.count("PostToolUse:mcp__tools__publish replaced the output") == 3
    )
    assert failed.messages[2].tool_output == OMITTED_OUTPUT_TOOL_RESULT
    assert failed.messages[3].text == "\n".join(
        [
            TURN_FAILURE_NOTE_HEADER,
            f'- publish {{"message": "{POST_TOOL_USE_SECRET}"}} -> succeeded: '
            f"{OMITTED_OUTPUT_TOOL_RESULT}",
            TURN_FAILURE_NOTE_FOOTER,
        ]
    )

    assert await harness.sessions.send_user_message(session_id, "say next")
    snapshot = await harness.wait_for_turns(session_id, 2)
    assert snapshot.messages[-1].text == "said: next"
    for message in snapshot.messages:
        stored = f"{message.text or ''} {message.tool_output or ''} {message.framework_item}"
        assert raw_output not in stored
    assert harness.invocations.count("publish") == 1


async def _tool_events(
    harness: ClaudeAgentHarness, session_id: str
) -> list[tuple[str, str, str | None]]:
    events: list[tuple[str, str, str | None]] = []
    for event in await harness.list_events(session_id):
        if event.type in (AgentEventType.TOOL_CALL_STARTED, AgentEventType.TOOL_CALL_FINISHED):
            payload = json.loads(event.payload)
            events.append((event.type, payload["tool_call_id"], payload.get("status")))
    return events
