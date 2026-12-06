# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Exercise a launcher under Bash with a terminal UI that releases on a delay."""

from __future__ import annotations

import contextlib
import errno
import json
import os
import pty
import re
import select
import shlex
import signal
import sys
import tempfile
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from types import FrameType

from terminal_ui_contract_host import DEFAULT_DESCRIBE

ENTER_ALTERNATE = b"\x1b[?1049h"
LEAVE_ALTERNATE = b"\x1b[?1049l"
PROMPT = b"job-control$ "


def run_terminal_ui(arguments: Sequence[str]) -> None:
    if "--describe" in arguments:
        print(json.dumps(DEFAULT_DESCRIBE))
        return

    descriptor = int(arguments[arguments.index("--channel-fd") + 1])
    with os.fdopen(descriptor, "rb") as channel:
        json.loads(channel.readline())
        signal.signal(signal.SIGTSTP, suspend_terminal_ui)
        os.write(channel.fileno(), b'{"type":"ready"}\n')
        os.write(1, ENTER_ALTERNATE + f"Chat ready {os.getpgrp()}\n".encode())
        for line in sys.stdin:
            if not line.strip():
                break
            os.write(1, b"Chat accepted input\n")
        os.write(1, LEAVE_ALTERNATE)


def suspend_terminal_ui(_signal_number: int, _frame: FrameType | None) -> None:
    time.sleep(0.15)
    os.write(1, LEAVE_ALTERNATE)
    os.kill(os.getpid(), signal.SIGSTOP)
    os.write(1, ENTER_ALTERNATE + b"Chat restored\n")


class ShellTerminal:
    def __init__(self, descriptor: int) -> None:
        self.descriptor = descriptor
        self.output = b""

    def wait_for_output(self, condition: Callable[[bytes], bool], *, after: int = 0) -> None:
        self._read_until(condition, after=after, expect_eof=False)

    def wait_for_eof(self) -> None:
        self._read_until(lambda _: False, after=0, expect_eof=True)

    def _read_until(
        self, condition: Callable[[bytes], bool], *, after: int, expect_eof: bool
    ) -> None:
        deadline = time.monotonic() + 30
        while not condition(self.output[after:]):
            readable, _, _ = select.select(
                [self.descriptor], [], [], max(0, deadline - time.monotonic())
            )
            assert readable, f"Timed out waiting for terminal output: {self.output!r}"
            try:
                chunk = os.read(self.descriptor, 4096)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                chunk = b""
            if not chunk:
                assert expect_eof, f"Unexpected terminal EOF: {self.output!r}"
                return
            self.output += chunk

    def type_line(self, text: bytes) -> None:
        os.write(self.descriptor, text + b"\n")

    def frame(self) -> tuple[bool, bytes]:
        """Replay the screen switches, keeping the previous screen's text and cursor."""
        normal, alternate = b"", b""
        is_alternate = False
        for chunk in re.split(rb"(\x1b\[\?1049[hl])", self.output):
            if chunk == ENTER_ALTERNATE:
                is_alternate, alternate = True, b""
            elif chunk == LEAVE_ALTERNATE:
                is_alternate = False
            elif is_alternate:
                alternate += chunk
            else:
                normal += chunk
        return is_alternate, alternate if is_alternate else normal


def check_suspend_and_resume(terminal: ShellTerminal, launcher: Sequence[str]) -> None:
    terminal.wait_for_output(lambda output: output.endswith(PROMPT))
    terminal.type_line(shlex.join(launcher).encode())
    chat_ready = re.compile(rb"Chat ready (\d+)\r?\n")
    terminal.wait_for_output(lambda output: chat_ready.search(output) is not None)
    ready = chat_ready.search(terminal.output)
    assert ready is not None
    job_group = int(ready[1])
    stopped_output = (LEAVE_ALTERNATE, b"Stopped", PROMPT)
    try:
        for _ in range(2):
            offset = len(terminal.output)
            os.killpg(job_group, signal.SIGTSTP)
            terminal.wait_for_output(
                lambda output: all(token in output for token in stopped_output), after=offset
            )
            is_alternate, frame = terminal.frame()
            assert not is_alternate, terminal.output
            assert frame.split(b"\n")[-1] == PROMPT, terminal.output
            terminal.type_line(b"fg")
            terminal.wait_for_output(lambda output: b"Chat restored" in output, after=offset)
            is_alternate, frame = terminal.frame()
            assert is_alternate and b"Chat restored" in frame, terminal.output
            terminal.type_line(b"check input")
            terminal.wait_for_output(lambda output: b"Chat accepted input" in output, after=offset)

        offset = len(terminal.output)
        terminal.type_line(b"")
        terminal.wait_for_output(lambda output: PROMPT in output, after=offset)
        terminal.type_line(b"exit")
        terminal.wait_for_eof()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(job_group, signal.SIGKILL)
        raise


def run_job_control_test(launcher: Sequence[str]) -> None:
    with tempfile.TemporaryDirectory() as directory:
        dexcli = Path(directory) / "dexcli"
        fake = shlex.join([sys.executable, str(Path(__file__).resolve()), "fake-dexcli"])
        dexcli.write_text(f'#!/bin/sh\nexec {fake} "$@"\n')
        dexcli.chmod(0o755)
        environment = {
            **os.environ,
            "DEXCLI": str(dexcli),
            "PS1": PROMPT.decode(),
            "TERM": "xterm-256color",
            "LC_ALL": "C",
            "BASH_SILENCE_DEPRECATION_WARNING": "1",
        }
        shell_pid, descriptor = pty.fork()
        if shell_pid == 0:
            os.execvpe(
                "bash",
                ["bash", "--noprofile", "--norc", "--noediting", "-i"],
                environment,
            )
        shell_reaped = False
        try:
            check_suspend_and_resume(ShellTerminal(descriptor), launcher)
            _, status = os.waitpid(shell_pid, 0)
            shell_reaped = True
            assert os.waitstatus_to_exitcode(status) == 0
        finally:
            os.close(descriptor)
            if not shell_reaped:
                with contextlib.suppress(ProcessLookupError):
                    os.kill(shell_pid, signal.SIGKILL)
                os.waitpid(shell_pid, 0)


if __name__ == "__main__":
    if sys.argv[1] == "fake-dexcli":
        run_terminal_ui(sys.argv[2:])
    else:
        run_job_control_test(sys.argv[1:])
