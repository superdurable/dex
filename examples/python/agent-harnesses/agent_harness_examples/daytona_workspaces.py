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

"""Daytona sandboxes for the sandbox tools, one per agent session, on the Daytona v2 API.

The client reads DAYTONA_API_KEY from the Worker's environment, so the key
never enters Flow state.
"""

from __future__ import annotations

import hashlib
import posixpath

from daytona import AsyncDaytonaV2Client
from daytona.v2 import (
    AsyncSandbox,
    BadRequestError,
    LifecyclePolicyOptions,
    NotFoundError,
    PayloadTooLargeError,
)
from daytona.v2 import FileNotFoundError as SandboxFileNotFoundError
from dex_agents import ToolExecutionError

from agent_harness_examples.sandbox_tools import (
    WORKSPACE_DIR,
    CommandResult,
    CommandStatus,
    DirectoryEntry,
)

# Daytona project lifecycle defaults fill omitted fields; see LifecyclePolicyOptions in the Daytona v2 SDK.
SANDBOX_LIFECYCLE_POLICY: LifecyclePolicyOptions = {
    # Any running process-API command counts as activity for the idle timer.
    "idle_expiry_seconds": 15 * 60,
    "on_idle_timeout": "stop",
    # Re-arms on every start or resume, so the sandbox is deleted 30 days after its last start.
    "timeout_seconds": 30 * 24 * 60 * 60,
    "on_timeout": "delete",
}
SANDBOX_START_TIMEOUT_SECONDS = 120
# read_file returns at most 64 KiB; a larger download is refused rather than held in memory.
FILE_DOWNLOAD_LIMIT_BYTES = 8 * 1024 * 1024
# The v2 API has no archive step: a stopped sandbox keeps its disk until it is deleted.

# The sandbox kills the command at its deadline; the wait allows time to report that.
COMMAND_WAIT_GRACE_SECONDS = 30
COMMAND_LOG_PAGE_LIMIT = 100


class DaytonaWorkspaces:
    """Opens the Daytona sandbox named after each session's Flow ID."""

    def __init__(self, daytona: AsyncDaytonaV2Client) -> None:
        """``daytona`` is ``AsyncDaytona().v2``; the caller owns and closes the root client."""
        self._daytona = daytona

    async def open_workspace(self, flow_id: str) -> DaytonaWorkspace:
        # Daytona names are free-form labels, so the Flow ID is the name unchanged.
        matches = await self._daytona.find_by_name(flow_id)
        if matches:
            sandbox = matches[0]
        else:
            # Racing Workers send the same key, so Daytona creates one sandbox and returns it to both.
            sandbox = await self._daytona.create(
                name=flow_id,
                idempotency_key="dex-flow:" + hashlib.sha256(flow_id.encode("utf-8")).hexdigest(),
                persistent=True,
                lifecycle_policy=SANDBOX_LIFECYCLE_POLICY,
            )
        # Starts a stopped sandbox, resumes a paused one, and returns at once when it runs.
        await sandbox.start(timeout=SANDBOX_START_TIMEOUT_SECONDS)
        if not matches:
            await sandbox.process.run(f"mkdir -p {WORKSPACE_DIR}")
        return DaytonaWorkspace(sandbox)


class DaytonaWorkspace:
    """One running Daytona sandbox. Model-visible failures raise ToolExecutionError."""

    def __init__(self, sandbox: AsyncSandbox) -> None:
        self._sandbox = sandbox

    async def read_file(self, path: str) -> bytes:
        try:
            return await self._sandbox.fs.read_bytes(path, max_response_bytes=FILE_DOWNLOAD_LIMIT_BYTES)
        except SandboxFileNotFoundError as error:
            raise ToolExecutionError(f"no file at {path}") from error
        except PayloadTooLargeError as error:
            raise ToolExecutionError(
                f"{path} is larger than {FILE_DOWNLOAD_LIMIT_BYTES} bytes; read part of it with run_command"
            ) from error

    async def list_directory(self, path: str) -> list[DirectoryEntry]:
        try:
            listing = await self._sandbox.fs.list(path)
        except NotFoundError as error:
            raise ToolExecutionError(f"no directory at {path}") from error
        return [DirectoryEntry(item.name, item.is_dir, item.size) for item in listing.items]

    async def write_file(self, path: str, content: str) -> None:
        await self._sandbox.process.run(argv=["mkdir", "-p", posixpath.dirname(path)])
        await self._sandbox.fs.write_text(path, content)

    async def run_command(self, command: str, *, tag: str, timeout_seconds: int) -> CommandResult:
        result = await self._sandbox.process.run(
            command,
            shell="sh",
            cwd=WORKSPACE_DIR,
            execution_timeout=timeout_seconds,
            timeout=timeout_seconds + COMMAND_WAIT_GRACE_SECONDS,
            tag=tag,
        )
        timed_out = result.reason == "timed_out"
        if timed_out:
            await self.kill_commands(tag)
        return CommandResult(result.exit_code, timed_out, result.stdout, result.stderr)

    async def kill_commands(self, tag: str) -> None:
        await self._sandbox.process.kill_all(tag=tag)

    async def start_command(self, command: str, *, timeout_seconds: int) -> str:
        # Logs stay until the sandbox is deleted, so a finished command's output remains readable.
        process = await self._sandbox.process.start(
            command,
            shell="sh",
            cwd=WORKSPACE_DIR,
            execution_timeout=timeout_seconds,
            keep_logs="until_cleanup",
        )
        return process.id

    async def read_command(self, command_id: str, *, tail_bytes: int) -> CommandStatus:
        try:
            info = await self._sandbox.process.get(command_id)
        except (NotFoundError, BadRequestError) as error:
            raise ToolExecutionError(f"no command with ID {command_id}") from error
        process = self._sandbox.process.connect(info.id)
        tail = b""
        output_bytes = 0
        # Retention can drop the oldest frames of a long log.
        truncated = info.truncated_head
        cursor: str | None = None
        for _ in range(COMMAND_LOG_PAGE_LIMIT):
            page = await process.logs(cursor=cursor)
            truncated = truncated or page.truncated_head
            for frame in page.items:
                data = frame.data.encode("utf-8")
                output_bytes += len(data)
                tail = (tail + data)[-tail_bytes:]
            if page.eof or not page.items or page.next_cursor == cursor:
                break
            cursor = page.next_cursor
        return CommandStatus(
            running=info.state != "terminal",
            exit_code=info.exit_code,
            output_tail=tail.decode("utf-8", errors="ignore"),
            output_truncated=truncated or output_bytes > tail_bytes,
        )
