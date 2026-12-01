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

"""A coding agent on the built-in agent loop, with one Daytona sandbox per session.

    DAYTONA_API_KEY=... python -m agent_harness_examples.sandbox_coding_agent \\
        '/tool run_command {"command": "python3 --version"}'
    python -m agent_harness_examples.sandbox_coding_agent --session-id ID '/tool list_files {"path": "."}'

The agent runs on the local demo model, which needs no model key. A message
"/tool <name> <JSON arguments>" calls that tool once, then the model answers
with its result. Pass --session-id to send another turn to the same session,
which uses the same sandbox.
"""

from __future__ import annotations

import argparse
import asyncio
import uuid

from daytona import AsyncDaytona
from dex_agents import AgentInterrupt, AgentSessionFlow
from dex_agents.builtin_loop import (
    AgentDefinition,
    ModelClient,
    ModelRequest,
    ScriptedModelClient,
    ScriptedModelReply,
    ScriptedToolCall,
    builtin_agent_session_flow,
)

from agent_harness_examples.config import AgentHarnessExamplesConfig
from agent_harness_examples.daytona_workspaces import DaytonaWorkspaces
from agent_harness_examples.demo_model_script import DEMO_REPLY_PREFIX
from agent_harness_examples.quick_start.session import QuickStartApp, run_turn
from agent_harness_examples.sandbox_tools import SandboxWorkspaces, build_sandbox_tools

SANDBOX_CODING_AGENT_FLOW_TYPE = "SandboxCodingAgent"
SANDBOX_CODING_AGENT_INSTRUCTIONS = (
    "You are a coding agent. Work only inside your sandbox workspace: read and "
    "write files there, and run commands there. Use start_command for commands "
    "that take longer than a few minutes, then check them with read_command_output."
)
DEMO_USAGE_TEXT = DEMO_REPLY_PREFIX + 'send "/tool <name> <JSON arguments>", such as /tool list_files {"path": "."}.'


def build_sandbox_coding_agent_flow(
    workspaces: SandboxWorkspaces, model: ModelClient
) -> AgentSessionFlow:
    """Builds the session Flow; every tool call works in the sandbox named after the session's Flow ID."""
    definition = AgentDefinition(
        name="sandbox-coding-agent",
        instructions=SANDBOX_CODING_AGENT_INSTRUCTIONS,
        model=model,
        tools=build_sandbox_tools(workspaces),
    )
    return builtin_agent_session_flow(definition, flow_type=SANDBOX_CODING_AGENT_FLOW_TYPE)


def build_demo_model() -> ScriptedModelClient:
    """The local demo model: "/tool <name> <JSON>" calls that tool, then it answers with the result."""
    return ScriptedModelClient(reply_as_demo_model)


def reply_as_demo_model(request: ModelRequest) -> ScriptedModelReply:
    results = ScriptedModelClient.tool_results(request)
    if results:
        return ScriptedModelReply(text=DEMO_REPLY_PREFIX + " ".join(result.output for result in results))
    user_texts = ScriptedModelClient.user_texts(request)
    command, _, rest = (user_texts[-1] if user_texts else "").partition(" ")
    tool_name, _, arguments = rest.strip().partition(" ")
    if command != "/tool" or not tool_name:
        return ScriptedModelReply(text=DEMO_USAGE_TEXT)
    return ScriptedModelReply(
        tool_calls=[ScriptedToolCall(tool_name=tool_name, arguments=arguments.strip() or "{}")]
    )


async def refuse_approval(interrupt: AgentInterrupt) -> bool:
    # Every sandbox tool runs without approval, so no call should ask.
    return False


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("message", help="the user message, such as /tool run_command {...}")
    parser.add_argument("--session-id", help="send the message to this session instead of a new one")
    arguments = parser.parse_args()

    config = AgentHarnessExamplesConfig.from_env()
    async with AsyncDaytona() as daytona:
        flow = build_sandbox_coding_agent_flow(DaytonaWorkspaces(daytona.v2), build_demo_model())
        app = QuickStartApp(flow, config.server_address, config.blob_cache_dir)
        try:
            await app.start_worker()
            session_id = arguments.session_id
            if session_id is None:
                session_id = f"sandbox-coding-agent-{uuid.uuid4().hex[:8]}"
                await app.sessions.start_session(session_id)
            print(f"Session {session_id}; its sandbox has the same name.", flush=True)
            for reply in await run_turn(app.sessions, session_id, arguments.message, refuse_approval):
                print(f"Agent: {reply}", flush=True)
        finally:
            await app.close()


if __name__ == "__main__":
    asyncio.run(main())
