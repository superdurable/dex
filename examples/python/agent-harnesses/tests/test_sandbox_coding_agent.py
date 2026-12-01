# Copyright (c) 2022-2026 Super Durable, Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""The sandbox coding agent on a real Dex server, with in-memory sandboxes.

Each session's tool calls share the sandbox named after its Flow ID, and
another session gets its own. A non-zero exit code reaches the model as a
result. A background command reports running, then finished. A cancelled
run_command kills its command in the sandbox.
"""

from __future__ import annotations

import asyncio
import json
import os
import uuid
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio
from dex_agents import AgentInterrupt, AgentSessionClient, ToolExecutionError
from dex_agents.builtin_loop import ToolCallContext
from dex_agents.events import AgentEventWriter

from agent_harness_examples.demo_model_script import DEMO_REPLY_PREFIX
from agent_harness_examples.quick_start.session import QuickStartApp, run_turn
from agent_harness_examples.sandbox_coding_agent import (
    build_demo_model,
    build_sandbox_coding_agent_flow,
)
from agent_harness_examples.sandbox_tools import (
    COMMAND_OUTPUT_TAIL_LIMIT_BYTES,
    TRUNCATED_OUTPUT_PREFIX,
    WORKSPACE_DIR,
    build_sandbox_tools,
    command_tag,
    workspace_path,
)
from tests.in_memory_workspaces import InMemoryWorkspaces


@pytest.fixture(scope="module")
def workspaces() -> InMemoryWorkspaces:
    return InMemoryWorkspaces()


@pytest_asyncio.fixture(scope="module", loop_scope="session")
async def sessions(
    workspaces: InMemoryWorkspaces, tmp_path_factory: pytest.TempPathFactory
) -> AsyncIterator[AgentSessionClient]:
    server_address = os.environ.get("DEX_FLOW_SERVICE_ADDRESS", "127.0.0.1:8801")
    app = QuickStartApp(
        build_sandbox_coding_agent_flow(workspaces, build_demo_model()),
        server_address,
        tmp_path_factory.mktemp("sandbox-coding-agent-cache"),
    )
    try:
        if not await _is_server_ready(app):
            message = f"no Dex server at {server_address}; set DEX_FLOW_SERVICE_ADDRESS"
            if os.environ.get("DEX_EXAMPLES_ALLOW_SKIP") == "1":
                pytest.skip(message)
            pytest.fail(message)
        await app.start_worker()
        yield app.sessions
    finally:
        await app.close()


async def test_tools_share_one_sandbox_per_session(
    sessions: AgentSessionClient, workspaces: InMemoryWorkspaces
) -> None:
    first_session = await _start_session(sessions)
    written = await _call_tool(
        sessions, first_session, "write_file", {"path": "notes/plan.md", "content": "step 1"}
    )
    assert written == {"path": "notes/plan.md", "size_bytes": 6}
    read = await _call_tool(sessions, first_session, "read_file", {"path": "notes/plan.md"})
    assert read["content"] == "step 1"
    assert read["truncated"] is False

    second_session = await _start_session(sessions)
    listing = await _call_tool(sessions, second_session, "list_files", {"path": "."})
    assert listing == {"path": ".", "entries": []}

    assert workspaces.open_calls.count(first_session) == 2
    assert workspaces.open_calls.count(second_session) == 1
    assert workspaces.workspaces[first_session].files == {f"{WORKSPACE_DIR}/notes/plan.md": "step 1"}
    assert workspaces.workspaces[second_session].files == {}


async def test_run_command_returns_a_non_zero_exit_code_as_its_result(
    sessions: AgentSessionClient,
) -> None:
    session_id = await _start_session(sessions)

    result = await _call_tool(sessions, session_id, "run_command", {"command": "exit 3"})

    assert result == {"exit_code": 3, "timed_out": False, "stdout": "", "stderr": "exited with exit 3"}


async def test_background_command_reports_running_then_finished(
    sessions: AgentSessionClient, workspaces: InMemoryWorkspaces
) -> None:
    session_id = await _start_session(sessions)
    started = await _call_tool(sessions, session_id, "start_command", {"command": "make test"})
    command_id = str(started["command_id"])

    running = await _call_tool(sessions, session_id, "read_command_output", {"command_id": command_id})
    assert running == {
        "command_id": command_id,
        "running": True,
        "exit_code": None,
        "output_tail": "started make test\n",
    }

    workspaces.workspaces[session_id].finish_command(command_id, 0, "all tests passed\n")
    finished = await _call_tool(sessions, session_id, "read_command_output", {"command_id": command_id})
    assert finished["running"] is False
    assert finished["exit_code"] == 0
    assert finished["output_tail"] == "started make test\nall tests passed\n"


async def test_long_background_output_keeps_its_end(
    sessions: AgentSessionClient, workspaces: InMemoryWorkspaces
) -> None:
    session_id = await _start_session(sessions)
    started = await _call_tool(sessions, session_id, "start_command", {"command": "make build"})
    command_id = str(started["command_id"])
    workspaces.workspaces[session_id].finish_command(command_id, 0, "x" * COMMAND_OUTPUT_TAIL_LIMIT_BYTES + "done\n")

    finished = await _call_tool(sessions, session_id, "read_command_output", {"command_id": command_id})

    output_tail = str(finished["output_tail"])
    assert output_tail.startswith(TRUNCATED_OUTPUT_PREFIX)
    assert output_tail.endswith("done\n")
    assert len(output_tail) == len(TRUNCATED_OUTPUT_PREFIX) + COMMAND_OUTPUT_TAIL_LIMIT_BYTES


async def test_cancelled_run_command_kills_its_command() -> None:
    # Unit-level: the session cannot be made to cancel a running tool call on demand.
    workspaces = InMemoryWorkspaces()
    run_command = next(tool for tool in build_sandbox_tools(workspaces) if tool.name == "run_command")
    context = _tool_call_context("sandbox-cancel-test")
    call = asyncio.create_task(run_command.invoke(json.dumps({"command": "block"}), context))
    await asyncio.wait_for(_workspace_started_command(workspaces, "sandbox-cancel-test"), timeout=10)

    call.cancel()

    with pytest.raises(asyncio.CancelledError):
        await call
    assert workspaces.workspaces["sandbox-cancel-test"].killed_tags == [command_tag(context)]


async def _call_tool(
    sessions: AgentSessionClient, session_id: str, tool_name: str, arguments: dict[str, str]
) -> dict[str, object]:
    replies = await run_turn(
        sessions, session_id, f"/tool {tool_name} {json.dumps(arguments)}", _refuse_approval
    )
    assert replies[-1].startswith(DEMO_REPLY_PREFIX)
    result: dict[str, object] = json.loads(replies[-1].removeprefix(DEMO_REPLY_PREFIX))
    return result


async def _refuse_approval(interrupt: AgentInterrupt) -> bool:
    raise AssertionError(f"{interrupt.tool_name} asked for approval")


async def _start_session(sessions: AgentSessionClient) -> str:
    session_id = f"sandbox-coding-agent-test-{uuid.uuid4().hex}"
    await sessions.start_session(session_id)
    return session_id


async def _is_server_ready(app: QuickStartApp) -> bool:
    try:
        return await app.client.health_check()
    except Exception:
        return False


async def _workspace_started_command(workspaces: InMemoryWorkspaces, name: str) -> None:
    while name not in workspaces.workspaces:
        await asyncio.sleep(0)
    await workspaces.workspaces[name].run_command_started.wait()


def _tool_call_context(flow_id: str) -> ToolCallContext:
    async def heartbeat() -> None:
        return None

    return ToolCallContext(
        flow_id=flow_id,
        turn_id="turn-1",
        tool_call_id="call-1",
        idempotency_key=f"{flow_id}/turn-1/call-1",
        attempt=1,
        events=AgentEventWriter(lambda event: None, "turn-1", 1),
        heartbeat=heartbeat,
    )


def test_workspace_paths_stay_inside_the_workspace() -> None:
    assert workspace_path("src/app.py") == f"{WORKSPACE_DIR}/src/app.py"
    assert workspace_path(".") == WORKSPACE_DIR
    with pytest.raises(ToolExecutionError):
        workspace_path("../.ssh/id_rsa")
    with pytest.raises(ToolExecutionError):
        workspace_path(f"{WORKSPACE_DIR}/src/app.py")
