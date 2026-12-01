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
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import httpx2
import pexpect
import pytest
from dex import ValueMappingError
from dex._payload_message_codec import MISSING_PAYLOAD_CODEC_MESSAGE

from dex_agents.testing import DEXCLI_ENVIRONMENT_VARIABLE, find_free_ports
from dex_agents_cli_core.cli import _HostedSessionLease
from dex_agents_cli_core.dex_connection import DexConnectionSettings
from dex_agents_cli_core.dex_server import _read_codec_server
from dex_agents_cli_core.environment import remove_dex_secret_variables
from dex_agents_cli_core.terminal_ui.worker_host import SESSION_UNAVAILABLE
from tests.conftest import CliHome, config_yaml, expect, wait_for_exit

_NO_CONNECTORS = {"connectors": {"enabled": []}, "local_tools": {"browser": False}}
_KEY_FILE_NAME = "payload-keys.json"
_PROMPT = "> "
_ENCRYPTED_MARKER = "__dexEncryptedValue"
_TITLE_WARNING = (
    "Warning: sessions.summary is on, so each session's title, the start of its first "
    "message, is stored in plaintext although payload encryption is on."
)
_MISSING_KEY_FILE = (
    "the session holds encrypted values, but payload encryption is off. Set "
    "dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE to the key file that encrypted "
    "the session."
)
_UNUSABLE_KEY_FILE = (
    "the payload key file that dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names "
    "cannot be read or is not a valid key file."
)


def _plain_chat_line(dexcli_version: str) -> str:
    return (
        f"Plain chat: dexcli {dexcli_version} cannot read encrypted sessions, and payload "
        "encryption is on. The terminal UI needs dexcli 1.48.2 or later; point DEXCLI at one."
    )


_PLAIN_CHAT_LINE = _plain_chat_line("1.48.1")
# The --describe output of a dexcli whose terminal UI cannot decrypt sessions.
_DESCRIBE_WITHOUT_PAYLOAD_CODEC = {
    "dexcli_version": "1.48.1",
    "contracts": {
        "1": {
            "modes": {
                "chat": {
                    "uses_methods": [
                        "put_image",
                        "start_session",
                        "list_connectors",
                        "open_url",
                        "get_request_result",
                    ]
                },
                "sessions": {"uses_methods": []},
                "connectors": {"uses_methods": ["list_connectors", "open_url"]},
            },
            "capabilities": [
                "images",
                "plan_mode",
                "turn_control",
                "reasoning_effort",
                "launcher_session_switch",
            ],
        }
    },
}


def _dexcli() -> str:
    return os.environ.get(DEXCLI_ENVIRONMENT_VARIABLE) or "dexcli"


def _describe_dexcli() -> tuple[str, bool]:
    """Return the test dexcli's version and whether its terminal UI reads ``dex.payload_codec``."""
    completed = subprocess.run(
        [_dexcli(), "agents-tui", "--describe"],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    described = json.loads(completed.stdout)
    capabilities = described["contracts"]["1"]["capabilities"]
    return str(described["dexcli_version"]), "payload_codec" in capabilities


def _generate_key_file(path: Path) -> Path:
    # keygen does not create the directory.
    path.parent.mkdir(parents=True, exist_ok=True)
    completed = subprocess.run(
        [_dexcli(), "codec-server", "keygen", "-o", str(path)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert completed.returncode == 0, (
        f"{_dexcli()} codec-server keygen failed; payload encryption needs dexcli 1.47.18 or "
        f"later: {completed.stderr}"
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

    # The right key resumes; a dexcli without payload_codec falls back to plain chat.
    older_dexcli = _write_dexcli_without_payload_codec(tmp_path)
    home.extra_environment.update(TERM="xterm-256color", DEXCLI=str(older_dexcli))
    resumed = home.spawn("--resume", session_id)
    await expect(resumed, _PLAIN_CHAT_LINE)
    await expect(resumed, f"Session {session_id}")
    await expect(resumed, _PROMPT)
    await _say(resumed, "history", "history: remember the apple")
    await _exit(resumed)
    del home.extra_environment["TERM"]
    del home.extra_environment["DEXCLI"]

    forked = await asyncio.to_thread(home.run, "fork", session_id)
    assert forked.returncode == 0, forked.stderr
    found = re.search(r"into session (\S+)\.", forked.stdout)
    assert found is not None, forked.stdout
    fork_chat, fork_id = await _open_session(home, "--resume", found.group(1))
    assert fork_id == found.group(1)
    await _say(fork_chat, "history", "history: remember the apple")
    await _exit(fork_chat)

    # A fork of the titled plaintext source leaves out the title; copied values stay as they were.
    titled_fork = await asyncio.to_thread(home.run, "fork", plain_id)
    assert titled_fork.returncode == 0, titled_fork.stderr
    found = re.search(r"into session (\S+)\.", titled_fork.stdout)
    assert found is not None, titled_fork.stdout
    titled_fork_id = found.group(1)
    fork_chat, _ = await _open_session(home, "--resume", titled_fork_id)
    await _say(fork_chat, "fork pear", "echo: fork pear")
    fork_state = await asyncio.to_thread(_flow_state, home, tmp_path, titled_fork_id)
    assert "plain apple" in fork_state
    assert "AgentSessionTitle" not in fork_state
    assert "fork pear" not in fork_state
    assert _ENCRYPTED_MARKER in fork_state
    source_state = await asyncio.to_thread(_flow_state, home, tmp_path, plain_id)
    assert "AgentSessionTitle" in source_state
    listed = await asyncio.to_thread(home.run, "sessions")
    assert listed.returncode == 0, listed.stderr
    lines = {line.split()[0]: line for line in listed.stdout.splitlines() if line.strip()}
    assert lines[plain_id].endswith("plain apple")
    assert "plain apple" not in lines[titled_fork_id]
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

    # An explicit summary on keeps the plaintext title and warns once per command.
    home.write_config(config_yaml({**encrypted_config, "sessions": {"summary": "on"}}))
    warned = home.spawn("--resume", plain_id)
    output = _record_output(warned)
    await expect(warned, f"Session {plain_id}")
    await expect(warned, _PROMPT)
    await _say(warned, "history", "history: plain apple")
    await _exit(warned)
    assert output.getvalue().count(_TITLE_WARNING) == 1

    # A fork that the same command then opens warns once, before the fork, and opens the
    # new session with the keys it read at startup, even after the key file is gone.
    forking = home.spawn("fork", plain_id)
    output = _record_output(forking)
    await expect(forking, "Open session ")
    moved_key_file = key_file.rename(tmp_path / "moved-keys.json")
    forking.sendline("y")
    await expect(forking, _PROMPT)
    await _say(forking, "after the move", "echo: after the move")
    await _exit(forking)
    moved_key_file.rename(key_file)
    assert output.getvalue().count(_TITLE_WARNING) == 1
    assert output.getvalue().index(_TITLE_WARNING) < output.getvalue().index("Forked session")

    # With a terminal, the outcome depends on the dexcli. One that reads dex.payload_codec gets
    # the session, and its Worker host reads the moved key file again: exit 2. An older one
    # gets the plain chat line, and the chat keeps the keys read at startup.
    dexcli_version, is_payload_codec_read = _describe_dexcli()
    home.extra_environment["TERM"] = "xterm-256color"
    forking = home.spawn("fork", plain_id)
    output = _record_output(forking)
    await expect(forking, "Open session ")
    moved_key_file = key_file.rename(tmp_path / "moved-keys.json")
    try:
        forking.sendline("y")
        if is_payload_codec_read:
            assert await wait_for_exit(forking, timeout=120) == 2
        else:
            await expect(forking, _PROMPT)
            await _say(forking, "after the second move", "echo: after the second move")
            await _exit(forking)
    finally:
        moved_key_file.rename(key_file)
        del home.extra_environment["TERM"]
    shown = " ".join(output.getvalue().split())
    if is_payload_codec_read:
        assert _UNUSABLE_KEY_FILE in shown, shown
        assert f"payload key file {key_file}" not in shown
    else:
        assert _plain_chat_line(dexcli_version) in shown, shown


def _write_recording_dexcli(directory: Path) -> tuple[Path, Path]:
    """Write a dexcli that records each agents-tui call and whose chat exits at once.

    The paths are written into the script: agents-tui runs with only the terminal variables.
    """
    real_dexcli = shutil.which(_dexcli())
    assert real_dexcli is not None
    record = directory / "tui-invocations"
    wrapper = directory / "dexcli"
    wrapper.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = agents-tui ]; then\n'
        f"  printf '%s\\n' \"$*\" >> {shlex.quote(str(record))}\n"
        '  if [ "$2" = --channel-fd ]; then exit 5; fi\n'
        "fi\n"
        f'exec {shlex.quote(str(Path(real_dexcli).resolve()))} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    return wrapper, record


def _write_dexcli_without_payload_codec(directory: Path) -> Path:
    """Write a dexcli whose ``agents-tui --describe`` lacks ``payload_codec``, as before 1.48.2."""
    real_dexcli = shutil.which(_dexcli())
    assert real_dexcli is not None
    wrapper = directory / "older-dexcli"
    described = json.dumps(_DESCRIBE_WITHOUT_PAYLOAD_CODEC)
    wrapper.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = agents-tui ] && [ "$2" = --describe ]; then\n'
        f"  printf '%s\\n' {shlex.quote(described)}\n"
        "  exit 0\n"
        "fi\n"
        f'exec {shlex.quote(str(Path(real_dexcli).resolve()))} "$@"\n',
        encoding="utf-8",
    )
    wrapper.chmod(0o755)
    return wrapper


async def _wait_for_record(record: Path, text: str, timeout: float = 90) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not (record.exists() and text in record.read_text(encoding="utf-8")):
        assert loop.time() < deadline, f"{record} never recorded {text!r}"
        await asyncio.sleep(0.1)


async def test_a_session_a_terminal_opened_with_encryption_fails_before_the_terminal_ui(
    private_ports_home: CliHome, tmp_path: Path
) -> None:
    home = private_ports_home
    key_file = _generate_key_file(home.config_path.parent / _KEY_FILE_NAME)
    home.write_config(config_yaml(_NO_CONNECTORS))
    plain, session_id = await _open_session(home)
    await _say(plain, "plain apple", "echo: plain apple")
    await _exit(plain)

    # Control: a plaintext session in a terminal reaches the terminal UI probe.
    wrapper, record = _write_recording_dexcli(tmp_path)
    home.extra_environment.update(TERM="xterm-256color", DEXCLI=str(wrapper))
    probed = home.spawn("--resume", session_id)
    await _wait_for_record(record, "agents-tui --describe")
    # The recording agents-tui exits at once, so the command chats in plain text.
    await expect(probed, _PROMPT)
    await _exit(probed)
    record.unlink()
    del home.extra_environment["TERM"]

    # Opening it once with encryption encrypts the terminal lease and environment only.
    encrypted = {**_NO_CONNECTORS, "dex": {"payload_encryption": {"key_file": str(key_file)}}}
    home.write_config(config_yaml(encrypted))
    opened, _ = await _open_session(home, "--resume", session_id)
    await _exit(opened)

    home.write_config(config_yaml(_NO_CONNECTORS))
    home.extra_environment["TERM"] = "xterm-256color"
    refused = home.spawn("--resume", session_id)
    output = _record_output(refused)
    assert await wait_for_exit(refused, timeout=120) == 1
    assert output.getvalue().count(_MISSING_KEY_FILE) == 1
    assert "Traceback" not in output.getvalue()
    assert not record.exists()


async def test_the_worker_host_stops_the_lease_wait_for_a_value_it_cannot_decrypt() -> None:
    class Opener:
        async def describe_openable_session(self, session_id: str) -> Any:
            raise ValueMappingError("decode", MISSING_PAYLOAD_CODEC_MESSAGE)

    loop = asyncio.get_running_loop()
    lease = SimpleNamespace(lost=loop.create_future(), unconfirmed=loop.create_future())
    hosted = _HostedSessionLease(
        cast(Any, SimpleNamespace(opener=Opener())),
        cast(Any, lease),
        cast(Any, None),
        DexConnectionSettings(),
    )
    outcome = await hosted.acquire({"session_id": "s-1"}, "key-1")
    assert outcome.error == {"code": SESSION_UNAVAILABLE, "message": _MISSING_KEY_FILE}


def _record_output(child: pexpect.spawn) -> io.StringIO:
    """Keep everything the command prints, for counts over its whole output."""
    output = io.StringIO()
    child.logfile_read = output
    return output


async def test_encryption_from_the_variable_alone_and_a_session_read_without_its_key_file(
    private_ports_home: CliHome, tmp_path: Path
) -> None:
    home = private_ports_home
    key_file = _generate_key_file(tmp_path / "keys.json")
    home.write_config(config_yaml(_NO_CONNECTORS))
    home.extra_environment["DEX_CODEC_KEY_FILE"] = str(key_file)
    chat = home.spawn()
    await expect(
        chat,
        "Payload encryption is on because DEX_CODEC_KEY_FILE is set: this command encrypts the "
        f"values it writes to the dexcli dev on this machine with {key_file}.",
    )
    await asyncio.to_thread(chat.expect, r"Session (\S+)\r?\n")
    session_id = str(chat.match.group(1))
    await expect(chat, _PROMPT)
    await _say(chat, "secret plum", "echo: secret plum")
    await _exit(chat)
    del home.extra_environment["DEX_CODEC_KEY_FILE"]

    missing = _MISSING_KEY_FILE
    for arguments in (("--resume", session_id), ("sessions",), ("fork", session_id)):
        completed = await asyncio.to_thread(home.run, *arguments)
        assert completed.returncode == 1, (arguments, completed.stdout, completed.stderr)
        assert f"dex-agents-scripted: {missing}" in completed.stderr, arguments
        assert "Traceback" not in completed.stderr, arguments

    # With a terminal, the check runs before the terminal UI opens.
    home.extra_environment["TERM"] = "xterm-256color"
    refused = home.spawn("--resume", session_id)
    await expect(refused, f"dex-agents-scripted: {missing}")
    assert await wait_for_exit(refused) == 1
    assert "Traceback" not in (refused.before or "")


def test_child_processes_do_not_inherit_the_key_file_variable() -> None:
    environ = {"DEX_CODEC_KEY_FILE": "/run/keys.json", "DEX_API_KEY": "k", "PATH": "/bin"}
    remove_dex_secret_variables(environ)
    assert environ == {"PATH": "/bin"}


class _CodecServerAnswerHandler(BaseHTTPRequestHandler):
    status = 200
    body = b""

    def do_GET(self) -> None:
        self.send_response(self.status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, format: str, *args: Any) -> None:
        pass


@pytest.mark.parametrize(
    ("status", "body", "expected"),
    [
        (
            200,
            b'{"configured": true, "endpoint": "http://127.0.0.1:1", "token": "t"}',
            (True, None),
        ),
        (200, b'{"configured": false, "endpoint": "", "token": ""}', (False, None)),
        (404, b"{}", (False, None)),
        (500, b"{}", (False, "HTTP status 500")),
        (200, b"not json", (False, "the answer is not codec server JSON")),
        (
            200,
            b'{"configured": true, "endpoint": ""}',
            (False, "the answer is not codec server JSON"),
        ),
    ],
)
async def test_the_codec_server_answer_tells_not_configured_from_unverified(
    status: int, body: bytes, expected: tuple[bool, str | None]
) -> None:
    handler = type("Handler", (_CodecServerAnswerHandler,), {"status": status, "body": body})
    server = HTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        answer = await _read_codec_server(f"http://127.0.0.1:{server.server_port}")
    finally:
        server.shutdown()
        server.server_close()
    assert (answer.is_configured, answer.unverified_reason) == expected

    (unused_port,) = find_free_ports(1)
    answer = await _read_codec_server(f"http://127.0.0.1:{unused_port}")
    assert (answer.is_configured, answer.unverified_reason) == (False, "the request failed")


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
