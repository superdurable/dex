# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Payload encryption with a key file: dexcli dev, stored ciphertext, resume, fork, and keys."""

from __future__ import annotations

import asyncio
import os
import re
import subprocess
from collections.abc import Iterator
from pathlib import Path

import httpx2
import pexpect
import pytest

from dex_agents.testing import DEXCLI_ENVIRONMENT_VARIABLE, find_free_ports
from tests.conftest import CliHome, config_yaml, expect, wait_for_exit

_NO_CONNECTORS = {"connectors": {"enabled": []}, "local_tools": {"browser": False}}
_KEY_FILE_NAME = "payload-keys.json"
_PROMPT = "> "
_ENCRYPTED_MARKER = "__dexEncryptedValue"
_TITLE_WARNING = (
    "Warning: sessions.summary is on, so each session's title, the start of its first "
    "message, is stored in plaintext although payload encryption is on."
)
_PLAIN_CHAT_LINE = (
    "Plain chat: the terminal UI cannot read encrypted sessions yet, and payload encryption is on."
)


def _dexcli() -> str:
    return os.environ.get(DEXCLI_ENVIRONMENT_VARIABLE) or "dexcli"


def _generate_key_file(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [_dexcli(), "codec-server", "keygen", "-o", str(path)],
        check=True,
        capture_output=True,
        timeout=30,
    )
    return path


@pytest.fixture
def private_ports_home(tmp_path: Path) -> Iterator[CliHome]:
    """Give a test a private home on free ports, where no dexcli dev runs yet."""
    dex_port, web_port = find_free_ports(2)
    home = CliHome(tmp_path / "home", dex_port, web_port, tmp_path / "opened-urls.txt")
    home.home.mkdir()
    yield home
    home.close()


async def _open_session(home: CliHome, *arguments: str) -> tuple[pexpect.spawn, str]:
    """Spawn the command, wait for its prompt, and return it with its session ID."""
    child = home.spawn(*arguments)
    await asyncio.to_thread(child.expect, r"Session (\S+)\r?\n")
    session_id = str(child.match.group(1))
    await expect(child, _PROMPT)
    return child, session_id


async def _say(child: pexpect.spawn, text: str, answer: str) -> None:
    child.sendline(text)
    await expect(child, answer)
    await expect(child, _PROMPT)


async def _exit(child: pexpect.spawn) -> None:
    child.sendline("/exit")
    assert await wait_for_exit(child) == 0


def _flow_state(home: CliHome, tmp_path: Path, flow_id: str, *codec: str) -> str:
    """Return ``dexcli flow state`` output from a fresh home, which has no dexcli dev codec file."""
    fresh_home = tmp_path / f"flow-home-{len(codec)}"
    fresh_home.mkdir(exist_ok=True)
    completed = subprocess.run(
        [_dexcli(), "flow", "state", "-server", home.address, *codec, flow_id],
        env={"PATH": os.environ.get("PATH", ""), "HOME": str(fresh_home)},
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout


async def test_encrypted_sessions_resume_fork_and_refuse_a_wrong_key(
    private_ports_home: CliHome, tmp_path: Path
) -> None:
    home = private_ports_home
    key_file = _generate_key_file(home.config_path.parent / _KEY_FILE_NAME)
    wrong_key_file = _generate_key_file(tmp_path / "wrong-keys.json")

    # A plaintext session from before encryption was turned on.
    home.write_config(config_yaml(_NO_CONNECTORS))
    plain, plain_id = await _open_session(home)
    await _say(plain, "plain apple", "echo: plain apple")
    await _exit(plain)

    # A relative key_file is relative to the configuration file's directory.
    encrypted_config = {
        **_NO_CONNECTORS,
        "dex": {"payload_encryption": {"key_file": _KEY_FILE_NAME}},
    }
    home.write_config(config_yaml(encrypted_config))
    chat, session_id = await _open_session(home)
    await _say(chat, "remember the apple", "echo: remember the apple")

    async with httpx2.AsyncClient(timeout=5.0) as http:
        codec_server = (await http.get(f"http://127.0.0.1:{home.web_port}/api/codec-server")).json()
    assert codec_server["configured"] is True
    assert codec_server["endpoint"].startswith("http://127.0.0.1:")

    without_codec = await asyncio.to_thread(_flow_state, home, tmp_path, session_id)
    assert _ENCRYPTED_MARKER in without_codec
    assert "remember the apple" not in without_codec
    with_codec = await asyncio.to_thread(
        _flow_state, home, tmp_path, session_id, "-codec-key-file", str(key_file)
    )
    assert "remember the apple" in with_codec
    assert _ENCRYPTED_MARKER not in with_codec

    # sessions reuses this dexcli dev, which has a codec server, and lists no plaintext title.
    listed = await asyncio.to_thread(home.run, "sessions")
    assert listed.returncode == 0, listed.stderr
    assert session_id in listed.stdout
    assert "remember the apple" not in listed.stdout
    await _exit(chat)

    # DEX_CODEC_KEY_FILE overrides the file; a key file without the session's key is refused.
    home.extra_environment["DEX_CODEC_KEY_FILE"] = str(wrong_key_file)
    refused = home.spawn("--resume", session_id)
    await expect(
        refused,
        f"dex-agents-scripted: the payload key file {wrong_key_file} cannot decrypt or encrypt "
        "a session value (authentication_failed, key ID k1). Use the key file that encrypted the "
        "session; dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it.",
        timeout=90,
    )
    assert await wait_for_exit(refused) == 1
    assert "Traceback" not in (refused.before or "")
    del home.extra_environment["DEX_CODEC_KEY_FILE"]

    # The right key resumes; the terminal UI falls back to plain chat with encryption on.
    home.extra_environment["TERM"] = "xterm-256color"
    resumed = home.spawn("--resume", session_id)
    await expect(resumed, _PLAIN_CHAT_LINE)
    await expect(resumed, f"Session {session_id}")
    await expect(resumed, _PROMPT)
    await _say(resumed, "history", "history: remember the apple")
    await _exit(resumed)
    del home.extra_environment["TERM"]

    forked = await asyncio.to_thread(home.run, "fork", session_id)
    assert forked.returncode == 0, forked.stderr
    found = re.search(r"into session (\S+)\.", forked.stdout)
    assert found is not None, forked.stdout
    fork_chat, fork_id = await _open_session(home, "--resume", found.group(1))
    assert fork_id == found.group(1)
    await _say(fork_chat, "history", "history: remember the apple")
    await _exit(fork_chat)

    # The plaintext session, started with the indexed summary, continues under encryption's auto.
    continued, continued_id = await _open_session(home, "--resume", plain_id)
    assert continued_id == plain_id
    await _say(continued, "history", "history: plain apple")
    await _say(continued, "new pear", "echo: new pear")
    # Values written before encryption stay plaintext; new ones are encrypted.
    mixed = await asyncio.to_thread(_flow_state, home, tmp_path, plain_id)
    assert "plain apple" in mixed
    assert _ENCRYPTED_MARKER in mixed
    assert "new pear" not in mixed
    await _exit(continued)

    # An explicit summary on keeps the plaintext title and warns once.
    home.write_config(config_yaml({**encrypted_config, "sessions": {"summary": "on"}}))
    warned = home.spawn("--resume", plain_id)
    await expect(warned, _TITLE_WARNING)
    await expect(warned, f"Session {plain_id}")
    await expect(warned, _PROMPT)
    await _say(warned, "history", "history: plain apple")
    await _exit(warned)


async def test_a_running_dexcli_dev_without_a_codec_server_is_refused(
    cli_home: CliHome, tmp_path: Path
) -> None:
    key_file = _generate_key_file(tmp_path / "keys.json")
    cli_home.write_config(
        config_yaml({**_NO_CONNECTORS, "dex": {"payload_encryption": {"key_file": str(key_file)}}})
    )
    completed = await asyncio.to_thread(cli_home.run, "sessions")
    assert completed.returncode == 1
    assert (
        f"the running dexcli dev at http://127.0.0.1:{cli_home.web_port} has no codec server, "
        "so Dex Web cannot decrypt the encrypted sessions. Stop that dexcli dev and run this "
        f"command again, or restart it with: dexcli dev -codec-key-file {key_file}"
    ) in completed.stderr


async def test_an_invalid_key_file_fails_before_any_dex_server(
    private_ports_home: CliHome, tmp_path: Path
) -> None:
    home = private_ports_home
    invalid = tmp_path / "invalid-keys.json"
    invalid.write_text('{"keys": {}}', encoding="utf-8")
    home.write_config(
        config_yaml({**_NO_CONNECTORS, "dex": {"payload_encryption": {"key_file": str(invalid)}}})
    )
    completed = await asyncio.to_thread(home.run, "sessions")
    assert completed.returncode == 2
    assert (
        f"the payload key file {invalid} that dex.payload_encryption.key_file or "
        "DEX_CODEC_KEY_FILE names is not a valid key file: "
    ) in completed.stderr
    assert "dexcli dev" not in completed.stdout

    missing = tmp_path / "missing-keys.json"
    home.extra_environment["DEX_CODEC_KEY_FILE"] = str(missing)
    completed = await asyncio.to_thread(home.run, "sessions")
    assert completed.returncode == 2
    assert (
        f"cannot read the payload key file {missing} that dex.payload_encryption.key_file or "
        "DEX_CODEC_KEY_FILE names: "
    ) in completed.stderr
