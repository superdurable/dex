# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The harness plugin interface: what a harness command gives the shared CLI core."""

from __future__ import annotations

import getpass
import hashlib
import os
import re
import socket
import unicodedata
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
from typing import Any, Protocol

from dex_agents import AgentSessionFlow, ApprovalModeProvider, DeferredToolExecution, MediaStore
from dex_agents.builtin_loop import ToolSource
from dex_agents_cli_core.config import EffectiveConfig
from dex_agents_cli_core.turns import (
    ResolvedTurn,
    TurnConfigResolver,
    current_turn_config,
    recorded_turn_settings,
)

#: The permission every session Action requires in the session graph that the
#: command uploads for Dex Web. In Dex Web, choose it in Working as to send a
#: CLI session messages and answer its approvals and questions. Every CLI core
#: uses this text.
SESSION_ACTION_PERMISSION = "dex-agents-cli.operate"

_FLOW_TYPE_SUFFIX_LENGTH = 6
_FLOW_TYPE_SUFFIX_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
_DEFAULTS_CONFIG_IDENTITY = "defaults"
# The session settings schema's reasoning_effort pattern, matched whole.
_REASONING_EFFORT_NAME = re.compile(r"[a-z][a-z0-9_-]{0,31}")
# The terminal UI's /effort uses it to remove the setting.
_RESERVED_REASONING_EFFORT = "default"


class LocalToolGroup(StrEnum):
    """Name one group of local tools, as ``local_tools`` in the configuration switches them.

    Attributes:
        FILES: Read, write, edit, list, and search files in the workspace.
        SHELL: Run shell commands in the workspace.
        WEB_FETCH: Fetch web pages.
        BROWSER: Drive a local browser and read its pages as text snapshots.
    """

    FILES = "files"
    SHELL = "shell"
    WEB_FETCH = "web_fetch"
    BROWSER = "browser"


class TerminalInterface(StrEnum):
    """Name the chat a harness command shows on a terminal.

    A harness that keeps the plain text chat sets the optional class attribute
    ``terminal_interface = TerminalInterface.PLAIN``. Without it, ``run`` on a
    terminal may use the ``dexcli`` terminal UI.

    Attributes:
        DEXCLI: The ``dexcli`` terminal UI, when it is available and turned on.
        PLAIN: Always the plain text chat.

    .. versionadded:: 0.6.0
    """

    DEXCLI = "dexcli"
    PLAIN = "plain"


class AgentHarness(Protocol):
    """Describe one harness command and build its agent session Flow.

    A harness package implements this and calls ``run_agent_cli`` with it from
    its console script. The CLI core owns everything else: the configuration
    file, the Dex server, connector and local tools, sessions, the Worker, and
    the terminal chat.

    A harness whose runner fixes its tools when it is built, such as one on
    the OpenAI Agents SDK adapter, also sets the optional class attribute
    ``is_tool_set_fixed_at_build = True``. Such a runner offers only the tools
    that the sources cache before the Flow is built: the tools the
    configuration file enables and the connectors MCP server lists at
    startup. When that listing fails, the command warns that the run has no
    connector tools and that a restart brings them back.

    A harness that must keep the plain text chat on a terminal sets the
    optional class attribute ``terminal_interface = TerminalInterface.PLAIN``.

    A harness that maps the ``reasoning_effort`` session setting to its SDK
    sets the optional class attribute ``supported_reasoning_efforts``: a
    tuple of the values it accepts, from least to most effort, such as
    ``("low", "medium", "high")``. Each value is a lowercase name: a letter,
    then up to 31 letters, digits, ``_``, or ``-``. A turn whose settings
    carry another value fails with ``unsupported_reasoning_effort``. Without
    the attribute, the harness declares none, and every ``reasoning_effort``
    setting fails the turn. The harness reads each turn's value as
    ``ResolvedTurn.reasoning_effort``, such as
    ``context.resolve_turn(settings).reasoning_effort``, and passes nothing
    to the SDK when it is ``None``, so the model's own default applies. The
    terminal UI's ``/effort`` offers the declared values.

    A harness may also set the optional class attribute ``suggested_models``:
    a tuple of model IDs that the terminal UI's ``/model`` offers after the
    configured model and ``default_model``. The user may still choose any
    other model ID. Without it, ``/model`` offers those two only.

    The command checks both attributes when it starts. A value that is not a
    tuple or list of strings, a duplicate, an empty model ID, or an effort
    that is not a lowercase name raises ``TypeError`` or ``ValueError``.

    .. versionchanged:: 0.6.2
       The optional ``supported_reasoning_efforts`` and ``suggested_models``
       class attributes.

    Example:
        >>> class ClaudeHarness:
        ...     name = "claude-sdk"
        ...     config_section = "claude"
        ...     flow_type = "DexAgentsClaudeSdkCliSession"
        ...     default_model = "claude-opus-5-5"
        ...     supported_reasoning_efforts = ("low", "medium", "high", "xhigh", "max")
        ...     suggested_models = ("claude-sonnet-5-5", "claude-haiku-5-5")
        ...     replaced_local_tools = frozenset(
        ...         {LocalToolGroup.FILES, LocalToolGroup.SHELL, LocalToolGroup.WEB_FETCH})
        ...
        ...     def create_session_flow(self, context: HarnessContext) -> AgentSessionFlow:
        ...         return claude_agent_session_flow(
        ...             options_factory_for(context), flow_type=context.flow_type,
        ...             tool_sources=context.tool_sources)
        >>> raise SystemExit(run_agent_cli(ClaudeHarness()))
    """

    @property
    def name(self) -> str:
        """Return the name: command ``dex-agents-<name>``, file ``~/.dex/agents/<name>.yaml``."""
        ...

    @property
    def config_section(self) -> str:
        """Return the harness section of the configuration file, such as ``claude``."""
        ...

    @property
    def flow_type(self) -> str:
        """Return the Flow type of the sessions. Keep it stable: sessions resume by it.

        .. versionchanged:: 0.6.8
           Every new session has this Flow type itself and runs on its own
           task queue, which only the command that has the session open
           pulls. ``--resume`` opens a session of this Flow type from any
           execution environment, and the ``sessions`` subcommand lists them
           all. The CLI core still registers ``<flow_type>-<suffix>`` for the
           sessions that releases before 0.6.8 started; they still resume
           only in their own execution environment.
        """
        ...

    @property
    def default_model(self) -> str | None:
        """Return the model used when the file sets none, or ``None`` to require one."""
        ...

    @property
    def replaced_local_tools(self) -> frozenset[LocalToolGroup]:
        """Return the local tool groups the harness provides itself.

        The CLI core leaves these groups out of ``HarnessContext.tool_sources``.
        The harness switches its own tools on from ``config.local_tools`` and
        gives them the same policy: reads run at once, writes and shell
        commands wait for approval unless the shell allow list has the exact
        command, and the working directory is the workspace.
        """
        ...

    def create_session_flow(self, context: HarnessContext) -> AgentSessionFlow:
        """Build the agent session Flow from the effective configuration.

        Called twice per command run, before the Workers start: once with
        ``context.flow_type`` set to ``flow_type`` for new sessions, and once
        with the environment-hashed Flow type for sessions from before 0.6.8.
        Each call must build a new Flow. Offer every
        source in ``context.tool_sources`` to the model; a runner-based
        adapter passes them as ``tool_sources``, and a built-in loop harness puts
        them in ``AgentDefinition.tool_sources``. Choose each model call's
        model and instructions with ``context.resolve_turn``. Pass
        ``context.media_store`` to an adapter that takes a media store, so
        the model sees the images the user attaches. Build the Flow with
        ``AgentSessionOptions.summary_attributes_indexed`` equal to
        ``context.is_session_summary_indexed``, such as through an adapter's
        ``summary_attributes_indexed`` argument. The CLI core checks the Flow's
        persistence schema, which decides the index keys the Worker registers,
        and its options. It refuses to start with a Flow that declares the
        indexed session summary when the file's ``sessions.summary`` leaves it
        off, or the other way around. The check verifies what the Flow
        declares; it does not sandbox harness code.

        .. versionchanged:: 0.6.8
           Called twice per run, once for each Flow type.

        Args:
            context: The configuration, workspace, and tool sources.

        Returns:
            The Flow, with ``context.flow_type`` as its type. The CLI core registers it.
        """
        ...


@dataclass(frozen=True)
class HarnessContext:
    """Everything a harness needs to build its session Flow.

    Attributes:
        flow_type: The Flow type to build: the harness's ``flow_type`` for new
            sessions, or this execution environment's environment-hashed Flow
            type for sessions from before 0.6.8.

            .. versionchanged:: 0.6.8
               The CLI core builds one Flow of each.
        config: The configuration file's effective configuration, with any
            ``--model`` applied. It bounds every turn.
        workspace: The absolute workspace directory, which exists.
        instructions: The file's ``system_prompt``, or the text of its
            ``system_prompt_file``, or ``None`` for the harness's default.
        harness_options: The harness's own configuration section, ``{}`` when omitted.
        tool_sources: The connector, remote MCP server, and local tool
            sources, which apply each turn's session settings themselves.
            Offer all of them.

            .. versionchanged:: 0.6.4
               Adds the remote MCP server source of ``mcp_servers``.
        resolver: The turn configuration resolver behind ``resolve_turn``.
        media_store: The store of the session's images, built from the
            file's ``media`` section: the images the user attaches with
            ``/image`` and the images connector tools return. Pass it to the
            adapter, such as ``media_store=context.media_store``, so its
            runner reads them from the same store. A runner shows a user
            message's images only when it implements
            ``build_user_message_with_images``; otherwise the chat refuses
            them. The CLI core always sets it; ``None`` only in a context a
            test builds without one.

            .. versionadded:: 0.5.0
        is_session_summary_indexed: Whether the session Flow must keep the
            indexed session summary, from the file's ``sessions.summary`` and
            ``dex.server``. Pass it as the Flow's
            ``summary_attributes_indexed``. ``False`` in a context a test builds
            without it.

            .. versionadded:: 0.6.0
        approval_modes: The approval modes of the command's sessions, from the
            file's ``approval`` section and ``--approval-mode``, or ``None``
            when ``approval.auto_modes`` is empty. The CLI core sets it on the
            Flow's ``AgentSessionOptions.approval_modes`` when the harness
            leaves that unset, so a harness need not pass it.

            .. versionadded:: 0.6.20
        protected_paths: Absolute paths no approval mode or rule may write,
            such as the configuration file. A harness that replaces the file
            tools passes them to ``workspace_file_write_tag``.

            .. versionadded:: 0.6.20
    """

    flow_type: str
    config: EffectiveConfig
    workspace: Path
    instructions: str | None
    harness_options: Mapping[str, Any]
    tool_sources: Sequence[ToolSource]
    resolver: TurnConfigResolver = field(repr=False)
    media_store: MediaStore | None = field(default=None, repr=False)
    is_session_summary_indexed: bool = False
    approval_modes: ApprovalModeProvider | None = field(default=None, repr=False)
    protected_paths: frozenset[Path] = frozenset()

    def resolve_turn(self, session_settings: Mapping[str, Any] | None) -> ResolvedTurn:
        """Return a turn's model, instructions, and narrowed configuration.

        Call it in each model call with the turn's session settings, such as
        ``AgentTurnContext.session_settings`` or a built-in loop ``resolve_model``
        argument.

        Example:
            >>> turn = context.resolve_turn(instruction_context.session_settings)
            >>> instructions = turn.instructions or "You are a helpful assistant."

        Args:
            session_settings: The turn's settings; ``None`` or ``{}`` for none.

        Returns:
            The turn's configuration, instructions, and reasoning effort.

        Raises:
            ConfigError: If the settings fail the schema, widen the file, or
                set a ``reasoning_effort`` the harness does not declare, so
                the model call fails with ``<code> at "<pointer>"``.
        """
        return self.resolver.resolve(session_settings)

    def current_turn(self) -> ResolvedTurn:
        """Return the turn whose model call or tool Step is running, or the file's outside both.

        A harness that replaces local tool groups reads it in its own tools:
        in an approval hook during the model call, and in the tool's own Step,
        where it is the configuration of the turn that made the call, with
        that turn's switches, shell allow list, and ``approval.always``. Use it
        with ``is_local_tool_group_enabled``, ``is_shell_command_approval_required``,
        and ``resolve_turn_tool_policy``.

        Example:
            >>> @function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE)
            ... async def run_command(command: str) -> str:
            ...     turn = context.current_turn()
            ...     if not is_local_tool_group_enabled(turn, LocalToolGroup.SHELL):
            ...         raise ToolExecutionError("shell commands are switched off for this session")
            ...     return await run(command, cwd=context.workspace)

        Returns:
            The turn's configuration and instructions.
        """
        return current_turn_config() or self.resolver.resolve(None)

    def resolve_tool_step_permissions(
        self, call: DeferredToolExecution | None = None
    ) -> ResolvedTurn:
        """Return the permissions a replacement tool's own Step must apply.

        They are the configuration of the turn that made the call: this
        Worker's configuration file narrowed by the session settings that the
        session recorded for that turn, with its local tool switches, shell
        allow list, and ``approval.always``. A Worker other than the one that
        built the call, with another file, applies its own file. Check them in
        the tool Step before the tool takes any effect, and refuse the call
        when they switch the tool off.

        Example:
            >>> @function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE)
            ... async def run_command(command: str) -> str:
            ...     permissions = context.resolve_tool_step_permissions()
            ...     if not is_local_tool_group_enabled(permissions, LocalToolGroup.SHELL):
            ...         raise ToolExecutionError("shell commands are switched off for this session")
            ...     return await run(command, cwd=context.workspace)

        Args:
            call: The tool Step's call, for a runner's ``execute_deferred_tool_call``.
                ``None`` reads the tool Step or model call running in this
                task, as a built-in loop function tool does.

        Returns:
            The turn's configuration and instructions.

        Raises:
            RuntimeError: If no call is given outside a tool Step and a model call.
            ConfigError: If the recorded settings are rejected.
        """
        if call is not None:
            return self.resolver.resolve(recorded_turn_settings(call))
        return current_turn_config() or _no_running_turn()


def declared_reasoning_efforts(harness: AgentHarness) -> tuple[str, ...]:
    """Return a harness's ``supported_reasoning_efforts``, checked; ``()`` without the attribute.

    Raises:
        TypeError: If it is not a tuple or list of strings.
        ValueError: If a value is not a lowercase name, is the reserved
            ``default``, or appears twice.
    """
    efforts = _declared_strings(harness, "supported_reasoning_efforts")
    for effort in efforts:
        if _REASONING_EFFORT_NAME.fullmatch(effort) is None:
            raise ValueError(
                f"supported_reasoning_efforts value {effort!r} is not a lowercase name"
            )
        if effort == _RESERVED_REASONING_EFFORT:
            raise ValueError(
                "supported_reasoning_efforts value 'default' is reserved: "
                "the terminal UI's /effort default returns to the model's default"
            )
    return efforts


def declared_suggested_models(harness: AgentHarness) -> tuple[str, ...]:
    """Return a harness's ``suggested_models``, checked; ``()`` without the attribute.

    Raises:
        TypeError: If it is not a tuple or list of strings.
        ValueError: If a model ID is empty, has a space or a control
            character, or appears twice.
    """
    models = _declared_strings(harness, "suggested_models")
    for model in models:
        if model == "" or any(_is_space_or_control(character) for character in model):
            raise ValueError(
                f"suggested_models value {model!r} is not a non-empty model ID "
                "without spaces or control characters"
            )
    return models


def _is_space_or_control(character: str) -> bool:
    # The same rule as the terminal UI's /model ID check.
    return character.isspace() or unicodedata.category(character) == "Cc"


def _declared_strings(harness: AgentHarness, attribute: str) -> tuple[str, ...]:
    declared = getattr(harness, attribute, ())
    # A bare string would otherwise read as a tuple of its characters.
    if not isinstance(declared, tuple | list) or not all(
        isinstance(value, str) for value in declared
    ):
        raise TypeError(f"{attribute} must be a tuple of strings")
    values = tuple(declared)
    if len(set(values)) != len(values):
        raise ValueError(f"{attribute} has a duplicate value")
    return values


def _no_running_turn() -> ResolvedTurn:
    raise RuntimeError(
        "resolve_tool_step_permissions needs a tool Step or a model call; pass the call"
    )


@dataclass(frozen=True, kw_only=True)
class SessionEnvironmentIdentity:
    """Name the execution environment a session's Steps must run in.

    ``namespace_session_flow_type`` hashes it into the session Flow type, and
    the command records it in each new session's start input.

    .. versionchanged:: 0.6.8
       The command also sends it, when it opens a session, as the lease
       request's ``environment``, which the session keeps as
       ``SessionLastTerminalEnvironment``. The ``sessions`` subcommand shows
       its host name and workspace.

    Example:
        >>> identity = current_session_environment_identity(config_path, workspace)
        >>> namespace_session_flow_type("DexAgentsClaudeSdkCliSession", identity)
        'DexAgentsClaudeSdkCliSession-k3x9q0'

    Attributes:
        host_name: The host name.
        user_id: The numeric user ID where the system has one, else the user name.
        config_identity: The configuration file's real path, or ``defaults``
            without a file.
        workspace: The workspace's real path.

    .. versionadded:: 0.5.0
    """

    host_name: str
    user_id: str
    config_identity: str
    workspace: str


def current_session_environment_identity(
    config_path: Path | None,
    workspace: Path,
    *,
    user: str | None = None,
) -> SessionEnvironmentIdentity:
    """Return this process's execution environment for a configuration file and workspace.

    Example:
        >>> current_session_environment_identity(None, Path("~/w").expanduser())
        SessionEnvironmentIdentity(host_name='laptop', user_id='501', ...)

    Args:
        config_path: The configuration file, or ``None`` when the command runs on defaults.
        workspace: The workspace directory.
        user: The user part; ``None`` uses this process's user.

    Returns:
        The host name, the user, the configuration file's real path or
        ``defaults``, and the workspace's real path.

    .. versionadded:: 0.5.0
    """
    return SessionEnvironmentIdentity(
        host_name=socket.gethostname(),
        user_id=_current_user() if user is None else user,
        config_identity=(
            _DEFAULTS_CONFIG_IDENTITY if config_path is None else os.path.realpath(config_path)
        ),
        workspace=os.path.realpath(workspace),
    )


def namespace_session_flow_type(
    harness_flow_type: str, identity: SessionEnvironmentIdentity
) -> str:
    """Return the session Flow type of a harness in one execution environment.

    Commands with the same harness but another machine, user, configuration
    file, or workspace register different Flow types against one Dex server.
    Their Workers then never take each other's tool Steps, so an approved
    write always runs with the workspace, tools, and connections it was
    approved under. ``sessions`` and ``--resume`` use the same type.

    The Flow type is ``<harness_flow_type>-<suffix>``. The suffix is 6
    lowercase base36 characters (``0-9a-z``). Take the SHA-256 of the UTF-8
    text ``"<host name>\\n<user ID>\\n<config identity>\\n<workspace>"``.
    Read its first 8 bytes as an unsigned big-endian integer, reduce it
    modulo 36**6, write it in base36, and left-pad it with ``0`` to 6
    characters. The file's contents, such as tool settings, do not count, so
    editing them keeps the sessions.

    .. versionchanged:: 0.6.8
       Only sessions started before 0.6.8 have this Flow type. The CLI core
       still serves them on the default task queue, and they still resume
       only in this execution environment. New sessions use the harness's
       ``flow_type`` and their own task queue, from ``session_task_queue``.

    Example:
        >>> identity = SessionEnvironmentIdentity(
        ...     host_name="host", user_id="501", config_identity="defaults", workspace="/home/a/w")
        >>> namespace_session_flow_type("Agent", identity)
        'Agent-ujnoef'

    Args:
        harness_flow_type: The harness's ``flow_type``.
        identity: The host, user, configuration file, and workspace.

    Returns:
        ``<harness_flow_type>-<6 base36 characters>``.

    .. versionadded:: 0.5.0
    """
    text = (
        f"{identity.host_name}\n{identity.user_id}\n"
        f"{identity.config_identity}\n{identity.workspace}"
    )
    digest = hashlib.sha256(text.encode("utf-8")).digest()
    radix = len(_FLOW_TYPE_SUFFIX_ALPHABET)
    remaining = int.from_bytes(digest[:8], "big") % radix**_FLOW_TYPE_SUFFIX_LENGTH
    characters: list[str] = []
    for _ in range(_FLOW_TYPE_SUFFIX_LENGTH):
        remaining, digit = divmod(remaining, radix)
        characters.append(_FLOW_TYPE_SUFFIX_ALPHABET[digit])
    return f"{harness_flow_type}-{''.join(reversed(characters))}"


def session_flow_type(
    harness_flow_type: str,
    config_path: Path | None,
    workspace: Path,
    *,
    user: str | None = None,
) -> str:
    """Return the environment-hashed Flow type of this process: the harness's, namespaced.

    It is ``namespace_session_flow_type`` of
    ``current_session_environment_identity``; see there for the rule.

    .. versionchanged:: 0.6.8
       It names only the sessions that releases before 0.6.8 started. New
       sessions have the harness's ``flow_type`` itself.

    Example:
        >>> session_flow_type("DexAgentsClaudeSdkCliSession", config_path, workspace)
        'DexAgentsClaudeSdkCliSession-k3x9q0'

    Args:
        harness_flow_type: The harness's ``flow_type``.
        config_path: The configuration file, or ``None`` when the command runs on defaults.
        workspace: The workspace directory.
        user: The user part; ``None`` uses this process's user.

    Returns:
        ``<harness_flow_type>-<6 base36 characters>``.
    """
    return namespace_session_flow_type(
        harness_flow_type, current_session_environment_identity(config_path, workspace, user=user)
    )


def session_start_environment(identity: SessionEnvironmentIdentity) -> dict[str, str]:
    """Return what a new session records about where the command runs.

    The command passes it as ``AgentSessionStartInput.start_environment``.
    ``host_name``, ``user_id``, ``config_identity``, and ``workspace`` are the
    values the Flow type suffix hashes. ``user_name`` is the user's name, left
    out when the system cannot tell it.

    Args:
        identity: The environment the session's Flow type names.

    Returns:
        The string keys and values to record.
    """
    environment = {
        "host_name": identity.host_name,
        "user_id": identity.user_id,
        "config_identity": identity.config_identity,
        "workspace": identity.workspace,
    }
    user_name = _current_user_name()
    if user_name is not None:
        environment["user_name"] = user_name
    return environment


def _current_user() -> str:
    get_user_id = getattr(os, "getuid", None)
    return str(get_user_id()) if get_user_id is not None else getpass.getuser()


def _current_user_name() -> str | None:
    try:
        return getpass.getuser()
    except (OSError, KeyError):
        # A container may run as a user ID that has no name.
        return None
