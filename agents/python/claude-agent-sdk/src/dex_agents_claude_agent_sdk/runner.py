# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The ``AgentFrameworkRunner`` that runs Claude Agent SDK turns inside Dex Steps."""

from __future__ import annotations

import base64
import json
import os
import re
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Any, cast

from claude_agent_sdk import (
    AssistantMessage,
    ClaudeAgentOptions,
    ClaudeSDKClient,
    HookMatcher,
    Message,
    MirrorErrorMessage,
    ResultMessage,
    SdkMcpTool,
    StreamEvent,
    SystemMessage,
    ToolResultBlock,
    UserMessage,
)
from claude_agent_sdk.types import HookEvent

from dex_agents import (
    OMITTED_OUTPUT_TOOL_RESULT,
    OUTCOME_UNKNOWN_TOOL_RESULT,
    AgentFrameworkRunner,
    AgentImageReference,
    AgentToolCall,
    AgentTurnContext,
    AgentTurnOutcome,
    AgentUsage,
    DeferredToolExecution,
    DeferredToolOutcome,
    FrameworkMessage,
    MediaStore,
    MessageRole,
    ModelCallMetadata,
    ToolCallsRequested,
    ToolCallStatus,
    ToolCallStepOptions,
    ToolExecutionError,
    ToolExecutionResult,
    ToolTaskCancellation,
    ToolTaskPoll,
    ToolTaskPollOutcome,
    TurnCompleted,
    collect_turn_images,
    describe_tool_call_outcome,
    load_images,
)
from dex_agents.builtin_loop import DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT, ToolSource
from dex_agents_claude_agent_sdk.custom_tool_server import build_custom_tool_server
from dex_agents_claude_agent_sdk.session_store import TurnSegmentSessionStore
from dex_agents_claude_agent_sdk.tool_gate import (
    APPROVED_CLI_TOOL_OUTPUT,
    CLAUDE_CODE_BUILT_IN_TOOL_NAMES,
    ClaudeCodeToolPermission,
    ToolCallGate,
    ToolCatalog,
)
from dex_agents_claude_agent_sdk.tool_sources import ToolSourceRouter
from dex_agents_claude_agent_sdk.transcript import (
    TranscriptEntry,
    UnfinishedToolResult,
    answered_running_turn_tool_use_ids,
    build_resume_transcript,
    build_turn_prompt_content,
    build_unfinished_tool_result_entries,
    cli_tool_names_by_tool_use_id,
    decode_run_state,
    encode_run_state,
    encode_user_prompt_item,
    load_session_transcript,
    project_turn_entries,
    tool_result_text,
    with_pending_deferral_last,
)
from dex_agents_claude_agent_sdk.transcript_images import (
    TranscriptImageCodec,
    image_references_in,
)

#: Name of the in-process MCP server that serves custom tools unless you pass another.
DEFAULT_CUSTOM_TOOL_SERVER_NAME = "tools"

_PERMISSION_MODES_THAT_SKIP_THE_ADAPTER = ("acceptEdits", "auto", "bypassPermissions")
AWAIT_INITIALIZE_CLI_FLAG = "await-initialize"
_ADAPTER_OWNED_CLI_FLAGS = (AWAIT_INITIALIZE_CLI_FLAG, "mcp-config", "resume", "session-id")
# Claude Code keys its stored login by this directory; a store resume moves CLAUDE_CONFIG_DIR.
_SECURE_STORAGE_CONFIG_DIR_VARIABLE = "CLAUDE_SECURESTORAGE_CONFIG_DIR"
_CONFIG_DIR_VARIABLE = "CLAUDE_CONFIG_DIR"
_SERVER_NAME_PATTERN = re.compile(r"[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*")
# Claude Code's ModelUsage provider values that have a well-known gen_ai.provider.name.
_GEN_AI_PROVIDER_NAMES = {
    "firstParty": "anthropic",
    "bedrock": "aws.bedrock",
    "mantle": "aws.bedrock",
    "vertex": "gcp.vertex_ai",
}
# A gateway relays requests to a backend that the CLI does not name.
_CLAUDE_PROVIDERS_WITHOUT_GEN_AI_PROVIDER = frozenset({"gateway"})
# The error of a call whose custom tool this Worker lacks.
# The text matches the TypeScript adapter.
_REMOVED_CUSTOM_TOOL_ERROR = "{tool_name} did not run: this Worker no longer offers it."

_running_deferred_tool_execution: ContextVar[DeferredToolExecution | None] = ContextVar(
    "dex_agents_claude_agent_sdk_deferred_tool_execution", default=None
)


@dataclass(frozen=True, kw_only=True)
class ClaudeAgentOptionsContext:
    """Identify the turn segment that asks the options factory for ``ClaudeAgentOptions``.

    ``ClaudeAgentRunner`` calls your options factory once per ``RunModel``
    attempt with this context. Use it to give each session its own working
    directory or sandbox, for example ``cwd=f"/srv/agents/{context.flow_id}"``.
    Keep the result deterministic for a Flow ID: a resumed turn must see the
    same working directory, tools, and model as the attempt that deferred a call.

    Attributes:
        flow_id: Session ID, which is the Flow ID.
        turn_id: ``"turn-<n>"`` of the running turn.
        attempt: One-based ``RunModel`` attempt.
    """

    flow_id: str
    turn_id: str
    attempt: int


#: Builds the application's ``ClaudeAgentOptions`` for one turn segment.
ClaudeAgentOptionsFactory = Callable[[ClaudeAgentOptionsContext], ClaudeAgentOptions]


def current_deferred_tool_execution() -> DeferredToolExecution | None:
    """Return the deferred tool call that the running custom tool handler serves.

    A custom tool handler receives only its arguments, so it cannot see the
    Dex Step that runs it. Call this function inside the handler to read the
    approved record, the attempt, and the session's idempotency key
    ``"<flow_id>/<turn_id>/<tool_call_id>"``, which is the same on every
    attempt. Pass that key to an external system that supports idempotency, so
    an ``IDEMPOTENT_WRITE`` retry has no further effect.

    Example:
        >>> @tool("create_refund", "Refund an order", {"order_id": str})
        ... async def create_refund(arguments):
        ...     execution = current_deferred_tool_execution()
        ...     key = execution.idempotency_key if execution else None
        ...     refund = await payments.refund(arguments["order_id"], idempotency_key=key)
        ...     return {"content": [{"type": "text", "text": f"refunded {refund.id}"}]}

    Returns:
        The ``DeferredToolExecution`` while ``execute_deferred_tool_call`` runs
        the handler in a tool Step, or ``None`` when the handler runs inline
        inside ``RunModel``, as custom READ tools do.
    """
    return _running_deferred_tool_execution.get()


class ClaudeAgentRunner(AgentFrameworkRunner[DeferredToolOutcome]):
    """Run a Claude Agent SDK agent as a durable Dex agent session.

    The Claude Agent SDK runs its agent loop in a Claude Code CLI subprocess
    that cannot stop after one model call, so the runner is a whole-turn
    harness: one ``RunModel`` Step runs a turn segment, from the prompt or a
    deferred tool call to the next deferred call or the final answer. Every
    attempt starts a new CLI process with ``ClaudeSDKClient``. The Dex session
    stores the CLI's transcript entries, and the runner resumes the Claude
    session from them through a ``SessionStore``, so any Worker can run the
    next segment.

    Custom tools, defined with the SDK's ``@tool`` decorator, run in an
    in-process MCP server that the runner creates. A PreToolUse hook applies
    the session's tool policies to every call. Custom READ calls without
    approval run inline, because each deferral restarts the CLI and costs one
    more model call. Every other custom tool call is deferred: the CLI stops
    the segment, the session runs the call once in its own tool Step, possibly
    after approval, and the resumed CLI receives the recorded result instead
    of running the tool again. Only one call per segment leaves the turn;
    later deferrable calls in the same segment are refused and the model
    calls them again. Tools that run inside the CLI, such as ``Bash``, ``Write``, or
    ``Edit``, cannot be recorded. They defer only when their policy requires
    approval, run inside the resumed turn after approval, and are
    at-least-once: a crash during ``RunModel`` can run them again.

    Your own PreToolUse hooks do not run for a resumed call that already has a
    final record. An approved tool that runs inside the CLI runs with its
    recorded arguments, the input your hooks produced and the approval saw.

    .. versionchanged:: 0.4.0
        Application PreToolUse hooks are skipped for a resumed call with a
        final record, and an approved CLI tool runs its recorded arguments.

    Tool sources, such as ``ConnectorToolSource``, add tools that the same
    in-process server offers under the source's name, description, and JSON
    Schema. Every call of a source tool is deferred, reads included, and runs
    once in its own tool Step through the source that built it. The source
    picks the effect class, the approval, and the tool Step's timeout and
    retry policy, so connector operations keep their Call ID, fence, branch
    mapping, and result bound. Because one call per segment leaves the turn,
    writes of one reply run one at a time in the model's order: a later
    deferrable call is refused, and the model sees the earlier result before
    it calls again.

    A source call can start a tool task: its ``execute_deferred_tool_call``
    returns ``ToolTaskStarted``, and the session polls the task on a Timer
    through ``poll_tool_task`` until the source returns its result, which the
    resumed Claude session receives. ``McpToolSource`` hands its Streamable
    HTTP tasks to the session this way. ``cancel_turn`` abandons a running
    task and cancels it through ``cancel_tool_task``.

    .. versionchanged:: 0.6.6
        The runner polls and cancels tool tasks of its sources.

    With a ``media_store``, the runner takes images. A user message's images
    reach the model as Claude ``image`` blocks after its text, and a tool
    result's images as ``image`` blocks inside its ``tool_result``. The
    session stores only references: the runner swaps image bytes for
    references before it stores a transcript entry and loads them again when
    the CLI resumes the session. Without a store, the runner has no
    ``build_user_message_with_images``, so the session refuses images.

    .. versionchanged:: 0.5.0
        The runner takes images with a ``media_store``.

    .. versionchanged:: 0.6.0
        The runner sets ``CLAUDE_SECURESTORAGE_CONFIG_DIR`` in ``env``, so a
        later turn keeps a stored Claude Code login.

    Most applications use ``claude_agent_session_flow`` instead of
    constructing the runner directly.

    Example:
        >>> runner = ClaudeAgentRunner(
        ...     lambda context: ClaudeAgentOptions(
        ...         model="claude-sonnet-5", cwd=f"/srv/agents/{context.flow_id}",
        ...         setting_sources=[]),
        ...     [lookup_order, create_refund],
        ... )
        >>> flow = AgentSessionFlow(runner, flow_type="SupportAgent")

    The runner sets ``mcp_servers[custom_tool_server_name]``, a PreToolUse
    hook, ``can_use_tool``, ``session_store``, ``resume``,
    ``include_partial_messages``, and the ``--await-initialize`` CLI flag in
    ``extra_args`` on the options your factory returns. It also adds
    ``CLAUDE_SECURESTORAGE_CONFIG_DIR`` to ``env`` unless your ``env`` or the
    Worker's environment sets it. The value is the effective
    ``CLAUDE_CONFIG_DIR``, or ``""`` without one. The SDK resumes a session
    from a temporary ``CLAUDE_CONFIG_DIR``, and the variable keeps the CLI on
    the login that Claude Code stored, such as the macOS
    Keychain entry. A turn
    attempt fails with ``ValueError`` when the factory sets ``can_use_tool``,
    ``permission_prompt_tool_name``, ``session_store``, ``resume``,
    ``session_id``, ``continue_conversation``, ``fork_session``,
    ``resume_session_at``, ``resume_drops_turn``, or
    ``enable_file_checkpointing``, or puts ``await-initialize``,
    ``mcp-config``, ``resume``, or ``session-id`` in ``extra_args``; when ``permission_mode`` is
    ``"bypassPermissions"``, ``"acceptEdits"``, or ``"auto"``; when
    ``mcp_servers`` is not a dict or already uses the custom tool server name;
    when an ``allowed_tools`` entry names a tool whose calls must defer, such
    as any source tool; or when a source lists a tool whose name repeats a
    custom tool, a Claude Code tool, or another source's tool.
    """

    def __init__(
        self,
        options_factory: ClaudeAgentOptionsFactory,
        custom_tools: Sequence[SdkMcpTool[Any]] = (),
        *,
        custom_tool_server_name: str = DEFAULT_CUSTOM_TOOL_SERVER_NAME,
        tool_sources: Sequence[ToolSource] = (),
        tool_source_listing_timeout: timedelta = DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
        claude_code_tool_permission: ClaudeCodeToolPermission | None = None,
        media_store: MediaStore | None = None,
    ) -> None:
        """Create a runner for one agent.

        Args:
            options_factory: Returns the application's ``ClaudeAgentOptions``
                for one turn segment, such as the model, system prompt,
                ``cwd``, built-in ``tools``, ``disallowed_tools``, external
                ``mcp_servers``, and ``env``. It runs on the Worker for every
                ``RunModel`` attempt.
            custom_tools: Tools created with ``claude_agent_sdk.tool``. Their
                MCP annotations classify them when no explicit policy exists:
                ``readOnlyHint`` means ``READ`` and ``idempotentHint`` means
                ``IDEMPOTENT_WRITE``. Policies use the tool's own name, such as
                ``"create_refund"``, not ``"mcp__tools__create_refund"``.
            custom_tool_server_name: Name of the in-process MCP server. The
                model sees custom tools as ``mcp__<name>__<tool>``. Defaults to
                ``"tools"``.
            tool_sources: Tool sources, such as ``ConnectorToolSource``, whose
                tools the runner lists in every ``RunModel`` attempt and serves
                from the custom tool server after the custom tools. Each source
                has a unique ``source_name``, which the runner stores with every
                call it builds, so the tool Step reaches that source on any
                Worker. Every call of a source tool defers, waits for approval
                when the source's policy asks, and runs in its own tool Step
                through the source's ``execute_deferred_tool_call``, with the
                Step options of its ``tool_call_step_options``. Policies and
                records use the tool's own name. A call that returns
                ``ToolTaskStarted`` waits for its task: the session polls it
                through the source's ``poll_tool_task`` and cancels it through
                the source's ``cancel_tool_task`` when ``cancel_turn``
                abandons it. Defaults to none.

                .. versionadded:: 0.4.0

                .. versionchanged:: 0.6.6
                    The runner polls and cancels the sources' tool tasks.
            tool_source_listing_timeout: How long one ``RunModel`` attempt
                waits for each source's ``list_tools``. A source that fails or
                takes longer offers no tools in that attempt. Defaults to 10
                seconds.

                .. versionadded:: 0.4.0
            claude_code_tool_permission: Decides each new call of a tool that
                runs inside the Claude Code CLI from its input: a
                ``ToolPolicy`` for that call, ``ClaudeCodeToolDenial`` to
                refuse it, or ``None`` for the session's policies. Use it when
                one tool needs different approval per call, such as ``Bash``
                commands on an allow list, or must stay inside a directory.
                The ``allowed_tools`` check keeps using the session's
                policies. Defaults to none: every call uses the session's
                policies.

                .. versionadded:: 0.5.0
            media_store: The store that holds the session's images, such as
                ``S3MediaStore`` or ``LocalDirectoryMediaStore``. Use the
                store your clients upload to, on every Worker of the Flow
                type. With a store, the runner implements
                ``build_user_message_with_images``, so the session accepts
                images in user messages. Every ``RunModel`` attempt reads the
                session's images from it, and the runner uploads to it every
                image the CLI produces itself, such as one an inline tool
                returns, so stored image blocks hold references. A deferred
                custom tool's ``image`` content is uploaded too and recorded as
                ``ToolExecutionResult.images``. A store read failure fails the
                attempt, which the ``RunModel`` retry policy retries.
                ``None``, the default, keeps images out: the session refuses
                user messages with images.

                .. versionadded:: 0.5.0

        Raises:
            ValueError: If the server name is not letters, digits, ``-``, and
                single underscores, two custom tools share a name, a custom
                tool uses a name in ``CLAUDE_CODE_BUILT_IN_TOOL_NAMES``, two
                tool sources share a ``source_name``, a source's
                ``declared_tool_names`` repeat a custom tool, a Claude Code
                tool, or another source's tool, or
                ``tool_source_listing_timeout`` is not positive.
            TypeError: If a tool source lacks a ``ToolSource`` method or a
                non-blank ``source_name``.
        """
        if not _SERVER_NAME_PATTERN.fullmatch(custom_tool_server_name):
            raise ValueError(
                "custom_tool_server_name must be letters, digits, '-', and single underscores"
            )
        self._options_factory = options_factory
        self._claude_code_tool_permission = claude_code_tool_permission
        self._tool_catalog = ToolCatalog(list(custom_tools), custom_tool_server_name)
        self._tool_sources = ToolSourceRouter(
            list(tool_sources),
            tool_source_listing_timeout,
            {custom_tool.name for custom_tool in custom_tools} | CLAUDE_CODE_BUILT_IN_TOOL_NAMES,
        )
        self._media_store = media_store
        # The session takes images only from a runner that has this method.
        if media_store is not None:
            self.build_user_message_with_images = self._build_user_message_with_images

    def describe_model_visible_tool_output(self, tool_call: AgentToolCall) -> str | None:
        """Return the result text the model sees for a succeeded call, for tool call notes.

        The CLI runs PostToolUse hooks on a custom tool's or a tool source's
        result, and their ``updatedToolOutput`` or ``updatedMCPToolOutput`` may
        replace what the model sees. Hooks come from the options and from settings files, which
        ``setting_sources`` and managed settings control, so the runner cannot
        prove that none applies. Such a record gets ``None``, and a note shows
        the core's omitted-output text. An approved Claude Code tool's record
        holds ``APPROVED_CLI_TOOL_OUTPUT`` instead of a result, which holds no
        tool output, so it gets that text. Records of other statuses get
        ``None``, and the core builds their text.

        .. versionadded:: 0.6.20

        Args:
            tool_call: A final record.

        Returns:
            ``describe_tool_call_outcome(tool_call)`` for an approved Claude
            Code tool's succeeded record, otherwise ``None``.
        """
        if (
            tool_call.status is not ToolCallStatus.SUCCEEDED
            or tool_call.output != APPROVED_CLI_TOOL_OUTPUT
        ):
            return None
        return describe_tool_call_outcome(tool_call)

    def build_user_message(self, text: str) -> FrameworkMessage:
        """Store user text, or a turn-failure note, as a prompt for the CLI.

        The session calls it for every user message and for the note it stores
        after a failed turn that ran tools. The next turn sends every such text
        the CLI has not seen yet, oldest first, as its prompt. The CLI then
        records its own copy in the transcript, so a text reaches it only once.

        Args:
            text: The user message text.

        Returns:
            A ``MessageRole.USER`` message whose ``framework_item`` is
            ``{"kind": "user_prompt", "text": text}``.
        """
        return FrameworkMessage(
            role=MessageRole.USER, text=text, framework_item=encode_user_prompt_item(text)
        )

    def _build_user_message_with_images(
        self, text: str, images: Sequence[AgentImageReference]
    ) -> FrameworkMessage:
        """Store user text and its images as a prompt for the CLI.

        Bound as ``build_user_message_with_images`` only when the runner has a
        media store. The next turn's prompt sends the text, then each image
        as a Claude ``image`` block with the bytes read from the store, in
        reference order.

        Args:
            text: The user message text.
            images: The message's images.

        Returns:
            A ``MessageRole.USER`` message whose ``framework_item`` is
            ``{"kind": "user_prompt", "text": text, "images": [...]}``, each
            image as its ``AgentImageReference`` fields.
        """
        return FrameworkMessage(
            role=MessageRole.USER, text=text, framework_item=encode_user_prompt_item(text, images)
        )

    async def run_model_step(self, turn: AgentTurnContext) -> AgentTurnOutcome:
        """Run or resume one turn segment in a new Claude Code CLI process.

        The Claude Agent SDK is a whole-turn harness: the CLI makes every model
        call of the segment and runs inline tools itself, so one ``RunModel``
        Step covers the segment until the CLI defers a tool call or answers.

        A first segment resumes the Claude session from the transcript of
        earlier turns and sends the turn's prompt. When failed turns left
        prompts or turn-failure notes that no transcript contains, the prompt is
        one text block per stored text, oldest first, ending with this turn's
        prompt. A resumed segment sends no prompt: the CLI finds the pending
        deferred call in the transcript, runs PreToolUse for it again, which now
        answers from the final record, and continues with a hidden "Continue
        from where you left off." message.

        Every segment also answers each tool use of an ended turn that has no
        result, with ``OUTCOME_UNKNOWN_TOOL_RESULT``. Only a Worker without
        ``build_unfinished_turn_messages``, such as adapter 0.6.11, ends a turn
        that way after another Worker stored its deferral. Without the answer,
        the CLI would resume that call as a pending deferral and fill in its
        own missing-result text. The segment stores a new answer before its own
        messages. The CLI always gets each answer right after its tool use, and
        no deferral attachment of an answered call.

        .. versionchanged:: 0.6.12
            ``ToolCallsRequested`` stores the turn so far in ``new_messages``
            instead of keeping it in the run state, ``TurnCompleted`` holds
            only what the turn has not stored yet, and every segment answers
            the open tool uses of ended turns.

        .. versionchanged:: 0.6.15
            A custom tool that the turn deferred but this Worker no longer
            has, such as one a deploy renamed, is served replay-only, so the
            resumed CLI receives the call's recorded result.

        Args:
            turn: Committed session state for this segment.

        Returns:
            ``ToolCallsRequested`` with the one call the CLI deferred, the
            Claude session ID as run state, and the segment's transcript
            entries grouped into ``new_messages``; otherwise ``TurnCompleted``
            with the segment's transcript entries grouped into messages. New
            answers of ended turns' tool uses come first in either, then
            entries that an earlier adapter's run state still holds.

        Raises:
            ValueError: If the options factory returned unsupported options,
                or a tool source listed a name that another tool uses.
            RuntimeError: If the CLI reported an error result, ended without a
                result, deferred a call the adapter did not defer, called a
                Claude Code tool that shares a custom tool's name, or its
                transcript could not be stored.
        """
        committed_transcript = load_session_transcript(turn.messages)
        prompt_content: str | list[dict[str, Any]] | None
        if turn.framework_run_state is None:
            session_id = committed_transcript.session_id
            earlier_turn_entries: list[TranscriptEntry] = []
            prompt_content = build_turn_prompt_content(turn.messages, turn.turn_id)
        else:
            suspended_turn = decode_run_state(turn.framework_run_state)
            session_id = suspended_turn.session_id
            earlier_turn_entries = suspended_turn.turn_entries
            prompt_content = None
        resume_transcript = build_resume_transcript(
            committed_transcript.session_id,
            [*committed_transcript.entries, *earlier_turn_entries],
            load_session_transcript(
                message for message in turn.messages if message.turn_id != turn.turn_id
            ).entries,
            OUTCOME_UNKNOWN_TOOL_RESULT,
        )
        stored_entries = (
            with_pending_deferral_last(resume_transcript.entries)
            if prompt_content is None
            else resume_transcript.entries
        )
        image_codec = self._transcript_image_codec(turn, [stored_entries, prompt_content])
        session_store = TurnSegmentSessionStore(session_id, stored_entries, image_codec)
        running_turn_entries = [
            *load_session_transcript(
                message for message in turn.messages if message.turn_id == turn.turn_id
            ).entries,
            *earlier_turn_entries,
        ]
        # A source's listing may lack a tool the turn already called; its record must still replay.
        tool_catalog = self._tool_catalog.with_source_tools(
            await self._tool_sources.list_source_tools(),
            replay_only_tool_names={
                record.tool_name
                for record in turn.tool_calls.values()
                if self._tool_sources.is_source_call(record)
            },
            removed_custom_tool_names=self._removed_custom_tool_names(turn, running_turn_entries),
        )
        tool_call_gate = ToolCallGate(
            turn,
            tool_catalog,
            # Records belong to the running turn; an earlier turn's result answers none of them.
            answered_running_turn_tool_use_ids(
                committed_transcript.session_id, running_turn_entries
            ),
            self._claude_code_tool_permission,
            await self._load_recorded_tool_images(turn),
        )
        options = self._build_turn_options(
            turn, session_id, session_store, tool_catalog, tool_call_gate
        )
        observer = _TurnSegmentObserver(turn, tool_call_gate)
        # The client keeps stdin open without a prompt, so the CLI can resume a deferred call.
        client = ClaudeSDKClient(options)
        try:
            await client.connect()
            if prompt_content is not None:
                if image_codec is not None:
                    prompt_content = await image_codec.restore_image_bytes(prompt_content)
                await client.query(_single_user_message(prompt_content))
            async for message in client.receive_response():
                observer.observe(message)
        finally:
            try:
                await client.disconnect()
            finally:
                tool_call_gate.finish_unreported_tool_calls()
        result = observer.successful_result()
        if tool_call_gate.built_in_tool_name_collisions:
            raise RuntimeError(
                "Claude Code tools share names with custom tools: "
                + ", ".join(sorted(tool_call_gate.built_in_tool_name_collisions))
            )
        segment_session_id, segment_entries = session_store.take_segment_transcript()
        # A run state from adapter 0.6.11 or earlier holds the turn's unstored entries so far.
        unstored_turn_entries = [
            *resume_transcript.new_answer_entries,
            *earlier_turn_entries,
            *segment_entries,
        ]
        new_messages = project_turn_entries(
            segment_session_id,
            unstored_turn_entries,
            tool_catalog.policy_tool_name,
            committed_transcript.entries,
        )
        usage = observer.usage(result)
        model_call_metadata = observer.model_call_metadata(result, options.model)
        if result.deferred_tool_use is not None:
            return ToolCallsRequested(
                framework_run_state=encode_run_state(segment_session_id, []),
                tool_calls=[tool_call_gate.deferred_tool_call(result.deferred_tool_use)],
                usage=usage,
                model_call_metadata=model_call_metadata,
                new_messages=new_messages,
            )
        return TurnCompleted(
            new_messages=new_messages, usage=usage, model_call_metadata=model_call_metadata
        )

    def build_unfinished_turn_messages(self, turn: AgentTurnContext) -> list[FrameworkMessage]:
        """Return the transcript messages that a turn ending without a final answer still needs.

        The session calls it when the user steers or cancels a turn, and when a
        turn fails. Each ``RunModel`` that defers a call stores the turn's
        transcript so far, so most of the turn is already stored. This method
        adds a tool result for every tool use of the turn that has none, which
        is usually the last deferred call. The result comes from the call's
        final record: its failure, or its rejection, such as the steering or
        cancellation result. A succeeded custom or source tool gets
        ``OMITTED_OUTPUT_TOOL_RESULT`` without images, because the CLI's
        PostToolUse hooks, which may replace the output, run only when the
        resumed CLI receives it. A tool that runs inside the CLI, such
        as ``Bash``, gets ``OUTCOME_UNKNOWN_TOOL_RESULT``, because a failed
        ``RunModel`` attempt may have run it. A tool use without a final record
        gets the same text. Each result is a Claude Code tool result entry, so
        the next turn resumes a complete Claude session: the model sees what
        ran and its result, and nothing resumes the abandoned call.

        The method reads only the turn's stored messages, its run state, and its
        records, so it returns the same messages for the same committed state.
        Each entry's ``uuid`` derives from the Claude session ID, the uuid of
        the tool use's assistant entry, and the tool use ID, so the TypeScript
        adapter builds the same entries, and a tool use ID that a later turn
        reuses gets a different entry. Applications call it only in tests.

        .. versionadded:: 0.6.12

        .. versionchanged:: 0.6.20
           A succeeded custom or source tool gets
           ``OMITTED_OUTPUT_TOOL_RESULT`` instead of its output.

        Example:
            >>> runner = ClaudeAgentRunner(build_options, [publish])
            >>> messages = runner.build_unfinished_turn_messages(ended_turn)
            >>> messages[-1].tool_output == OMITTED_OUTPUT_TOOL_RESULT
            True

        Args:
            turn: The ended turn, with its stored messages, its run state, and
                its final records.

        Returns:
            The turn's entries that are not stored yet, from an earlier
            adapter's run state, followed by one ``MessageRole.TOOL`` message
            per tool use without a result; an empty list when every tool use
            has a result or the turn stored no transcript. Each
            ``framework_item`` is a ``claude_transcript`` item.

        Raises:
            ValueError: If the run state has an unsupported version.
            KeyError: If a stored transcript item or the run state lacks a
                field. The session then stores its note instead.
            LookupError: If a tool source built one of the turn's calls, but no
                source of that name is configured on this Worker. The session
                then stores its note instead.
        """
        stored_turn_transcript = load_session_transcript(
            message for message in turn.messages if message.turn_id == turn.turn_id
        )
        suspended_turn = (
            None if turn.framework_run_state is None else decode_run_state(turn.framework_run_state)
        )
        session_id = (
            stored_turn_transcript.session_id
            if suspended_turn is None
            else suspended_turn.session_id
        )
        unstored_turn_entries = [] if suspended_turn is None else suspended_turn.turn_entries
        turn_entries = [*stored_turn_transcript.entries, *unstored_turn_entries]
        if session_id is None or not turn_entries:
            return []
        tool_catalog = self._tool_catalog.with_source_tools(
            {},
            replay_only_tool_names={
                record.tool_name
                for record in turn.tool_calls.values()
                if self._tool_sources.is_source_call(record)
            },
            removed_custom_tool_names=self._removed_custom_tool_names(turn, turn_entries),
        )
        result_entries = build_unfinished_tool_result_entries(
            session_id,
            turn_entries,
            lambda tool_use: self._describe_unfinished_tool_result(
                turn.recorded_tool_call(tool_use.tool_use_id), tool_catalog
            ),
        )
        return project_turn_entries(
            session_id,
            [*unstored_turn_entries, *result_entries],
            tool_catalog.policy_tool_name,
            stored_turn_transcript.entries,
        )

    def _removed_custom_tool_names(
        self, turn: AgentTurnContext, running_turn_entries: Sequence[TranscriptEntry]
    ) -> set[str]:
        """Return the custom tools the turn called that this Worker no longer has, by record."""
        cli_tool_names = cli_tool_names_by_tool_use_id(running_turn_entries)
        return {
            record.tool_name
            for record in turn.tool_calls.values()
            if not self._tool_sources.is_source_call(record)
            and self._tool_catalog.custom_tool(record.tool_name) is None
            and cli_tool_names.get(record.tool_call_id)
            == self._tool_catalog.cli_tool_name_of_custom_tool(record.tool_name)
        }

    def _describe_unfinished_tool_result(
        self, record: AgentToolCall | None, tool_catalog: ToolCatalog
    ) -> UnfinishedToolResult:
        if record is None or not record.status.is_final:
            return UnfinishedToolResult(OUTCOME_UNKNOWN_TOOL_RESULT, is_error=True)
        if record.status is not ToolCallStatus.SUCCEEDED:
            return UnfinishedToolResult(describe_tool_call_outcome(record), is_error=True)
        is_cli_tool_call = (
            self._tool_sources.route(record) is None
            and self._tool_catalog.custom_tool(record.tool_name) is None
            and not (
                tool_catalog.is_removed_custom_tool(record.tool_name)
                and record.output != APPROVED_CLI_TOOL_OUTPUT
            )
        )
        # An approved CLI tool runs only in the resumed CLI, which may have run it before failing.
        if is_cli_tool_call:
            return UnfinishedToolResult(OUTCOME_UNKNOWN_TOOL_RESULT, is_error=True)
        # PostToolUse hooks may replace the output, and they run only when the CLI receives it.
        return UnfinishedToolResult(OMITTED_OUTPUT_TOOL_RESULT, is_error=False)

    async def execute_deferred_tool_call(self, call: DeferredToolExecution) -> DeferredToolOutcome:
        """Run one deferred call outside the CLI, in its own tool Step.

        A call that a tool source built goes to that source, found by the
        source name stored with the call, with the source's own reference and
        the tool Step's live context. A custom tool's arguments are validated
        against its input schema, and then its handler runs once;
        ``current_deferred_tool_execution`` returns ``call`` inside it. A tool
        that runs inside the CLI is only marked approved here; the resumed turn
        runs it.

        A call whose custom tool this Worker no longer has, because a deploy
        renamed or removed it, cannot run here. When the call needed no
        approval, it can only be such a custom tool, because a tool that runs
        inside the CLI defers only for approval. That call raises
        ``ToolExecutionError`` with the text "<tool> did not run: this Worker
        no longer offers it." The session then applies its rule for a
        refusal: the first attempt records ``FAILED``, and the model reads the
        text. A retry records ``OUTCOME_UNKNOWN``, because an earlier attempt
        may have run the tool. The resumed CLI receives that record. A call
        that needed approval cannot be told from a tool that runs inside the
        CLI, so it is still marked approved.

        .. versionchanged:: 0.6.18
            A call without approval whose custom tool this Worker no longer
            has raises ``ToolExecutionError``. Before, it returned
            ``APPROVED_CLI_TOOL_OUTPUT``, and the call's record said
            ``SUCCEEDED`` while the model read that its outcome was unknown.

        Args:
            call: The approved record and its idempotency key.

        Returns:
            The source's outcome; the custom tool's text output; or
            ``APPROVED_CLI_TOOL_OUTPUT`` with ``is_finished_by_resumed_turn``
            for a tool that runs inside the CLI, whose ``tool_call_finished``
            the resumed turn writes from the CLI's result.
            Non-text content of a custom tool is replaced by a short
            placeholder. With a media store, its ``image`` content is uploaded
            and returned as ``images`` instead.

        Raises:
            ToolExecutionError: The arguments do not match the tool's input
                schema, the custom tool returned ``is_error``, or the source
                raised it, or a call without approval finds no custom tool of
                its name on this Worker. The model sees the text, unless a
                retry records ``OUTCOME_UNKNOWN``; see ``ToolExecutionError``.
            ToolOutcomeUnknownError: The source cannot tell whether the call
                took effect. The session records ``OUTCOME_UNKNOWN``.
            LookupError: A source built the call, but no source of that name
                is configured on this Worker, so the effect class decides.
            Exception: Any exception the handler or source raises fails the
                Step attempt. An ``IDEMPOTENT_WRITE`` call retries; once its
                attempts run out, or at once for a single-attempt call, the
                session records ``OUTCOME_UNKNOWN``.
        """
        record = call.tool_call
        # Before the custom tool lookup: a source call must never record the CLI placeholder.
        routed = self._tool_sources.route(record)
        if routed is not None:
            source, reference = routed
            return await source.execute_deferred_tool_call(
                replace(call, tool_call=replace(record, tool_source_reference=reference))
            )
        custom_tool = self._tool_catalog.custom_tool(record.tool_name)
        if custom_tool is None:
            # Claude Code tools defer only for approval, so this was a custom tool a deploy removed.
            if not record.requires_approval:
                raise ToolExecutionError(
                    _REMOVED_CUSTOM_TOOL_ERROR.format(tool_name=record.tool_name)
                )
            return ToolExecutionResult(
                output=APPROVED_CLI_TOOL_OUTPUT, is_finished_by_resumed_turn=True
            )
        arguments = json.loads(record.arguments)
        validation_error = self._tool_catalog.validate_custom_tool_input(
            record.tool_name, arguments
        )
        if validation_error is not None:
            raise ToolExecutionError(validation_error)
        token = _running_deferred_tool_execution.set(call)
        try:
            result = await custom_tool.handler(arguments)
        finally:
            _running_deferred_tool_execution.reset(token)
        content = list(result.get("content", []))
        images: list[AgentImageReference] = []
        if self._media_store is not None and not result.get("is_error"):
            images = [
                await self._media_store.put_image(base64.b64decode(block["data"], validate=True))
                for block in content
                if _is_mcp_image_content(block)
            ]
            content = [block for block in content if not _is_mcp_image_content(block)]
        text = tool_result_text(content)
        if result.get("is_error"):
            raise ToolExecutionError(text)
        return ToolExecutionResult(output=text, images=images)

    async def poll_tool_task(self, poll: ToolTaskPoll) -> ToolTaskPollOutcome:
        """Poll a tool source's task once, through the source that built the call.

        A source call whose ``execute_deferred_tool_call`` returns
        ``ToolTaskStarted`` records ``WAITING_FOR_TASK``. The session's
        ``PollToolTask`` Step then calls this method after each poll interval,
        on any Worker, until the source returns a result. The resumed Claude
        session receives that result as the call's ``tool_result``.

        .. versionadded:: 0.6.6

        Args:
            poll: The call's record and its idempotency key from ``PollToolTask``.

        Returns:
            The source's ``poll_tool_task`` outcome: ``ToolExecutionResult``
            when the task finished, ``ToolTaskPending`` while it runs, or
            ``ToolInputRequested`` when it needs the user's answer.

        Raises:
            LookupError: If no tool source built the call, or the source that
                built it is not configured on this Worker. The task may still
                run, so ``PollToolTask`` retries and then records the call by
                its effect.
            ToolExecutionError: The source reports that the task failed. The
                session records ``FAILED``.
            ToolOutcomeUnknownError: The source cannot tell whether the task
                took effect. The session records ``OUTCOME_UNKNOWN``.
            Exception: Any other exception the source raises fails the poll
                attempt.
        """
        record = poll.tool_call
        routed = self._tool_sources.route(record)
        if routed is None:
            raise LookupError(f"no tool source built the call of tool {record.tool_name}")
        source, reference = routed
        return await source.poll_tool_task(
            replace(poll, tool_call=replace(record, tool_source_reference=reference))
        )

    async def cancel_tool_task(self, cancellation: ToolTaskCancellation) -> None:
        """Cancel a tool source's task that ``cancel_turn`` abandoned.

        The session's ``CancelToolTask`` Step calls this method best-effort
        with the call's record, whose ``cancellation_reason`` is
        ``TURN_CANCELLED``, and then records the call ``OUTCOME_UNKNOWN``.
        The source that built the call gets it with its own reference. A
        source without ``cancel_tool_task`` leaves its task running.

        .. versionadded:: 0.6.6

        Args:
            cancellation: The abandoned call's record from ``CancelToolTask``.

        Raises:
            LookupError: If no tool source built the call, or the source that
                built it is not configured on this Worker. ``CancelToolTask``
                retries and then records the call ``OUTCOME_UNKNOWN``.
            Exception: What the source raises.
        """
        record = cancellation.tool_call
        routed = self._tool_sources.route(record)
        if routed is None:
            raise LookupError(f"no tool source built the call of tool {record.tool_name}")
        source, reference = routed
        cancel = getattr(source, "cancel_tool_task", None)
        if cancel is None:
            return
        await cancel(
            replace(cancellation, tool_call=replace(record, tool_source_reference=reference))
        )

    def tool_call_step_options(self, tool_call: AgentToolCall) -> ToolCallStepOptions | None:
        """Return a tool source's options for one call's tool Step.

        A source that defines ``tool_call_step_options(tool_call)`` gives its
        calls their own timeout and retry policy, as ``ConnectorToolSource``
        does from each operation's manifest. Custom tools and tools that run
        inside the CLI keep the tool Steps' defaults.

        .. versionadded:: 0.4.0

        Args:
            tool_call: The record whose tool Step starts.

        Returns:
            The source's options, or ``None`` for the defaults.

        Raises:
            LookupError: If a source built the call but no source of that name
                is configured on this Worker. The session then uses the
                defaults.
        """
        routed = self._tool_sources.route(tool_call)
        if routed is None:
            return None
        source, reference = routed
        provide = getattr(source, "tool_call_step_options", None)
        if provide is None:
            return None
        options = provide(replace(tool_call, tool_source_reference=reference))
        return options if isinstance(options, ToolCallStepOptions) else None

    async def _load_recorded_tool_images(self, turn: AgentTurnContext) -> Mapping[str, bytes]:
        if self._media_store is None:
            return {}
        references = [image for record in turn.tool_calls.values() for image in record.images]
        return await load_images(self._media_store, references) if references else {}

    def _transcript_image_codec(
        self, turn: AgentTurnContext, stored_values: Sequence[object]
    ) -> TranscriptImageCodec | None:
        if self._media_store is None:
            if image_references_in(list(stored_values)):
                raise RuntimeError(
                    "the session stored image references, but ClaudeAgentRunner has no "
                    "media_store to read them from"
                )
            return None
        return TranscriptImageCodec(self._media_store, collect_turn_images(turn))

    def _build_turn_options(
        self,
        turn: AgentTurnContext,
        session_id: str | None,
        session_store: TurnSegmentSessionStore,
        tool_catalog: ToolCatalog,
        tool_call_gate: ToolCallGate,
    ) -> ClaudeAgentOptions:
        options = self._options_factory(
            ClaudeAgentOptionsContext(
                flow_id=turn.flow_id, turn_id=turn.turn_id, attempt=turn.attempt
            )
        )
        self._validate_application_options(options, tool_catalog, tool_call_gate)
        server_name = tool_catalog.custom_tool_server_name
        mcp_servers = dict(cast(Mapping[str, Any], options.mcp_servers))
        if tool_catalog.has_served_tools:
            mcp_servers[server_name] = build_custom_tool_server(tool_catalog, tool_call_gate)
        hooks: dict[HookEvent, list[HookMatcher]] = {
            event: list(matchers) for event, matchers in (options.hooks or {}).items()
        }
        # A replayed call passed these hooks when it was first decided; a deny now would hide it.
        hooks["PreToolUse"] = [
            replace(
                matcher,
                hooks=[tool_call_gate.skip_hook_on_replay(callback) for callback in matcher.hooks],
            )
            for matcher in hooks.get("PreToolUse", [])
        ]
        hooks["PreToolUse"].append(
            HookMatcher(matcher=None, hooks=[tool_call_gate.decide_pre_tool_use])
        )
        return replace(
            options,
            mcp_servers=mcp_servers,
            hooks=hooks,
            can_use_tool=tool_call_gate.decide_tool_permission,
            session_store=session_store,
            resume=session_id,
            include_partial_messages=True,
            env=_with_secure_storage_config_dir(options.env),
            # The CLI waits for the hooks before it resumes a deferred call.
            extra_args={**options.extra_args, AWAIT_INITIALIZE_CLI_FLAG: None},
        )

    def _validate_application_options(
        self, options: ClaudeAgentOptions, tool_catalog: ToolCatalog, tool_call_gate: ToolCallGate
    ) -> None:
        adapter_owned_options = {
            "can_use_tool": options.can_use_tool is not None,
            "permission_prompt_tool_name": options.permission_prompt_tool_name is not None,
            "session_store": options.session_store is not None,
            "resume": options.resume is not None,
            "session_id": options.session_id is not None,
            "continue_conversation": options.continue_conversation,
            "fork_session": options.fork_session,
            "resume_session_at": options.resume_session_at is not None,
            "resume_drops_turn": options.resume_drops_turn is not None,
            "enable_file_checkpointing": options.enable_file_checkpointing,
        }
        set_options = [name for name, is_set in adapter_owned_options.items() if is_set]
        set_options += [
            f"extra_args[{flag!r}]"
            for flag in options.extra_args
            if flag in _ADAPTER_OWNED_CLI_FLAGS
        ]
        if set_options:
            raise ValueError(
                f"the Claude agent adapter owns {', '.join(set_options)}; "
                "leave them unset in ClaudeAgentOptions"
            )
        if options.permission_mode in _PERMISSION_MODES_THAT_SKIP_THE_ADAPTER:
            raise ValueError(
                f"permission_mode {options.permission_mode!r} lets tools run without the "
                "session's tool policies; use 'default' or 'dontAsk'"
            )
        if not isinstance(options.mcp_servers, Mapping):
            raise ValueError("pass ClaudeAgentOptions.mcp_servers as a dict of server configs")
        server_name = tool_catalog.custom_tool_server_name
        if tool_catalog.has_served_tools and server_name in options.mcp_servers:
            raise ValueError(f"mcp_servers already has a server named {server_name!r}")
        for allowed_tool in options.allowed_tools:
            cli_tool_name = allowed_tool.split("(", 1)[0].strip()
            policy_tool_name = tool_catalog.policy_tool_name(cli_tool_name)
            is_custom_tool = tool_catalog.custom_tool_name_for(cli_tool_name) is not None
            policy = tool_call_gate.resolve_policy(cli_tool_name)
            if tool_catalog.requires_deferral(is_custom_tool, policy):
                raise ValueError(
                    f"allowed_tools entry {allowed_tool!r} would let {policy_tool_name} run "
                    "without its approval or Step; remove it or give the tool a policy "
                    "that runs inline"
                )


class _TurnSegmentObserver:
    def __init__(self, turn: AgentTurnContext, tool_call_gate: ToolCallGate) -> None:
        self._turn = turn
        self._tool_call_gate = tool_call_gate
        self._model_message_ids: set[str] = set()
        self._provider_response_ids: set[str] = set()
        self._response_models: set[str] = set()
        self._finish_reasons: list[str] = []
        self._init_model: str | None = None
        self._has_subagent_model_call = False
        self._mirror_errors: list[str] = []
        self._result: ResultMessage | None = None

    def observe(self, message: Message) -> None:
        if isinstance(message, StreamEvent):
            if message.parent_tool_use_id is None:
                self._write_stream_event_delta(message.event)
                self._record_finish_reason(message.event)
        elif isinstance(message, AssistantMessage):
            model_message_id = message.message_id or message.uuid
            if model_message_id is not None:
                self._model_message_ids.add(model_message_id)
            if message.message_id is not None:
                self._provider_response_ids.add(message.message_id)
            self._response_models.add(message.model)
            if message.parent_tool_use_id is not None:
                self._has_subagent_model_call = True
        elif isinstance(message, SystemMessage) and message.subtype == "init":
            init_model = message.data.get("model")
            self._init_model = init_model if isinstance(init_model, str) and init_model else None
        elif isinstance(message, UserMessage):
            if isinstance(message.content, list):
                for block in message.content:
                    if isinstance(block, ToolResultBlock):
                        self._tool_call_gate.record_tool_result(
                            block.tool_use_id, bool(block.is_error)
                        )
        elif isinstance(message, MirrorErrorMessage):
            self._mirror_errors.append(message.error)
        elif isinstance(message, ResultMessage):
            self._result = message

    def successful_result(self) -> ResultMessage:
        if self._mirror_errors:
            raise RuntimeError(
                "storing the Claude Code transcript failed: " + "; ".join(self._mirror_errors)
            )
        if self._result is None:
            raise RuntimeError("the Claude Code CLI ended the turn without a result message")
        if self._result.is_error:
            details = "; ".join(self._result.errors or []) or self._result.result
            raise RuntimeError(
                "the Claude Code CLI returned an error result "
                f"(subtype {self._result.subtype}): {details or 'no details'}"
            )
        return self._result

    def usage(self, result: ResultMessage) -> AgentUsage:
        result_usage = result.usage or {}
        cache_read_tokens = int(result_usage.get("cache_read_input_tokens") or 0)
        cache_creation_tokens = int(result_usage.get("cache_creation_input_tokens") or 0)
        return AgentUsage(
            model_calls=len(self._model_message_ids),
            input_tokens=int(result_usage.get("input_tokens") or 0)
            + cache_read_tokens
            + cache_creation_tokens,
            output_tokens=int(result_usage.get("output_tokens") or 0),
            cached_input_tokens=cache_read_tokens,
        )

    def model_call_metadata(
        self, result: ResultMessage, options_model: str | None
    ) -> ModelCallMetadata:
        # Subagents can request other models, so a segment with one has no single request model.
        request_model = None if self._has_subagent_model_call else self._init_model or options_model
        is_single_model_call = len(self._model_message_ids) == 1
        return ModelCallMetadata(
            request_model=request_model,
            response_model=_only_value(self._response_models),
            provider_name=_gen_ai_provider_name(result, request_model),
            response_id=_only_value(self._provider_response_ids) if is_single_model_call else None,
            finish_reasons=tuple(self._finish_reasons) if is_single_model_call else (),
        )

    def _record_finish_reason(self, event: Mapping[str, Any]) -> None:
        if event.get("type") != "message_delta":
            return
        delta = event.get("delta")
        stop_reason = delta.get("stop_reason") if isinstance(delta, Mapping) else None
        if isinstance(stop_reason, str) and stop_reason:
            self._finish_reasons.append(stop_reason)

    def _write_stream_event_delta(self, event: Mapping[str, Any]) -> None:
        if event.get("type") != "content_block_delta":
            return
        delta = event.get("delta")
        if not isinstance(delta, Mapping):
            return
        if delta.get("type") == "text_delta":
            self._turn.events.write_text_delta(str(delta.get("text", "")))
        elif delta.get("type") == "thinking_delta":
            self._turn.events.write_reasoning_delta(str(delta.get("thinking", "")))


def _with_secure_storage_config_dir(application_env: dict[str, str]) -> dict[str, str]:
    """Return ``application_env`` with the secure-storage directory the CLI would use unresumed.

    The CLI inherits this process's environment under ``application_env``, so
    each variable comes from ``application_env`` first. An empty value selects
    Claude Code's default login.
    """
    secure_storage_config_dir = next(
        (
            value
            for value in (
                application_env.get(_SECURE_STORAGE_CONFIG_DIR_VARIABLE),
                os.environ.get(_SECURE_STORAGE_CONFIG_DIR_VARIABLE),
                application_env.get(_CONFIG_DIR_VARIABLE),
                os.environ.get(_CONFIG_DIR_VARIABLE),
            )
            if value is not None
        ),
        "",
    )
    return {**application_env, _SECURE_STORAGE_CONFIG_DIR_VARIABLE: secure_storage_config_dir}


def _only_value(values: set[str]) -> str | None:
    return next(iter(values)) if len(values) == 1 else None


def _gen_ai_provider_name(result: ResultMessage, request_model: str | None) -> str | None:
    if request_model is None:
        return None
    model_usage: Mapping[str, Any] = (result.model_usage or {}).get(request_model) or {}
    provider = model_usage.get("provider")
    if not isinstance(provider, str):
        return None
    return _gen_ai_provider_name_of_claude_provider(provider)


def _gen_ai_provider_name_of_claude_provider(claude_provider: str) -> str | None:
    if not claude_provider or claude_provider in _CLAUDE_PROVIDERS_WITHOUT_GEN_AI_PROVIDER:
        return None
    return _GEN_AI_PROVIDER_NAMES.get(claude_provider, claude_provider)


def _is_mcp_image_content(block: object) -> bool:
    return (
        isinstance(block, Mapping)
        and block.get("type") == "image"
        and isinstance(block.get("data"), str)
    )


async def _single_user_message(
    content: str | list[dict[str, Any]],
) -> AsyncIterator[dict[str, Any]]:
    yield {
        "type": "user",
        "session_id": "",
        "message": {"role": "user", "content": content},
        "parent_tool_use_id": None,
    }
