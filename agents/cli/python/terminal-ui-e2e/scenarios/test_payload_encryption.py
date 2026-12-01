# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Payload encryption: the terminal UI chats in, stores, and resumes an encrypted session."""

from __future__ import annotations

import subprocess
from pathlib import Path

from dex_agents_cli_terminal_ui_e2e.chat_run import (
    ChatRun,
    ChatRunFactory,
    resume_id_after_exit,
    session_id_on_screen,
)
from dex_agents_cli_terminal_ui_e2e.command_targets import TerminalUiCommand

READY_STATUS = "Enter send"
ENCRYPTED_MARKER = "__dexEncryptedValue"


def test_terminal_ui_chats_in_an_encrypted_session(
    command: TerminalUiCommand, chat_runs: ChatRunFactory
) -> None:
    # The shared dexcli dev has no codec server, so the command starts its own with the key file.
    run = chat_runs(
        [{"prompt": "encrypted turn", "steps": [{"text": "ENCRYPTED-DONE"}]}],
        own_dev_server=True,
    )
    key_file = _generate_key_file(run, run.case_dir / "payload-keys.json")
    encryption = {"DEX_CODEC_KEY_FILE": str(key_file)}

    session = run.spawn(extra_environment=encryption)
    session.wait_for_display(READY_STATUS, timeout_seconds=180)
    assert "Plain chat:" not in session.screen.output_text(), session.describe()
    session_id = session_id_on_screen(session)
    session.submit("encrypted turn")
    session.wait_for_text("ENCRYPTED-DONE", timeout_seconds=120)
    session.wait_for_display(READY_STATUS, timeout_seconds=60)

    # The server stores only ciphertext of what the terminal UI sent and the reply.
    stored = _flow_state(run, session_id)
    assert ENCRYPTED_MARKER in stored, stored
    assert "encrypted turn" not in stored
    assert "ENCRYPTED-DONE" not in stored
    session.press("ctrl_d")
    assert session.wait_for_exit(timeout_seconds=90) == 0, session.describe()
    assert resume_id_after_exit(session) == session_id

    resumed = run.spawn("--resume", session_id, extra_environment=encryption)
    resumed.wait_for_display(READY_STATUS, timeout_seconds=180)
    resumed.wait_for_text("ENCRYPTED-DONE", timeout_seconds=60)
    assert "Plain chat:" not in resumed.screen.output_text(), resumed.describe()
    resumed.press("ctrl_d")
    assert resumed.wait_for_exit(timeout_seconds=90) == 0, resumed.describe()

    # A key file without the session's key stops the command with the fixed sentence.
    wrong_key_file = _generate_key_file(run, run.case_dir / "wrong-keys.json")
    refused = run.spawn(
        "--resume", session_id, extra_environment={"DEX_CODEC_KEY_FILE": str(wrong_key_file)}
    )
    assert refused.wait_for_exit(timeout_seconds=180) == 1, refused.describe()
    refused_output = " ".join(refused.screen.output_text().split())
    assert (
        "cannot decrypt or encrypt a session value (authentication_failed" in refused_output
    ), refused.describe()
    assert "Traceback" not in refused_output
    assert "ENCRYPTED-DONE" not in refused_output


def _generate_key_file(run: ChatRun, path: Path) -> Path:
    subprocess.run(
        [str(run.binaries.dexcli), "codec-server", "keygen", "-o", str(path)],
        check=True,
        capture_output=True,
        timeout=60,
    )
    return path


def _flow_state(run: ChatRun, session_id: str) -> str:
    """Return ``dexcli flow state`` of the session, read without a codec."""
    environment = run.environment(run.binaries.dexcli, False)
    completed = subprocess.run(
        [
            str(run.binaries.dexcli),
            "flow",
            "state",
            "-server",
            f"127.0.0.1:{environment['DEX_AGENTS_DEX_PORT']}",
            session_id,
        ],
        env={"PATH": environment["PATH"], "HOME": str(run.case_dir)},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout
