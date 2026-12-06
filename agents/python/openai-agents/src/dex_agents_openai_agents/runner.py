# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""The Step-mode ``AgentFrameworkRunner`` for the OpenAI Agents SDK."""

from __future__ import annotations

import asyncio
import contextlib
import copy
import dataclasses
import json
from collections.abc import Callable, Mapping, Sequence
from contextvars import ContextVar
from datetime import timedelta
from typing import Any

from agents import (
    Agent,
    FunctionTool,
    Handoff,
    ItemHelpers,
    Model,
    RunConfig,
    RunContextWrapper,
    RunHooks,
    Runner,
    RunResultStreaming,
    RunState,
    ToolApprovalItem,
    ToolInputGuardrailData,
    Usage,
    UserError,
)
from agents.agent_tool_state import consume_agent_tool_run_result, get_agent_tool_state_scope
from agents.models.fake_id import FAKE_RESPONSES_ID
from agents.run import DEFAULT_MAX_TURNS
from agents.tool_context import ToolContext
from openai.types.responses import ResponseFunctionToolCall
from pydantic import ValidationError

from dex_agents import (
    CONTEXT_SUMMARY_INSTRUCTIONS,
    OMITTED_OUTPUT_TOOL_RESULT,
    OUTCOME_UNKNOWN_TOOL_RESULT,
    AgentFrameworkRunner,
    AgentImageReference,
    AgentMessage,
    AgentToolCall,
    AgentTurnContext,
    AgentTurnOutcome,
    AgentUsage,
    ContextSummaryRequest,
    ContextSummaryResult,
    DeferredToolCall,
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
    ToolPolicy,
    TurnCompleted,
    build_context_summary_note,
    build_context_summary_prompt,
    collect_turn_images,
    describe_stored_message,
    describe_stored_message_without_tool_output,
    describe_tool_call_outcome,
    estimate_stored_input_tokens,
    estimate_text_tokens,
    select_turn_boundary_cutoff,
)
from dex_agents.builtin_loop import (
    DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
    FrameworkToolSourceRouter,
    ToolSource,
)
from dex_agents_openai_agents._agent_graph import (
    ACTIVE_TURN,
    ActiveTurn,
    DeferrableAgentGraph,
    DeferrableFunctionTool,
)
from dex_agents_openai_agents._images import (
    ImageBytesInputFilter,
    build_tool_image_outputs,
    build_user_image_input_item,
)
from dex_agents_openai_agents._items import (
    build_user_input_item,
    format_tool_output,
    project_input_items,
    read_input_items,
)
from dex_agents_openai_agents._streaming import forward_stream_events
from dex_agents_openai_agents._unfinished_turns import (
    qualified_tool_name,
    read_unfinished_turn_items,
)

_OPAQUE_ITEM_TYPES = frozenset({"reasoning", "compaction"})

_ACTIVE_DEFERRED_TOOL_EXECUTION: ContextVar[DeferredToolExecution | None] = ContextVar(
    "dex_openai_agents_active_deferred_tool_execution", default=None
)


def get_current_deferred_tool_execution() -> DeferredToolExecution | None:
    """Return the Dex tool call that the current function tool invocation runs for.

    Call it from inside a function tool. Every function tool call runs in its
    own Dex Step, and there the function returns the ``DeferredToolExecution``.
    Its ``idempotency_key`` is ``"<flow_id>/<turn_id>/<tool_call_id>"`` on every
    attempt, and its ``attempt`` counts Step attempts. Pass the key to an
    external system that supports idempotency, so a retried
    ``IDEMPOTENT_WRITE`` takes effect once.

    The function returns ``None`` outside a tool call Step, such as in a test
    that calls the tool directly. It also returns ``None`` for a tool that runs
    inside an agent tool's nested run, because that call is not the Step's
    own call and must not reuse its key.

    Example:
        >>> @function_tool
        ... async def create_refund(order_id: str) -> str:
        ...     execution = get_current_deferred_tool_execution()
        ...     key = execution.idempotency_key if execution else None
        ...     return await payments.refund(order_id, idempotency_key=key)

    Returns:
        The execution of the tool call that runs now, or ``None``.
    """
    return _ACTIVE_DEFERRED_TOOL_EXECUTION.get()


class OpenAIAgentsRunner(AgentFrameworkRunner[DeferredToolOutcome]):
    """Run an OpenAI Agents SDK agent in Step mode inside the Dex agent session Flow.

    Pass the runner to ``AgentSessionFlow``, or let
    ``openai_agents_session_flow`` build both. Each ``RunModel`` Step runs
    ``Runner.run_streamed`` for one model call. The session stores the
    conversation as the SDK's client-managed input items
    (``RunResult.to_input_list()``), so no server-side conversation state is used.

    At construction the runner copies the agent and every agent reachable
    through its handoffs. Every copied ``FunctionTool``, READ tools included,
    gets a ``needs_approval`` gate that always stops the SDK, so a run ends
    right after the model asks for tools. The stop becomes
    ``ToolCallsRequested`` with the serialized ``RunState``, and the session runs
    every call in its own Step, in parallel. The next ``RunModel`` restores the
    ``RunState`` and approves every call, and the copied tool returns the Dex
    result instead of running. A rejected call is rejected with its message.
    Later changes to the copied agents do not reach the runner. Agents used
    as tools (``Agent.as_tool()``) are not copied, so changes to them do.

    A handoff is not a function tool, so the SDK runs it and makes the next
    agent's model call in the same ``RunModel``. Provider-hosted tools, such as
    ``WebSearchTool``, run inside the model call. Tools the SDK cannot gate,
    such as ``Agent.mcp_servers`` tools and local non-function tools, are
    refused unless ``allow_at_least_once_tools`` is ``True``.

    Tool sources, such as ``ConnectorToolSource``, add a function tool to
    every copied agent for each tool of a source's ``cached_tools()``, with
    the source's name, description, and JSON Schema. The SDK fixes an
    agent's tools, so these are the source tools the runner can offer; a
    source without ``cached_tools`` offers none. Every ``RunModel`` lists the
    sources, and a model call offers only the tools its listing has. Every
    call of a source tool, reads included, stops the SDK like a function
    tool call and runs once in its own tool Step through the source that
    built it. The source picks the effect class, the approval, the write
    ordering, and the tool Step's timeout and retry policy. The runner polls
    no tool tasks, so a source call that starts one records ``FAILED`` for a
    ``READ`` call and ``OUTCOME_UNKNOWN`` otherwise.

    The runner implements ``ContextCompactionRunner``. Set
    ``AgentSessionOptions.compaction`` to compact at turn boundaries: the summary
    enters as the first input item of a turn's first model call. A resumed model
    call continues from the ``RunState``, which holds its input already, so it
    never compacts. Without a policy nothing changes.

    The runner implements ``UnfinishedTurnMessageBuilder``. When steering,
    ``cancel_turn``, or a failure ends a turn before its final answer, the
    session stores the turn's items from the ``RunState``, with a result for
    every call, instead of a note.

    With a ``media_store``, the runner shows images to the model. A user
    message with images becomes one SDK user message whose ``content`` holds
    an ``input_text`` part and then one ``input_image`` part per image. A tool
    call record with images becomes a ``function_call_output`` whose
    ``output`` lists an ``input_text`` part and then the ``input_image`` parts,
    except for a function tool with an output schema, whose output stays text.
    Stored items and the ``RunState`` hold each image's ``uri`` as its
    ``image_url``, never its bytes. Every model call reads the bytes with
    ``load_images`` and sends each image as a ``data:`` URL, after the run
    config's own ``call_model_input_filter``. Without a store the runner has no
    ``build_user_message_with_images``, so the session refuses images.

    The runner is stateless between calls and safe to share across concurrent
    sessions and parallel tool call Steps in one Worker.

    Example:
        >>> agent = Agent(name="Support", instructions="Help the user.",
        ...               tools=[search_orders, create_refund])
        >>> runner = OpenAIAgentsRunner(agent)
        >>> options = AgentSessionOptions(tool_policies={
        ...     "search_orders": ToolPolicy(ToolEffect.READ)})
        >>> runner.validate_tool_policies(options.tool_policies)
        >>> flow = AgentSessionFlow(runner, flow_type="SupportAgent", options=options)
    """

    #: Convert user text and its images into the stored SDK user message. The
    #: attribute exists only on a runner built with a ``media_store``.
    #:
    #: .. versionadded:: 0.5.0
    build_user_message_with_images: Callable[[str, Sequence[AgentImageReference]], FrameworkMessage]

    def __init__(
        self,
        agent: Agent[Any],
        *,
        context: Any = None,
        run_config: RunConfig | None = None,
        max_turns: int | None = DEFAULT_MAX_TURNS,
        hooks: RunHooks[Any] | None = None,
        allow_at_least_once_tools: bool = False,
        summary_model: str | Model | None = None,
        tool_sources: Sequence[ToolSource] = (),
        tool_source_listing_timeout: timedelta = DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
        media_store: MediaStore | None = None,
    ) -> None:
        """Copy the agent graph and keep the run settings for every model call.

        Args:
            agent: The starting agent. Every agent it reaches through
                ``handoffs`` is copied too. Handoffs must be ``Agent`` objects or
                ``Handoff`` objects made with ``handoff(agent)``.
            context: The run context passed as ``context`` to every run and to
                every ``ToolContext``. The runner never restores it from storage.
                A mapping context is also written into the serialized
                ``RunState`` while tool calls run, so keep secrets out of mapping
                contexts. Defaults to ``None``.
            run_config: SDK run settings, such as the model provider and
                tracing, used for every run. ``None`` uses the SDK defaults.
            max_turns: Maximum SDK turns, which are model calls, in one session
                turn across all its ``RunModel`` Steps. ``None`` disables the
                limit. Defaults to the SDK default, 10. Exceeding it fails the
                ``RunModel`` attempt.
            hooks: SDK run hooks. They run inside ``RunModel`` and run again
                when it retries.
            allow_at_least_once_tools: Accept tools that the SDK runs itself
                inside ``RunModel``: tools of ``Agent.mcp_servers``, sandbox
                capabilities, and ``ComputerTool``, ``CustomTool``,
                ``ApplyPatchTool``, ``LocalShellTool``, or a local ``ShellTool``.
                They run again when ``RunModel`` retries, and a ``RunModel`` that
                runs one also makes the next model call. Defaults to ``False``,
                which raises ``ValueError`` for them.
            summary_model: Model of the ``CompactContext`` summary call. ``None``
                uses the model of the run config, else of the starting agent.

                .. versionadded:: 0.3.0
            tool_sources: Tool sources, such as ``ConnectorToolSource``, whose
                cached tools every copied agent offers. Each source has a
                unique ``source_name``, which the runner stores with every call
                it builds, so the tool Step reaches that source on any Worker.
                A ``tool_policies`` entry for a connector tool changes only its
                approval. Defaults to none.

                .. versionadded:: 0.4.0
            tool_source_listing_timeout: How long one ``RunModel`` waits for
                each source's ``list_tools``. A source that fails or takes
                longer offers no tools in that model call, except tools the
                turn already called. Defaults to 10 seconds.

                .. versionadded:: 0.4.0
            media_store: The store that holds the session's images, such as
                ``S3MediaStore``. With a store, the runner has
                ``build_user_message_with_images``, so user messages and tool
                results may carry images, and every model call reads their
                bytes from it; a failed read fails the ``RunModel`` attempt.
                Use the store the clients and tools upload to. ``None``, the
                default, refuses user images and shows tool images to the
                model as text only.

                .. versionadded:: 0.5.0

        Raises:
            TypeError: If ``context`` is a ``RunContextWrapper``. Pass the
                application value it would wrap instead. Also if a tool source
                lacks a ``ToolSource`` method or a non-blank ``source_name``.
            ValueError: If two different function tools in the agent graph have
                the same qualified name, a handoff has no known target agent, an
                agent tool's nested agent has a tool that needs approval, or the
                graph has a tool the SDK cannot gate and
                ``allow_at_least_once_tools`` is ``False``. Also if two tool
                sources share a ``source_name``, a source's tool repeats a
                function tool, a handoff, or another source's tool, or
                ``tool_source_listing_timeout`` is not positive.
        """
        if isinstance(context, RunContextWrapper):
            raise TypeError("pass the application context value, not a RunContextWrapper")
        self._graph = DeferrableAgentGraph(
            agent, allow_at_least_once_tools=allow_at_least_once_tools
        )
        self._tool_sources = FrameworkToolSourceRouter(
            tool_sources,
            reserved_tool_names=self._graph.framework_tool_names,
            listing_timeout=tool_source_listing_timeout,
        )
        self._graph.install_source_tools(self._tool_sources.cached_source_tools())
        self._context = context
        self._run_config = run_config
        self._max_turns = max_turns
        self._hooks = hooks
        self._summary_model = summary_model
        self._graph_request_model = _shared_request_model(run_config, self._graph.agents)
        self._fixed_input_tokens: int | None = None
        self._media_store = media_store
        if media_store is not None:
            # The session accepts images only from a runner with this attribute.
            self.build_user_message_with_images = self._build_user_message_with_images

    @property
    def agent(self) -> Agent[Any]:
        """Return the copy of the starting agent that the runner runs.

        Its function tools work only inside a session model call; running the
        copy with ``Runner`` directly raises ``RuntimeError`` at the first tool
        call.

        Returns:
            The starting agent's copy with gated function tools.
        """
        return self._graph.starting_agent

    def validate_tool_policies(self, tool_policies: Mapping[str, ToolPolicy]) -> None:
        """Check that every tool policy names a function tool of the agent graph or a source tool.

        ``openai_agents_session_flow`` calls it at construction. Call it yourself
        when you build ``AgentSessionFlow`` directly. A policy for a tool the SDK
        lists at run time, such as an MCP server tool, would never apply, so it
        is an error. A policy for a tool source's tool is accepted; for a
        connector tool it changes only the approval.

        Args:
            tool_policies: The session's explicit policies by qualified tool name.

        Raises:
            ValueError: If a policy names a tool that is neither in the agent
                graph nor a tool of a tool source.
        """
        self._graph.validate_tool_policies(tool_policies, self._tool_sources.declared_tool_names)

    def build_user_message(self, text: str) -> FrameworkMessage:
        """Store user text as an SDK input item.

        The session also stores the turn-failure note through this method, so
        the next turn's model sees it as user input.

        Args:
            text: The user message text.

        Returns:
            A user message whose ``framework_item`` is ``{"role": "user", "content": text}``.
        """
        return FrameworkMessage(
            role=MessageRole.USER,
            framework_item=json.dumps(build_user_input_item(text), ensure_ascii=False),
            text=text,
        )

    def describe_model_visible_tool_output(self, tool_call: AgentToolCall) -> str | None:
        """Return the result text the model sees for a succeeded call, for tool call notes.

        It returns the recorded output only when the runner can prove the
        model reads it unchanged, and the run config has no
        ``call_model_input_filter``. The proof is that no handoff of the graph
        and no ``handoff_input_filter`` filters input, and that the call is a
        tool source's call, or a function tool call whose tool Step recorded
        in ``runner_tool_state`` that its tool had no
        ``tool_output_guardrails``, and whose tool still exists under the
        recorded name without them. Otherwise it returns ``None``, and a note
        shows the core's omitted-output text: output guardrails and input
        filters may change what the model sees, and a renamed, removed, or
        replaced tool's guardrails on the Worker that ran it are unknown.
        Records of other statuses get ``None``, and the core builds their
        text. The method runs no application code.

        .. versionadded:: 0.6.20

        Args:
            tool_call: A final record.

        Returns:
            ``describe_tool_call_outcome(tool_call)``, or ``None`` when the
            runner cannot prove the model saw it.
        """
        # The filter may hide the result in a tool result item but not in a note's user message.
        has_input_filter = (
            self._run_config is not None and self._run_config.call_model_input_filter is not None
        )
        if (
            tool_call.status is not ToolCallStatus.SUCCEEDED
            or has_input_filter
            or not self._is_recorded_output_tool_result(tool_call)
        ):
            return None
        return describe_tool_call_outcome(tool_call)

    def _is_recorded_output_tool_result(self, tool_call: AgentToolCall) -> bool:
        # Output guardrails and handoff input filters change a result once; history never shows it.
        if self._has_handoff_input_filter():
            return False
        if self._tool_sources.is_source_tool_call(tool_call):
            return True
        tool = self._graph.tools_by_qualified_name.get(tool_call.tool_name)
        has_no_guardrails = tool is not None and not tool.original_tool.tool_output_guardrails
        return has_no_guardrails and tool_call.runner_tool_state == _UNCHANGED_TOOL_OUTPUT_EVIDENCE

    def _tool_output_evidence(self, tool: DeferrableFunctionTool) -> str | None:
        # The tool Step's evidence that this Worker gives the model the output unchanged.
        if self._has_handoff_input_filter() or tool.original_tool.tool_output_guardrails:
            return None
        return _UNCHANGED_TOOL_OUTPUT_EVIDENCE

    def _has_handoff_input_filter(self) -> bool:
        has_global_filter = (
            self._run_config is not None and self._run_config.handoff_input_filter is not None
        )
        return has_global_filter or self._graph.has_handoff_input_filter

    def _build_user_message_with_images(
        self, text: str, images: Sequence[AgentImageReference]
    ) -> FrameworkMessage:
        return FrameworkMessage(
            role=MessageRole.USER,
            framework_item=json.dumps(
                build_user_image_input_item(text, images), ensure_ascii=False
            ),
            text=text,
        )

    async def run_model_step(self, turn: AgentTurnContext) -> AgentTurnOutcome:
        """Let the agent make one model call, starting or continuing the turn.

        Without run state, the runner replays every stored ``framework_item``
        as SDK input. With run state, it restores the ``RunState``, approves
        every interruption whose record is final, so the gated tool returns the
        recorded result, and rejects rejected calls with their rejection
        message. The run then makes one model call; a handoff in its response
        adds the next agent's model call. Text and reasoning-summary deltas go
        to ``turn.events``.

        When a paused call names a function tool its agent no longer has, such
        as after a deploy renamed or removed it, the SDK cannot resume the
        ``RunState``. The runner then rebuilds the turn from the session's
        records: it returns the turn's items so far, with every call's recorded
        result, as ``new_messages``, and runs the model call from that history
        with the agent's current tools. The rebuilt run gets the turn's
        remaining ``max_turns``, and the agent's input guardrails run again. As
        in ``build_unfinished_turn_messages``, a succeeded call whose unchanged
        output the runner cannot prove, such as one of the renamed or removed
        tool, gets ``OMITTED_OUTPUT_TOOL_RESULT``.

        .. versionchanged:: 0.6.15
           A paused call of a renamed or removed tool rebuilds the turn instead
           of failing it.

        .. versionchanged:: 0.6.20
           Such a rebuilt succeeded call gets ``OMITTED_OUTPUT_TOOL_RESULT``,
           not its recorded output.

        Args:
            turn: Committed session state for this model call.

        Returns:
            ``ToolCallsRequested`` with ``RunState.to_json()`` and one call per
            function tool call, in model order, when the model asked for tools;
            after a rebuild its ``new_messages`` hold the rebuilt items.
            Otherwise ``TurnCompleted`` with every input item the turn produced.

        Raises:
            ValueError: If the SDK stopped for a tool outside the gated agent
                graph, such as a nested agent tool or a local MCP server tool,
                or a tool source listed a name that a tool of the graph or
                another source's tool uses.
            RuntimeError: If a paused call's tool is gone and the turn's items
                cannot be rebuilt, for the reasons ``build_unfinished_turn_messages``
                lists.
            Exception: Any SDK or model error fails the ``RunModel`` attempt.
        """
        source_tools = await self._tool_sources.list_source_tools(turn)
        active_turn = ActiveTurn(
            turn=turn, source_tools=source_tools, shows_tool_images=self._media_store is not None
        )
        token = ACTIVE_TURN.set(active_turn)
        rebuilt_items: list[dict[str, Any]] = []
        max_turns = self._max_turns
        try:
            run_input: list[Any] | RunState[Any, Agent[Any]]
            if turn.framework_run_state is None:
                run_input = _turn_input_items(turn)
            else:
                run_input = await self._restore_run_state(active_turn, turn.framework_run_state)
                if not all(map(self._graph.offers_interrupted_tool, run_input.get_interruptions())):
                    rebuilt_items = self._rebuild_turn_items(turn)
                    active_turn.paused_call_ids.clear()
                    max_turns = _remaining_max_turns(self._max_turns, turn.framework_run_state)
                    run_input = [*_turn_input_items(turn), *rebuilt_items]
            result = Runner.run_streamed(
                self._graph.starting_agent,
                run_input,
                context=self._context,
                max_turns=max_turns,
                hooks=self._hooks,
                run_config=self._model_step_run_config(turn),
            )
            # Nothing runs before the first await, so this is the usage restored from RunState.
            restored_usage = copy.deepcopy(result.context_wrapper.usage)
            await forward_stream_events(result, turn.events)
        finally:
            ACTIVE_TURN.reset(token)
        usage = _segment_usage(result.context_wrapper.usage, restored_usage)
        model_call_metadata = self._model_call_metadata(result, usage)
        if result.interruptions:
            return self._request_tool_calls(
                active_turn,
                result,
                usage,
                model_call_metadata,
                project_input_items(turn.messages, rebuilt_items, turn.recorded_tool_call),
            )
        new_items = result.to_input_list()[len(ItemHelpers.input_to_new_input_list(result.input)) :]
        return TurnCompleted(
            new_messages=project_input_items(
                turn.messages, [*rebuilt_items, *new_items], turn.recorded_tool_call
            ),
            usage=usage,
            model_call_metadata=model_call_metadata,
        )

    def build_unfinished_turn_messages(self, turn: AgentTurnContext) -> Sequence[FrameworkMessage]:
        """Return the items of a steered, cancelled, or failed turn from its ``RunState``.

        The runner keeps a turn's items in the ``RunState`` until the turn
        completes. When steering, ``cancel_turn``, or a failure ends the turn
        first, the session calls this method. It returns the SDK's input items
        of the turn so far, as ``to_input_list()`` gives them to a completed
        turn. It adds a ``function_call_output`` for every call of the last
        model response that has none. That output is what the resumed run
        would give the model from the call's final record: its output,
        failure, or rejection text, such as the core's steering result. A call
        without a final record gets ``OUTCOME_UNKNOWN_TOOL_RESULT``. The next
        turn's model input then holds every call with its result, and no note.

        A succeeded call gets ``OMITTED_OUTPUT_TOOL_RESULT``, without images,
        unless the runner can prove the model reads its output unchanged, as
        in ``describe_model_visible_tool_output``, apart from the call-model
        input filter: its tool has ``tool_output_guardrails``, or is renamed,
        removed, or replaced since its tool Step, or a handoff filters input.
        The resumed run would pass the output through the guardrails or
        filters once, and this method runs no application code. The run config's
        ``call_model_input_filter`` still sees every stored result at each
        model call, so it does not change the stored result.

        .. versionadded:: 0.6.12

        .. versionchanged:: 0.6.20
           Such a call gets ``OMITTED_OUTPUT_TOOL_RESULT``, not its recorded
           output.

        Args:
            turn: The ending turn, with every record final.

        Returns:
            The turn's items not stored yet, in order; none when the turn has
            no run state.

        Raises:
            ValueError: If the ``RunState`` cannot be read or holds a call that
                cannot be answered, such as one before the last model response.
                The session logs it and stores its note instead.
        """
        items = read_unfinished_turn_items(
            turn, self._graph.starting_agent, self._pending_tool_output
        )
        return project_input_items(turn.messages, items, turn.recorded_tool_call)

    def _pending_tool_output(
        self, function_call: ResponseFunctionToolCall, record: AgentToolCall | None
    ) -> Any:
        tool = self._graph.tools_by_qualified_name.get(
            qualified_tool_name(function_call.model_dump())
        )
        if tool is not None and tool.has_output_schema:
            raise ValueError(
                f"tool call {function_call.call_id} has an output schema, whose result the SDK "
                "encodes"
            )
        if record is None or not record.status.is_final:
            return OUTCOME_UNKNOWN_TOOL_RESULT
        if record.status is ToolCallStatus.SUCCEEDED and not self._is_recorded_output_tool_result(
            record
        ):
            return OMITTED_OUTPUT_TOOL_RESULT
        output = describe_tool_call_outcome(record)
        if self._media_store is None or not record.images:
            return output
        return build_tool_image_outputs(output, record.images)

    def estimate_input_tokens(self, turn: AgentTurnContext) -> int:
        """Estimate the next model input from the stored items and the agents' prompts.

        The SDK builds the request, so this counts every stored item as stored,
        the summary, the ``RunState`` of a resumed call, and the largest prompt
        of the agent graph: static instructions and the definitions of its
        function tools and handoffs. Dynamic instructions and tools listed at
        run time are not visible here; cover them with
        ``CompactionPolicy.reserved_input_tokens``.

        Args:
            turn: The context of the next model call.

        Returns:
            The estimated input tokens, from ``estimate_text_tokens``.
        """
        if self._fixed_input_tokens is None:
            # One agent runs each model call; the graph is copied, so this never changes.
            self._fixed_input_tokens = max(map(_estimate_agent_prompt_tokens, self._graph.agents))
        return estimate_stored_input_tokens(turn, fixed_input_tokens=self._fixed_input_tokens)

    def select_compaction_cutoff(
        self, turn: AgentTurnContext, retained_token_budget: int
    ) -> int | None:
        """Choose the last message to summarize, at a boundary between turns.

        A resumed model call restores a ``RunState`` that holds its input, so
        the summary could not replace it. The session then compacts at the
        next turn.

        Args:
            turn: The context of the model call that crossed the threshold.
            retained_token_budget: Tokens that the kept messages may use.

        Returns:
            What ``select_turn_boundary_cutoff`` returns.
        """
        return select_turn_boundary_cutoff(turn, retained_token_budget)

    async def summarize_context(self, request: ContextSummaryRequest) -> ContextSummaryResult:
        """Write a new summary with one model call of a tool-less agent.

        The call uses ``summary_model``, or the model of the run config, else
        of the starting agent, with the starting agent's model settings. It has
        no tools, handoffs, or guardrails. Its text is not written to
        ``AgentEvents``, and encrypted items, which no model can read as text,
        are left out of the prompt.

        When the run config has a ``call_model_input_filter`` or a
        ``handoff_input_filter``, or a reachable handoff has an
        ``input_filter``, the prompt shows
        ``CONTEXT_SUMMARY_OMITTED_TOOL_OUTPUT`` instead of each tool output:
        the filters see tool result items in each model call, not the
        summary's user message.

        .. versionchanged:: 0.6.20
           With a model input filter or a handoff input filter, the prompt
           omits every tool output.

        Args:
            request: The previous summary and the messages to summarize.

        Returns:
            The summary text and the usage of the call.

        Raises:
            ValueError: If the model returned no text.
            Exception: Any SDK or model error fails the ``CompactContext`` attempt.
        """
        starting_agent = self._graph.starting_agent
        run_config = self._run_config or RunConfig()
        run_config = dataclasses.replace(
            run_config,
            input_guardrails=None,
            output_guardrails=None,
            model=self._summary_model or run_config.model,
        )
        summary_agent = Agent[Any](
            name=f"{starting_agent.name} summary",
            instructions=CONTEXT_SUMMARY_INSTRUCTIONS,
            model=starting_agent.model,
            model_settings=dataclasses.replace(
                starting_agent.model_settings, tool_choice=None, parallel_tool_calls=None
            ),
        )
        # Input filters see tool result items in model calls, not the summary's user message.
        hides_tool_outputs = (
            self._run_config is not None and self._run_config.call_model_input_filter is not None
        ) or self._has_handoff_input_filter()
        result = await Runner.run(
            summary_agent,
            build_context_summary_prompt(
                request,
                describe_message=lambda message: _describe_for_summary(message, hides_tool_outputs),
            ),
            max_turns=1,
            run_config=run_config,
        )
        text = str(result.final_output or "").strip()
        if not text:
            raise ValueError("the summary model call returned no text")
        usage = _segment_usage(result.context_wrapper.usage, Usage())
        return ContextSummaryResult(
            text=text,
            usage=usage,
            model_call_metadata=ModelCallMetadata(
                request_model=_request_model(run_config, summary_agent)
            ),
        )

    async def execute_deferred_tool_call(self, call: DeferredToolExecution) -> DeferredToolOutcome:
        """Run the application's function tool once for one tool call Step.

        A call that a tool source built goes to that source instead, found by
        the source name stored with the call, with the source's own reference
        and the tool Step's live context.

        The runner first parses the arguments and validates them against a
        decorated tool's parameters; invalid arguments raise
        ``ToolExecutionError``, so the model sees the problem and nothing runs.
        It then runs the tool's input guardrails. A ``reject_content`` result
        or a tripwire raises ``ToolExecutionError`` and the body does not run;
        the resumed ``RunModel`` does not run them again. Last, it calls the
        original tool's ``on_invoke_tool`` with a
        ``ToolContext`` that carries the runner's context, the tool call ID, the
        arguments, and the owning agent. The SDK's tool failure formatter is
        off here, so exceptions reach the session: raise
        ``dex_agents.ToolExecutionError`` from the tool for a failure the model
        should see. Any other exception fails the Step. A ``READ`` or
        ``IDEMPOTENT_WRITE`` call retries up to three attempts; after the last,
        the session records ``failed`` for a read and ``outcome_unknown`` for a
        write. A single-attempt call records ``outcome_unknown`` at once. The
        tool's ``timeout_seconds`` applies, and a timeout fails the Step.

        .. versionchanged:: 0.6.20
           An output that does not match the tool's ``output_type`` raises a
           ``UserError`` whose text never holds the output. A result whose
           output this Worker gives the model unchanged carries that evidence
           in ``runner_tool_state``.

        Args:
            call: The approved record and its idempotency key. Inside the tool,
                ``get_current_deferred_tool_execution()`` returns it.

        Returns:
            The tool output as text. A tool with an output type records the
            JSON that its type adapter dumps; other structured outputs become
            JSON text. For a source call, the source's outcome.

        Raises:
            ToolExecutionError: If the tool is unknown, the arguments are
                invalid, an input guardrail rejected or tripped, a nested agent
                tool run stopped for approval, or the tool or source raised it.
            ToolOutcomeUnknownError: The source cannot tell whether the call
                took effect. The session records ``OUTCOME_UNKNOWN``.
            LookupError: A source built the call, but no source of that name
                is configured on this Worker, so the effect class decides.
            UserError: The output does not match the tool's ``output_type``.
                It fails the Step attempt like any other exception. Its text
                never holds the output, even with the SDK's tool-data
                diagnostics on, so a later note cannot show it.
            Exception: Any other tool exception fails the Step attempt.
        """
        record = call.tool_call
        if self._tool_sources.is_source_tool_call(record):
            return await self._tool_sources.execute_deferred_tool_call(call)
        tool = self._graph.tools_by_qualified_name.get(record.tool_name)
        if tool is None:
            raise ToolExecutionError(f"tool {record.tool_name} is not available to this agent")
        _validate_tool_arguments(tool, record.arguments)
        context = ToolContext(
            context=self._context,
            usage=Usage(),
            tool_name=tool.name,
            tool_call_id=record.tool_call_id,
            tool_arguments=record.arguments,
            tool_call=ResponseFunctionToolCall(
                type="function_call",
                name=tool.name,
                arguments=record.arguments,
                call_id=record.tool_call_id,
                namespace=tool.namespace,
            ),
            tool_namespace=tool.namespace,
            agent=tool.owner_agent,
            run_config=self._run_config,
        )
        await _run_tool_input_guardrails(tool, context)
        execution_tool = tool.deferred_execution_tool
        # Tools nested in an agent tool are separate calls and must not reuse its key.
        is_agent_tool = bool(getattr(tool.original_tool, "_is_agent_tool", False))
        token = _ACTIVE_DEFERRED_TOOL_EXECUTION.set(None if is_agent_tool else call)
        try:
            timeout = (
                asyncio.timeout(execution_tool.timeout_seconds)
                if execution_tool.timeout_seconds is not None
                else contextlib.nullcontext()
            )
            async with timeout:
                output = await execution_tool.on_invoke_tool(context, record.arguments)
        except UserError as error:
            if not _is_output_type_mismatch(tool, error):
                raise
            # With tool-data diagnostics on, the SDK's text holds the invalid output.
            raise UserError(_output_type_mismatch_message(tool)) from None
        finally:
            _ACTIVE_DEFERRED_TOOL_EXECUTION.reset(token)
        _reject_nested_interruptions(tool, context)
        return ToolExecutionResult(
            output=_record_tool_output(tool, output),
            runner_tool_state=self._tool_output_evidence(tool),
        )

    def tool_call_step_options(self, tool_call: AgentToolCall) -> ToolCallStepOptions | None:
        """Return a tool source's options for one call's tool Step.

        A source that defines ``tool_call_step_options(tool_call)`` gives its
        calls their own timeout and retry policy, as ``ConnectorToolSource``
        does from each operation's manifest. Function tools keep the tool
        Steps' defaults.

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
        return self._tool_sources.tool_call_step_options(tool_call)

    def _model_step_run_config(self, turn: AgentTurnContext) -> RunConfig | None:
        if self._media_store is None:
            return self._run_config
        run_config = self._run_config or RunConfig()
        image_filter = ImageBytesInputFilter(
            self._media_store, collect_turn_images(turn), run_config.call_model_input_filter
        )
        return dataclasses.replace(run_config, call_model_input_filter=image_filter)

    async def _restore_run_state(
        self,
        active_turn: ActiveTurn,
        framework_run_state: str,
    ) -> RunState[Any, Agent[Any]]:
        turn = active_turn.turn
        state = await RunState.from_json(
            self._graph.starting_agent,
            json.loads(framework_run_state),
            context_override=self._context,
        )
        for interruption in state.get_interruptions():
            call_id = interruption.call_id
            if call_id:
                active_turn.paused_call_ids.add(call_id)
            record = turn.recorded_tool_call(call_id) if call_id else None
            if record is None or not record.status.is_final:
                raise RuntimeError(f"interrupted tool call {call_id} has no final record")
            if record.status is ToolCallStatus.REJECTED:
                state.reject(interruption, rejection_message=describe_tool_call_outcome(record))
            else:
                state.approve(interruption)
        return state

    def _rebuild_turn_items(self, turn: AgentTurnContext) -> list[dict[str, Any]]:
        # A deploy renamed or removed a tool that a paused call names, so the SDK cannot resume it.
        try:
            return read_unfinished_turn_items(
                turn, self._graph.starting_agent, self._pending_tool_output
            )
        except ValueError as error:
            raise RuntimeError(
                "the RunState names a tool the agent no longer has, and the turn's items "
                f"cannot be rebuilt from its records: {error}"
            ) from error

    def _model_call_metadata(
        self, result: RunResultStreaming, usage: AgentUsage
    ) -> ModelCallMetadata:
        # A handoff adds calls by other agents, which the result does not list one by one.
        if usage.model_calls != 1 or not result.raw_responses:
            return ModelCallMetadata(request_model=self._graph_request_model)
        response_id = result.raw_responses[-1].response_id
        return ModelCallMetadata(
            request_model=_request_model(self._run_config, result.last_agent),
            response_id=None if response_id == FAKE_RESPONSES_ID else response_id,
        )

    def _request_tool_calls(
        self,
        active_turn: ActiveTurn,
        result: RunResultStreaming,
        usage: AgentUsage,
        model_call_metadata: ModelCallMetadata,
        new_messages: Sequence[FrameworkMessage],
    ) -> ToolCallsRequested:
        tool_calls: list[DeferredToolCall] = []
        for interruption in result.interruptions:
            tool_call_id = interruption.call_id or ""
            if self._graph.is_source_tool_interruption(interruption):
                tool_calls.append(self._source_tool_call(active_turn, interruption))
                continue
            tool = self._graph.find_interrupted_tool(active_turn, interruption)
            tool_calls.append(
                DeferredToolCall(
                    tool_call_id=tool_call_id,
                    tool_name=tool.qualified_name,
                    arguments=interruption.arguments or "{}",
                    policy=active_turn.resolve_tool_call_policy(tool, tool_call_id),
                )
            )
        state_json = result.to_state().to_json(context_serializer=_omit_application_context)
        return ToolCallsRequested(
            framework_run_state=json.dumps(state_json, ensure_ascii=False),
            tool_calls=tool_calls,
            usage=usage,
            model_call_metadata=model_call_metadata,
            new_messages=new_messages,
        )

    def _source_tool_call(
        self, active_turn: ActiveTurn, interruption: ToolApprovalItem
    ) -> DeferredToolCall:
        # The source builds the call, so its effect class, approval, and write ordering apply.
        source_tools = active_turn.source_tools
        deferred = (
            None
            if source_tools is None
            else source_tools.deferred_tool_call(
                active_turn.turn,
                tool_call_id=interruption.call_id or "",
                tool_name=interruption.tool_name or "",
                arguments=interruption.arguments or "{}",
            )
        )
        if deferred is None:
            raise RuntimeError(
                f"the model called tool source tool {interruption.tool_name}, which this "
                "model call's listing does not offer"
            )
        return deferred


def _turn_input_items(turn: AgentTurnContext) -> list[Any]:
    items = read_input_items(turn.messages)
    if turn.context_summary is not None:
        note = build_context_summary_note(turn.context_summary)
        items.insert(0, build_user_input_item(note))
    return items


def _remaining_max_turns(max_turns: int | None, framework_run_state: str) -> int | None:
    # A rebuilt run starts its SDK turn count again, so it gets only the turns left.
    if max_turns is None:
        return None
    current_turn = json.loads(framework_run_state).get("current_turn")
    return max_turns - current_turn if isinstance(current_turn, int) else max_turns


def _describe_for_summary(message: AgentMessage, hides_tool_outputs: bool) -> str | None:
    # Reasoning and server compaction items are encrypted for the provider, not text.
    if message.role is MessageRole.ASSISTANT and message.text is None:
        if json.loads(message.framework_item).get("type") in _OPAQUE_ITEM_TYPES:
            return None
    if hides_tool_outputs:
        return describe_stored_message_without_tool_output(message)
    return describe_stored_message(message)


def _estimate_agent_prompt_tokens(agent: Agent[Any]) -> int:
    parts: list[str] = []
    if isinstance(agent.instructions, str):
        parts.append(agent.instructions)
    if agent.handoff_description:
        parts.append(agent.handoff_description)
    for tool in agent.tools:
        if isinstance(tool, FunctionTool):
            schema = json.dumps(tool.params_json_schema, default=str)
            parts.extend((tool.name, tool.description, schema))
        else:
            parts.append(repr(tool))
    for target in agent.handoffs:
        if isinstance(target, Handoff):
            schema = json.dumps(target.input_json_schema, default=str)
            parts.extend((target.tool_name, target.tool_description, schema))
        else:
            parts.extend((target.name, target.handoff_description or ""))
    return sum(map(estimate_text_tokens, parts))


def _validate_tool_arguments(tool: DeferrableFunctionTool, arguments: str) -> None:
    try:
        parsed = json.loads(arguments) if arguments.strip() else {}
    except json.JSONDecodeError as error:
        raise ToolExecutionError(f"Invalid JSON input for tool {tool.name}: {error}") from error
    if not isinstance(parsed, dict):
        raise ToolExecutionError(f"Invalid JSON input for tool {tool.name}: expected an object")
    if tool.arguments_model is None:
        return
    try:
        tool.arguments_model(**parsed)
    except ValidationError as error:
        raise ToolExecutionError(f"Invalid JSON input for tool {tool.name}: {error}") from error


async def _run_tool_input_guardrails(
    tool: DeferrableFunctionTool, context: ToolContext[Any]
) -> None:
    for guardrail in tool.original_tool.tool_input_guardrails or []:
        output = await guardrail.run(
            ToolInputGuardrailData(context=context, agent=tool.owner_agent)
        )
        behavior = output.behavior
        if behavior["type"] == "reject_content":
            raise ToolExecutionError(behavior["message"])
        if behavior["type"] == "raise_exception":
            raise ToolExecutionError(
                f"tool input guardrail {guardrail.get_name()} stopped the call to {tool.name}"
            )


def _reject_nested_interruptions(tool: DeferrableFunctionTool, context: ToolContext[Any]) -> None:
    if not getattr(tool.original_tool, "_is_agent_tool", False) or context.tool_call is None:
        return
    nested_result = consume_agent_tool_run_result(
        context.tool_call, scope_id=get_agent_tool_state_scope(context)
    )
    interruptions = getattr(nested_result, "interruptions", None)
    if interruptions:
        names = ", ".join(str(interruption.name) for interruption in interruptions)
        raise ToolExecutionError(
            f"agent tool {tool.name} stopped for a nested approval of {names}, which a tool "
            "call Step cannot wait for"
        )


def _record_tool_output(tool: DeferrableFunctionTool, output: Any) -> str:
    adapter = tool.output_type_adapter
    if adapter is None:
        return format_tool_output(output)
    if isinstance(output, str):
        return output
    try:
        validated = adapter.validate_python(output)
    except ValidationError:
        # The validation error's text holds the invalid output.
        raise UserError(_output_type_mismatch_message(tool)) from None
    # The resumed run validates the recorded text with the same adapter.
    return adapter.dump_json(validated, by_alias=True).decode()


_OUTPUT_TYPE_MISMATCH_TEXT = "returned an output that does not match its declared output type"

# The TypeScript adapter records the same text, so either Worker reads the other's evidence.
_UNCHANGED_TOOL_OUTPUT_EVIDENCE = '{"v":1,"output_reaches_model_unchanged":true}'


def _output_type_mismatch_message(tool: DeferrableFunctionTool) -> str:
    return f"Function tool {tool.name} {_OUTPUT_TYPE_MISMATCH_TEXT}"


def _is_output_type_mismatch(tool: DeferrableFunctionTool, error: UserError) -> bool:
    return (
        tool.output_type_adapter is not None
        and isinstance(error.__cause__, ValidationError)
        and _OUTPUT_TYPE_MISMATCH_TEXT in str(error)
    )


def _omit_application_context(context: Any) -> Mapping[str, Any]:
    return {}


def _request_model(run_config: RunConfig | None, agent: Agent[Any]) -> str | None:
    # A Model instance names no model; without a name, the model provider picks one.
    model = agent.model if run_config is None or run_config.model is None else run_config.model
    return model if isinstance(model, str) and model else None


def _shared_request_model(run_config: RunConfig | None, agents: Sequence[Agent[Any]]) -> str | None:
    request_models = {_request_model(run_config, agent) for agent in agents}
    return request_models.pop() if len(request_models) == 1 else None


def _segment_usage(total: Usage, restored: Usage) -> AgentUsage:
    return AgentUsage(
        model_calls=total.requests - restored.requests,
        input_tokens=total.input_tokens - restored.input_tokens,
        output_tokens=total.output_tokens - restored.output_tokens,
        cached_input_tokens=total.input_tokens_details.cached_tokens
        - restored.input_tokens_details.cached_tokens,
        reasoning_tokens=total.output_tokens_details.reasoning_tokens
        - restored.output_tokens_details.reasoning_tokens,
    )
