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

"""An in-memory SandboxWorkspaces for the sandbox tool tests, so no test needs a Daytona account.

A command "exit <code>" ends with that exit code; "block" waits until killed;
any other command prints itself and exits 0. A background command runs until
the test calls finish_command.
"""

from __future__ import annotations

import asyncio
import posixpath
import re
from dataclasses import dataclass, field

from dex_agents import ToolExecutionError

from agent_harness_examples.sandbox_tools import (
    CommandResult,
    CommandStatus,
    DirectoryEntry,
)

_EXIT_COMMAND = re.compile(r"exit (\d+)")


@dataclass
class _BackgroundCommand:
    command: str
    output: str = ""
    exit_code: int | None = None


@dataclass
class InMemoryWorkspace:
    name: str
    files: dict[str, str] = field(default_factory=dict)
    commands: dict[str, _BackgroundCommand] = field(default_factory=dict)
    # The tag of every kill_commands call.
    killed_tags: list[str] = field(default_factory=list)
    run_command_started: asyncio.Event = field(default_factory=asyncio.Event)

    async def read_file(self, path: str) -> bytes:
        if path not in self.files:
            raise ToolExecutionError(f"no file at {path}")
        return self.files[path].encode("utf-8")

    async def list_directory(self, path: str) -> list[DirectoryEntry]:
        names = {
            file_path[len(path) + 1 :].split("/")[0]
            for file_path in self.files
            if file_path.startswith(path + "/")
        }
        return [
            DirectoryEntry(name, posixpath.join(path, name) not in self.files, 0)
            for name in sorted(names)
        ]

    async def write_file(self, path: str, content: str) -> None:
        self.files[path] = content

    async def run_command(self, command: str, *, tag: str, timeout_seconds: int) -> CommandResult:
        self.run_command_started.set()
        if command == "block":
            await asyncio.Event().wait()
        if exit_match := _EXIT_COMMAND.fullmatch(command):
            return CommandResult(int(exit_match.group(1)), False, "", f"exited with {command}")
        return CommandResult(0, False, command + "\n", "")

    async def kill_commands(self, tag: str) -> None:
        self.killed_tags.append(tag)

    async def start_command(self, command: str, *, timeout_seconds: int) -> str:
        command_id = f"command-{len(self.commands) + 1}"
        self.commands[command_id] = _BackgroundCommand(command, output=f"started {command}\n")
        return command_id

    async def read_command(self, command_id: str, *, tail_bytes: int) -> CommandStatus:
        if command_id not in self.commands:
            raise ToolExecutionError(f"no command with ID {command_id}")
        background = self.commands[command_id]
        return CommandStatus(
            running=background.exit_code is None,
            exit_code=background.exit_code,
            output_tail=background.output[-tail_bytes:],
            output_truncated=len(background.output) > tail_bytes,
        )

    def finish_command(self, command_id: str, exit_code: int, output: str) -> None:
        background = self.commands[command_id]
        background.output += output
        background.exit_code = exit_code


class InMemoryWorkspaces:
    """Workspaces by sandbox name; open_calls records the name of every open_workspace call."""

    def __init__(self) -> None:
        self.workspaces: dict[str, InMemoryWorkspace] = {}
        self.open_calls: list[str] = []

    async def open_workspace(self, flow_id: str) -> InMemoryWorkspace:
        self.open_calls.append(flow_id)
        return self.workspaces.setdefault(flow_id, InMemoryWorkspace(flow_id))
