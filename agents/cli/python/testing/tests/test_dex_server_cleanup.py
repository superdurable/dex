# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Private dexcli dev process group cleanup."""

from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import time
from pathlib import Path
from unittest.mock import Mock

import pytest

from dex_agents_cli_testing.e2e import dex_server
from dex_agents_cli_testing.e2e.dex_server import DexServer

FAKE_DEXCLI = """#!/bin/sh
sleep 300 &
echo $! > "$FAKE_DEXCLI_CHILD_PID_FILE"
exit 1
"""


def test_stop_if_started_stops_children_after_dexcli_exits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fake_dexcli = tmp_path / "fake-dexcli"
    fake_dexcli.write_text(FAKE_DEXCLI)
    fake_dexcli.chmod(0o755)
    child_pid_file = tmp_path / "child.pid"
    monkeypatch.setenv("FAKE_DEXCLI_CHILD_PID_FILE", str(child_pid_file))
    server = DexServer.private(fake_dexcli)
    child_pid: int | None = None
    try:
        with pytest.raises(RuntimeError, match="did not become ready"):
            server.start(tmp_path / "work", seed=None, connectors_mcp_binary=None)
        child_pid = int(child_pid_file.read_text())
        assert _is_running(child_pid), "the fake dexcli child should outlive its parent"

        server.stop_if_started()

        assert _wait_until_gone(child_pid, timeout_seconds=10)
    finally:
        if child_pid is not None:
            with contextlib.suppress(ProcessLookupError):
                os.kill(child_pid, signal.SIGKILL)


@pytest.mark.parametrize("is_already_reaped", [False, True])
def test_stop_if_started_only_probes_after_reaping(
    monkeypatch: pytest.MonkeyPatch, is_already_reaped: bool
) -> None:
    leader = Mock(spec=subprocess.Popen)
    leader.pid = 12345
    leader.returncode = 0 if is_already_reaped else None

    def reap_leader() -> int:
        leader.returncode = 0
        return 0

    leader.poll.side_effect = reap_leader
    kill_group = Mock()
    monkeypatch.setattr(os, "killpg", kill_group)
    monkeypatch.setattr(dex_server, "_STOP_SECONDS", 0)
    monkeypatch.setattr(dex_server, "_KILL_SECONDS", 0)
    server = DexServer(Path("dexcli"), 0, 0, is_private=True, _process=leader)

    with pytest.raises(RuntimeError, match="process group 12345 did not exit"):
        server.stop_if_started()

    expected_signals = [0, 0] if is_already_reaped else [signal.SIGTERM, 0, 0]
    assert [call.args for call in kill_group.call_args_list] == [
        (leader.pid, signal_number) for signal_number in expected_signals
    ]


def _wait_until_gone(pid: int, timeout_seconds: float) -> bool:
    deadline = time.monotonic() + timeout_seconds
    while _is_running(pid):
        if time.monotonic() >= deadline:
            return False
        time.sleep(0.1)
    return True


def _is_running(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True
