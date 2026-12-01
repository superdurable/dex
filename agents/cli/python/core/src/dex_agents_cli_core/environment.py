# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The machine settings of a CLI command: paths and the environment variables it reads.

This is the only module that reads environment variables.
"""

from __future__ import annotations

import contextlib
import os
from collections.abc import Mapping, MutableMapping
from dataclasses import dataclass, field
from pathlib import Path

from dex_agents_cli_core.terminal_ui.contract import (
    AUTH_ENVIRONMENT_NAMES,
    TERMINAL_ENVIRONMENT_NAMES,
)

#: The ``dexcli`` release a command downloads when none is installed.
DEXCLI_VERSION = "1.48.2"
#: Where ``dexcli`` releases are published; each tag is ``cli-v<version>``.
DEXCLI_RELEASE_BASE_URL = "https://github.com/superdurable/dex/releases/download"
#: The ports a running ``dexcli dev`` uses by default.
DEFAULT_DEV_DEX_PORT = 8801
DEFAULT_DEV_WEB_PORT = 8802

#: A ``dexcli`` executable to use instead of searching ``PATH``.
DEXCLI_ENVIRONMENT_VARIABLE = "DEXCLI"
#: The Dex port a command probes for, and passes to, ``dexcli dev``.
DEX_PORT_ENVIRONMENT_VARIABLE = "DEX_AGENTS_DEX_PORT"
#: The Dex Web port a command probes for, and passes to, ``dexcli dev``.
WEB_PORT_ENVIRONMENT_VARIABLE = "DEX_AGENTS_WEB_PORT"
#: A mirror of the ``dexcli`` release downloads.
DEXCLI_DOWNLOAD_URL_ENVIRONMENT_VARIABLE = "DEX_AGENTS_DEXCLI_DOWNLOAD_URL"
#: Set to ``0`` or ``false`` so a command never opens a web browser.
#:
#: .. versionadded:: 0.6.0
OPEN_BROWSER_ENVIRONMENT_VARIABLE = "DEX_AGENTS_OPEN_BROWSER"
#: Seconds a session's terminal lease lasts, from 1 to 3600. Others are ignored.
#: A valid value overrides ``sessions.lease_ttl_seconds`` of the configuration file.
#:
#: .. versionadded:: 0.6.3
#:
#: .. versionchanged:: 0.6.9
#:    It overrides ``sessions.lease_ttl_seconds``.
SESSION_LEASE_TTL_ENVIRONMENT_VARIABLE = "DEX_AGENTS_SESSION_LEASE_TTL_SECONDS"
#: How long a session's terminal lease lasts without a renewal, unless the
#: configuration file or ``DEX_AGENTS_SESSION_LEASE_TTL_SECONDS`` sets it.
#:
#: .. versionadded:: 0.6.3
#:
#: .. versionchanged:: 0.6.9
#:    600 seconds instead of 15.
DEFAULT_SESSION_LEASE_TTL_SECONDS = 600
_MAXIMUM_SESSION_LEASE_TTL_SECONDS = 3600
#: The variables that may give the Dex connection settings, with ``dexcli``'s names.
#:
#: .. versionadded:: 0.6.2
#:
#: .. versionchanged:: 0.6.19
#:    Adds ``DEX_CODEC_KEY_FILE``.
DEX_CONNECTION_ENVIRONMENT_NAMES = (
    "DEX_API_KEY",
    "DEX_TOKEN_URL",
    "DEX_SERVER_ID",
    "DEX_CREDENTIAL",
    "DEX_CREDENTIAL_FILE",
    "DEX_TLS_CA_FILE",
    "DEX_TLS_SERVER_NAME",
    "DEX_CODEC_KEY_FILE",
)
#: The variables that hold a Dex credential or point at one. Only the Worker
#: host and ``dexcli agents-tui`` get them, never a tool, browser, or ``dexcli dev``.
#:
#: .. versionadded:: 0.6.2
DEX_SECRET_ENVIRONMENT_NAMES = ("DEX_API_KEY", "DEX_CREDENTIAL", "DEX_CREDENTIAL_FILE")
#: The variable that names the payload key file, with ``dexcli``'s name.
#:
#: .. versionadded:: 0.6.19
PAYLOAD_KEY_FILE_ENVIRONMENT_VARIABLE = "DEX_CODEC_KEY_FILE"


def remove_dex_secret_variables(environ: MutableMapping[str, str]) -> None:
    """Remove the Dex credential variables, so the child processes a command starts lack them.

    A command calls it on ``os.environ`` right after
    ``CommandEnvironment.from_environment`` kept their values, whether or
    not ``dex.auth`` is set: a shell exported for ``dexcli`` may hold them.
    Shell tools, browsers, downloads, and ``dexcli dev`` then never see a
    credential; the Worker host gets the one variable its mode needs.
    It also removes ``DEX_CODEC_KEY_FILE``: the Worker host gets the key
    file's path in its connection settings, and ``dexcli dev`` in
    ``-codec-key-file``.

    Args:
        environ: The variables to change, such as ``os.environ``.

    .. versionadded:: 0.6.2

    .. versionchanged:: 0.6.19
       Also removes ``DEX_CODEC_KEY_FILE``.
    """
    for name in (*DEX_SECRET_ENVIRONMENT_NAMES, PAYLOAD_KEY_FILE_ENVIRONMENT_VARIABLE):
        environ.pop(name, None)


@dataclass(frozen=True)
class CommandEnvironment:
    """The paths and machine settings one command run uses.

    Attributes:
        home: The home directory; ``~`` in the configuration means it.
        dexcli: The ``dexcli`` executable from ``DEXCLI``, or ``None`` to search.
        dev_dex_port: The Dex port of ``dexcli dev``; 8801 by default.
        dev_web_port: The Dex Web port of ``dexcli dev``; 8802 by default.
        has_custom_dev_ports: Whether either port came from the environment, so
            a started ``dexcli dev`` must use exactly these ports.
        dexcli_version: The ``dexcli`` release to download.
        dexcli_release_base_url: Base URL of the release downloads.
        search_path: The ``PATH`` directories, searched for ``dexcli``.
        is_browser_opening_enabled: Whether an interactive command may open
            Dex Web pages, such as the Connectors page, in a web browser.
            ``DEX_AGENTS_OPEN_BROWSER`` set to ``0`` or ``false`` turns it off;
            any other value, or none, leaves it on.

            .. versionadded:: 0.6.0
        terminal_type: ``TERM``, or ``None`` when it is not set.

            .. versionadded:: 0.6.0
        terminal_variables: The variables the terminal UI may get: the
            terminal, locale, and Dex auth variables that are set.

            .. versionadded:: 0.6.0
        dex_connection_variables: The Dex connection variables that are set
            and not empty after trimming, trimmed. Only the ``dex.auth`` mode
            of the configuration decides which of them a command uses. See
            ``resolve_dex_connection_settings``.

            .. versionadded:: 0.6.2
        session_lease_ttl_seconds: How long the lease that marks a session open
            in this terminal lasts without a renewal; the command renews it
            every third of that. ``DEFAULT_SESSION_LEASE_TTL_SECONDS`` unless
            ``DEX_AGENTS_SESSION_LEASE_TTL_SECONDS`` sets 1 to 3600. A command
            uses ``resolve_session_lease_ttl_seconds``, which also reads the
            configuration file.

            .. versionadded:: 0.6.3
        has_session_lease_ttl_override: Whether
            ``DEX_AGENTS_SESSION_LEASE_TTL_SECONDS`` set a valid TTL, which
            then wins over the configuration file.

            .. versionadded:: 0.6.9
    """

    home: Path
    dexcli: Path | None = None
    dev_dex_port: int = DEFAULT_DEV_DEX_PORT
    dev_web_port: int = DEFAULT_DEV_WEB_PORT
    has_custom_dev_ports: bool = False
    dexcli_version: str = DEXCLI_VERSION
    dexcli_release_base_url: str = DEXCLI_RELEASE_BASE_URL
    search_path: tuple[Path, ...] = ()
    is_browser_opening_enabled: bool = True
    terminal_type: str | None = None
    terminal_variables: Mapping[str, str] = field(default_factory=dict)
    dex_connection_variables: Mapping[str, str] = field(default_factory=dict)
    session_lease_ttl_seconds: int = DEFAULT_SESSION_LEASE_TTL_SECONDS
    has_session_lease_ttl_override: bool = False

    @classmethod
    def from_environment(cls, environ: Mapping[str, str] | None = None) -> CommandEnvironment:
        """Read the settings from environment variables.

        Args:
            environ: The variables; ``None`` reads ``os.environ``.

        Returns:
            The settings.

        Raises:
            ValueError: If a port variable is not a port number.
        """
        values = os.environ if environ is None else environ
        dexcli = values.get(DEXCLI_ENVIRONMENT_VARIABLE)
        dex_port = values.get(DEX_PORT_ENVIRONMENT_VARIABLE)
        web_port = values.get(WEB_PORT_ENVIRONMENT_VARIABLE)
        lease_ttl_override = _parse_session_lease_ttl_override(
            values.get(SESSION_LEASE_TTL_ENVIRONMENT_VARIABLE)
        )
        return cls(
            home=Path(values.get("HOME") or Path.home()),
            dexcli=Path(dexcli) if dexcli else None,
            dev_dex_port=_parse_port(dex_port, DEFAULT_DEV_DEX_PORT),
            dev_web_port=_parse_port(web_port, DEFAULT_DEV_WEB_PORT),
            has_custom_dev_ports=bool(dex_port or web_port),
            dexcli_release_base_url=values.get(DEXCLI_DOWNLOAD_URL_ENVIRONMENT_VARIABLE)
            or DEXCLI_RELEASE_BASE_URL,
            search_path=tuple(
                Path(entry) for entry in values.get("PATH", "").split(os.pathsep) if entry
            ),
            is_browser_opening_enabled=values.get(OPEN_BROWSER_ENVIRONMENT_VARIABLE, "")
            .strip()
            .lower()
            not in ("0", "false"),
            terminal_type=values.get("TERM") or None,
            terminal_variables={
                name: values[name]
                for name in (*TERMINAL_ENVIRONMENT_NAMES, *AUTH_ENVIRONMENT_NAMES)
                if name in values
            },
            dex_connection_variables={
                name: values[name].strip()
                for name in DEX_CONNECTION_ENVIRONMENT_NAMES
                if values.get(name, "").strip()
            },
            session_lease_ttl_seconds=DEFAULT_SESSION_LEASE_TTL_SECONDS
            if lease_ttl_override is None
            else lease_ttl_override,
            has_session_lease_ttl_override=lease_ttl_override is not None,
        )

    def resolve_session_lease_ttl_seconds(self, configured_seconds: int) -> int:
        """Return the session lease TTL a command uses.

        A valid ``DEX_AGENTS_SESSION_LEASE_TTL_SECONDS`` wins; otherwise the
        configuration file's ``sessions.lease_ttl_seconds``, whose default is
        ``DEFAULT_SESSION_LEASE_TTL_SECONDS``.

        Args:
            configured_seconds: ``sessions.lease_ttl_seconds`` of the effective configuration.

        Returns:
            The TTL in seconds.

        .. versionadded:: 0.6.9
        """
        if self.has_session_lease_ttl_override:
            return self.session_lease_ttl_seconds
        return configured_seconds

    @property
    def dex_directory(self) -> Path:
        """Return ``~/.dex``, which ``dexcli dev`` also uses."""
        return self.home / ".dex"

    @property
    def agents_directory(self) -> Path:
        """Return ``~/.dex/agents``: configuration files, logs, and the server state file."""
        return self.dex_directory / "agents"

    @property
    def bin_directory(self) -> Path:
        """Return ``~/.dex/bin``, where a downloaded ``dexcli`` lives."""
        return self.dex_directory / "bin"

    @property
    def dev_server_state_path(self) -> Path:
        """Return the file that records the ``dexcli dev`` a command started."""
        return self.agents_directory / "dexcli-dev.json"

    def expand_path(self, text: str, relative_to: Path) -> Path:
        """Expand a configuration path: a leading ``~`` is home, a relative path is relative.

        Args:
            text: The path as written.
            relative_to: The directory of the configuration file.

        Returns:
            The absolute path.
        """
        if text == "~" or text.startswith("~/"):
            return self.home / text[2:]
        path = Path(text)
        return path if path.is_absolute() else relative_to / path


def _parse_session_lease_ttl_override(text: str | None) -> int | None:
    with contextlib.suppress(ValueError):
        seconds = int((text or "").strip())
        if 1 <= seconds <= _MAXIMUM_SESSION_LEASE_TTL_SECONDS:
            return seconds
    return None


def _parse_port(text: str | None, default: int) -> int:
    if not text:
        return default
    port = int(text)
    if not 0 < port <= 65535:
        raise ValueError(f"{text} is not a port number")
    return port
