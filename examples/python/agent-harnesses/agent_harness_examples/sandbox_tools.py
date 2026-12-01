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

"""Six built-in loop tools that work in one sandbox per agent session.

Every tool call opens the sandbox named after the session's Flow ID, so all
calls of a session share its files, and another session gets its own sandbox.
The tools reach the sandbox through SandboxWorkspaces: DaytonaWorkspaces in
daytona_workspaces.py, or an in-memory fake in the tests.
"""

from __future__ import annotations

import asyncio
import hashlib
import posixpath
from dataclasses import dataclass
from typing import Annotated, Protocol

from dex_agents import ToolEffect, ToolExecutionError
from dex_agents.builtin_loop import FunctionTool, ToolCallContext, function_tool

WORKSPACE_DIR = "/home/daytona/workspace"
READ_FILE_LIMIT_BYTES = 64 * 1024
COMMAND_OUTPUT_LIMIT_BYTES = 32 * 1024
COMMAND_OUTPUT_TAIL_LIMIT_BYTES = 64 * 1024
TRUNCATED_OUTPUT_PREFIX = "[earlier output truncated]\n"
# Well under the tool Step's 2-hour method timeout.
RUN_COMMAND_TIMEOUT_SECONDS = 10 * 60
# A running command counts as activity, so a runaway one would keep the sandbox awake forever.
START_COMMAND_TIMEOUT_SECONDS = 4 * 60 * 60
WORKSPACE_PATH_DESCRIPTION = "Path relative to the workspace root."
COMMAND_DESCRIPTION = "A shell command, run with sh -c in the workspace root."


@dataclass(frozen=True)
class DirectoryEntry:
    name: str
    is_dir: bool
    size: int


@dataclass(frozen=True)
class CommandResult:
    """How a short command ended; exit_code is None when it timed out or a signal stopped it."""

    exit_code: int | None
    timed_out: bool
    stdout: str
    stderr: str


@dataclass(frozen=True)
class CommandStatus:
    """A background command: whether it still runs, its exit code once it ended, and its last output."""

    running: bool
    exit_code: int | None
    output_tail: str
    # Whether output before output_tail was left out.
    output_truncated: bool


class SandboxWorkspace(Protocol):
    """One session's sandbox. Paths are absolute paths under WORKSPACE_DIR."""

    async def read_file(self, path: str) -> bytes: ...

    async def list_directory(self, path: str) -> list[DirectoryEntry]: ...

    async def write_file(self, path: str, content: str) -> None:
        """Replaces the file's content, creating missing parent directories."""
        ...

    async def run_command(self, command: str, *, tag: str, timeout_seconds: int) -> CommandResult:
        """Runs the command in WORKSPACE_DIR, tagged with tag, and waits for it to end."""
        ...

    async def kill_commands(self, tag: str) -> None:
        """Kills every command started with tag, and every process those commands started."""
        ...

    async def start_command(self, command: str, *, timeout_seconds: int) -> str:
        """Starts the command in WORKSPACE_DIR in the background and returns its command ID."""
        ...

    async def read_command(self, command_id: str, *, tail_bytes: int) -> CommandStatus:
        """Returns the command's state and at most the last tail_bytes of its output."""
        ...


class SandboxWorkspaces(Protocol):
    async def open_workspace(self, flow_id: str) -> SandboxWorkspace:
        """Returns the running sandbox named flow_id, creating or starting it first."""
        ...


def build_sandbox_tools(workspaces: SandboxWorkspaces) -> list[FunctionTool]:
    """Returns read_file, list_files, write_file, run_command, start_command, and read_command_output."""

    @function_tool(effect=ToolEffect.READ)
    async def read_file(
        path: Annotated[str, WORKSPACE_PATH_DESCRIPTION],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """Read a UTF-8 text file in the workspace."""
        workspace = await workspaces.open_workspace(context.flow_id)
        content = await workspace.read_file(workspace_path(path))
        try:
            content.decode("utf-8")
        except UnicodeDecodeError as error:
            raise ToolExecutionError(f"{path} is not UTF-8 text") from error
        return {
            "path": path,
            # The cut can split a character; errors="ignore" drops its partial bytes.
            "content": content[:READ_FILE_LIMIT_BYTES].decode("utf-8", errors="ignore"),
            "truncated": len(content) > READ_FILE_LIMIT_BYTES,
            "size_bytes": len(content),
        }

    @function_tool(effect=ToolEffect.READ)
    async def list_files(
        path: Annotated[str, WORKSPACE_PATH_DESCRIPTION],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """List the entries of a directory in the workspace."""
        workspace = await workspaces.open_workspace(context.flow_id)
        entries = await workspace.list_directory(workspace_path(path))
        return {
            "path": path,
            "entries": [
                {"name": entry.name, "is_dir": entry.is_dir, "size_bytes": entry.size}
                for entry in entries
            ],
        }

    @function_tool(effect=ToolEffect.IDEMPOTENT_WRITE)
    async def write_file(
        path: Annotated[str, WORKSPACE_PATH_DESCRIPTION],
        content: Annotated[str, "The complete file content."],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """Write a whole UTF-8 text file in the workspace, replacing any content and creating missing parent directories."""
        workspace = await workspaces.open_workspace(context.flow_id)
        await workspace.write_file(workspace_path(path), content)
        return {"path": path, "size_bytes": len(content.encode("utf-8"))}

    # A command can do anything, so it runs at most once; this agent runs it without approval.
    @function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False)
    async def run_command(
        command: Annotated[str, COMMAND_DESCRIPTION],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """Run a shell command in the workspace, wait up to 10 minutes, and return its exit code and output."""
        workspace = await workspaces.open_workspace(context.flow_id)
        tag = command_tag(context)
        try:
            result = await workspace.run_command(
                command, tag=tag, timeout_seconds=RUN_COMMAND_TIMEOUT_SECONDS
            )
        except asyncio.CancelledError:
            # Dex cancelled this attempt; stop the command so it does not keep running unseen.
            await asyncio.shield(workspace.kill_commands(tag))
            raise
        # A non-zero exit code is a result for the model, not a tool error.
        return {
            "exit_code": result.exit_code,
            "timed_out": result.timed_out,
            "stdout": output_tail(result.stdout, COMMAND_OUTPUT_LIMIT_BYTES),
            "stderr": output_tail(result.stderr, COMMAND_OUTPUT_LIMIT_BYTES),
        }

    @function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=False)
    async def start_command(
        command: Annotated[str, COMMAND_DESCRIPTION],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """Start a long shell command in the background and return its command ID at once. The command stops after 4 hours."""
        workspace = await workspaces.open_workspace(context.flow_id)
        command_id = await workspace.start_command(
            command, timeout_seconds=START_COMMAND_TIMEOUT_SECONDS
        )
        return {"command_id": command_id}

    @function_tool(effect=ToolEffect.READ)
    async def read_command_output(
        command_id: Annotated[str, "The ID that start_command returned."],
        context: ToolCallContext,
    ) -> dict[str, object]:
        """Report whether a background command still runs, its exit code once it ends, and the end of its output."""
        workspace = await workspaces.open_workspace(context.flow_id)
        status = await workspace.read_command(
            command_id, tail_bytes=COMMAND_OUTPUT_TAIL_LIMIT_BYTES
        )
        prefix = TRUNCATED_OUTPUT_PREFIX if status.output_truncated else ""
        return {
            "command_id": command_id,
            "running": status.running,
            "exit_code": status.exit_code,
            "output_tail": prefix + status.output_tail,
        }

    return [read_file, list_files, write_file, run_command, start_command, read_command_output]


def workspace_path(path: str) -> str:
    """Returns the absolute sandbox path of a workspace-relative path.

    Raises:
        ToolExecutionError: If the path is absolute or leaves the workspace directory.
    """
    if posixpath.isabs(path):
        raise ToolExecutionError(f"{path} is absolute; give a path relative to the workspace root")
    resolved = posixpath.normpath(posixpath.join(WORKSPACE_DIR, path))
    if resolved != WORKSPACE_DIR and not resolved.startswith(WORKSPACE_DIR + "/"):
        raise ToolExecutionError(f"{path} is outside the workspace directory {WORKSPACE_DIR}")
    return resolved


def command_tag(context: ToolCallContext) -> str:
    """Returns a sandbox process tag that is the same on every attempt of one tool call."""
    digest = hashlib.sha256(context.idempotency_key.encode("utf-8")).hexdigest()
    return f"dex-{digest[:32]}"


def output_tail(text: str, limit_bytes: int) -> str:
    """Returns the last limit_bytes of text, prefixed with TRUNCATED_OUTPUT_PREFIX when earlier output was cut."""
    encoded = text.encode("utf-8")
    if len(encoded) <= limit_bytes:
        return text
    return TRUNCATED_OUTPUT_PREFIX + encoded[-limit_bytes:].decode("utf-8", errors="ignore")
