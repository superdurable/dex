# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""A test command that reports startup notices and can fail the handoff."""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from dex_agents_cli_core import cli, run_agent_cli
from dex_agents_cli_core.environment import CommandEnvironment
from dex_agents_cli_core.harness import AgentHarness
from dex_agents_cli_core.terminal_ui.channel import MessageChannel
from dex_agents_cli_core.terminal_ui.contract import MAX_LINE_BYTES
from dex_agents_cli_core.terminal_ui.process_groups import ToolProcessGroupRegistry
from dex_agents_cli_core.terminal_ui.worker_host import (
    HostedRun,
    WorkerHostReports,
    WorkerHostStart,
    WorkerHostStartupError,
)
from tests.scripted_harness import ScriptedHarness

STARTUP_MODE = "DEX_AGENTS_TEST_STARTUP_MODE"
STARTUP_LINE = "A Worker host startup diagnostic."
STARTUP_LINE_COUNT = 3000
LONG_STARTUP_LINE = '界🙂"\\' * 125

_open_hosted_run = cli._open_hosted_run
_send_message = MessageChannel.send


async def _open_hosted_run_with_notices(
    environment: CommandEnvironment,
    harness: AgentHarness,
    start: WorkerHostStart,
    reports: WorkerHostReports,
    process_groups: ToolProcessGroupRegistry,
    log_path: Path | None,
) -> HostedRun:
    if os.environ[STARTUP_MODE] == "failure":
        reports.report(STARTUP_LINE)
        raise WorkerHostStartupError(2, "The test Worker host could not start.")
    if os.environ[STARTUP_MODE] == "many":
        for _ in range(STARTUP_LINE_COUNT):
            reports.report(LONG_STARTUP_LINE)
    return await _open_hosted_run(environment, harness, start, reports, process_groups, log_path)


async def _send_with_oversized_launch(self: MessageChannel, message: Mapping[str, Any]) -> None:
    if message["type"] == "launch":
        message = {**message, "extra": "x" * MAX_LINE_BYTES}
    await _send_message(self, message)


if __name__ == "__main__":
    cli._open_hosted_run = _open_hosted_run_with_notices
    if os.environ[STARTUP_MODE] == "handoff":
        MessageChannel.send = _send_with_oversized_launch  # type: ignore[method-assign]
    raise SystemExit(run_agent_cli(ScriptedHarness()))
