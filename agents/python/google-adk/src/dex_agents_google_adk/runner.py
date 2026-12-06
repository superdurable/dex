# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

"""Run Google ADK agents inside the durable Dex agent session Flow, in Step mode."""

from __future__ import annotations

import json
import logging
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import replace
from datetime import timedelta

from google.adk.agents import BaseAgent, LlmAgent, ParallelAgent
from google.adk.agents.invocation_context import InvocationContext, new_invocation_context_id
from google.adk.agents.run_config import RunConfig, StreamingMode
from google.adk.apps import App, ResumabilityConfig
from google.adk.artifacts import BaseArtifactService
from google.adk.auth.credential_service.base_credential_service import BaseCredentialService
from google.adk.events import Event
from google.adk.flows.llm_flows.functions import REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
from google.adk.memory import BaseMemoryService
from google.adk.models import BaseLlm, LlmRequest, LlmResponse
from google.adk.plugins.plugin_manager import PluginManager
from google.adk.runners import Runner
from google.adk.tools import ToolContext
from google.adk.tools.tool_confirmation import ToolConfirmation
from google.genai import types

from dex_agents import (
    CONTEXT_SUMMARY_INSTRUCTIONS,
    DEFAULT_AGENT_EVENTS_CAPACITY_BYTES,
    DEFAULT_RETAINED_MESSAGE_LIMIT,
    OUTCOME_UNKNOWN_TOOL_RESULT,
    AgentEventWriter,
    AgentImageReference,
    AgentMessage,
    AgentSessionFlow,
    AgentSessionOptions,
    AgentToolCall,
    AgentTracingOptions,
    AgentTurnContext,
    AgentTurnOutcome,
    AgentUsage,
    CompactionPolicy,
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
    ToolEffect,
    ToolExecutionError,
    ToolExecutionResult,
    ToolPolicy,
    TurnCompleted,
    build_context_summary_prompt,
    collect_turn_images,
    describe_stored_message_without_tool_output,
    estimate_stored_input_tokens,
    select_turn_boundary_cutoff,
)
from dex_agents.builtin_loop import (
    DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
    FrameworkToolSourceRouter,
    ToolSource,
)
from dex_agents_google_adk._compaction import (
    build_summary_events,
    carry_summary_state,
    estimate_agent_tree_prompt_tokens,
    has_active_task_at,
    resolve_summary_llm,
    without_carried_state,
)
from dex_agents_google_adk._history import (
    build_adk_session,
    deserialize_adk_event,
    framework_message_for_adk_event,
    is_adk_event_kept_after_turn,
    serialize_adk_event,
    stored_adk_events,
    without_confirmation_plumbing,
)
from dex_agents_google_adk._images import (
    extract_tool_result_images,
    image_placeholder_part,
    image_references_in_parts,
)
from dex_agents_google_adk._paused_call_tools import (
    install_paused_call_toolset,
    offer_paused_call_tools,
)
from dex_agents_google_adk._run_state import SuspendedAdkTurn
from dex_agents_google_adk._session_service import TurnSessionService
from dex_agents_google_adk._tool_deferral import (
    ToolDeferralPlugin,
    adk_framework_tool_names,
    encode_tool_output,
    find_agent_tool,
    install_source_toolset,
    recorded_tool_response,
    require_distinct_tool_names,
    require_supported_agent_tree,
)
from dex_agents_google_adk._tool_sources import offer_source_tools
from dex_agents_google_adk.tools import IDEMPOTENCY_KEY_CUSTOM_METADATA_KEY

#: ADK user ID of every session unless ``AdkAgentRunner`` gets another.
DEFAULT_ADK_USER_ID = "user"

#: Model-visible result of a succeeded call in a turn that ended before ADK resumed it.
#:
#: ``AdkAgentRunner.build_unfinished_turn_messages`` stores it as
#: ``{"result": UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT}`` in place of the
#: recorded output when the user steers or cancels a turn, or the turn fails,
#: while its calls wait. A resumed invocation passes the output through
#: application code, such as an ``after_tool_callback``, a plugin, or an
#: ``on_event_callback``, which may redact it; the unfinished turn runs none,
#: so it stores this fixed text instead. The text keeps the known success, so
#: the model does not repeat a write.
#:
#: .. versionadded:: 0.6.12
UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT = (
    "The tool call succeeded. Its output is omitted because the turn ended before the "
    "application processed it. Do not repeat the call."
)

_logger = logging.getLogger(__name__)


class AdkAgentRunner:
    """Run one Google ADK agent as the framework of a durable Dex agent session.

    Pass the runner to ``AgentSessionFlow``, or build both at once with
    ``adk_agent_session_flow``. The session runs in Step mode: each
    ``RunModel`` Step rebuilds the ADK session from the Dex session's stored
    events, runs the agent with a fresh ADK ``Runner`` until the model asks for
    tools or answers, and returns the events ADK appended. One Flow ID is one
    ADK session ID.

    ADK runs no tool inside ``RunModel``, READ tools included, except the ADK
    control tools that steer the invocation itself, such as
    ``transfer_to_agent``. The adapter's plugin pauses every other call through
    ADK's own tool confirmation, and the session Flow runs each call in its own
    Dex Step, in parallel. The next ``RunModel`` answers each
    ``adk_request_confirmation`` call, and the plugin gives ADK the recorded
    result instead of running the tool. When the user steers or cancels the
    turn, or it fails, before that, ``build_unfinished_turn_messages`` stores
    the turn's events with each call's recorded result.

    Tool sources, such as ``ConnectorToolSource``, add tools that every
    ``RunModel`` lists and offers to every ``LlmAgent`` of the tree. ADK
    resumes a confirmed call only with one of the agent's own tools, so the
    runner adds one toolset to each ``LlmAgent``'s ``tools`` when it is
    built; outside this runner's ``RunModel`` that toolset lists nothing.
    Every call of a source tool, reads included, pauses like any other call
    and runs once in its own tool Step through the source that built it. The
    source picks the effect class, the approval, the write ordering, and the
    tool Step's timeout and retry policy. The agent's ``before_tool_callback``
    chain still sees the call first. The runner polls no tool tasks, so a
    source call that starts one records ``FAILED`` for a ``READ`` call and
    ``OUTCOME_UNKNOWN`` otherwise.

    The runner implements ``ContextCompactionRunner``. Set
    ``AgentSessionOptions.compaction`` to compact at turn boundaries: the summary
    replaces the summarized events in the rebuilt ADK session, as a user event
    that also restores the ADK session state and the agent that replied last.
    Without a policy nothing changes.

    Pass a ``media_store`` to let the session take images. User images and
    the images of tool results then reach the model as inline image parts,
    while the session stores only references. Without a store the runner
    has no ``build_user_message_with_images``, so the session refuses images.

    The runner holds no per-session state, so one instance serves every
    session of its Flow type, also concurrently. The agent, its tools,
    toolsets, plugins, and the optional services stay owned by the
    application: the runner never closes them.

    Example:
        >>> from google.adk.agents import LlmAgent
        >>> agent = LlmAgent(name="support", model="gemini-2.5-flash",
        ...                  tools=[search_tickets, refund_order])
        >>> flow = AgentSessionFlow(AdkAgentRunner(agent), flow_type="SupportAgent",
        ...     options=AgentSessionOptions(tool_policies={
        ...         "search_tickets": ToolPolicy(ToolEffect.READ)}))
    """

    build_user_message_with_images: Callable[[str, Sequence[AgentImageReference]], FrameworkMessage]
    """Store user text and images as an ADK user event, only with a ``media_store``.

    The constructor sets this attribute only when it gets a ``media_store``.
    See ``ImageUserMessageBuilder``. The session calls it instead of
    ``build_user_message`` for a message with images. The event holds the
    text part, then one ``file_data`` part per image, in order, whose
    ``file_uri`` is the reference's ``uri``. Right before each model call the
    runner replaces those parts with the bytes as ``inline_data``.

    .. versionadded:: 0.5.0
    """

    def __init__(
        self,
        agent: BaseAgent | App,
        *,
        run_config: RunConfig | None = None,
        user_id: str = DEFAULT_ADK_USER_ID,
        artifact_service: BaseArtifactService | None = None,
        memory_service: BaseMemoryService | None = None,
        credential_service: BaseCredentialService | None = None,
        summary_model: BaseLlm | str | None = None,
        tool_sources: Sequence[ToolSource] = (),
        tool_source_listing_timeout: timedelta = DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
        media_store: MediaStore | None = None,
    ) -> None:
        """Wrap an ADK agent or App.

        Construct the runner once at Worker startup and keep it for the life of
        the process. The agent and App must not change after construction.

        Args:
            agent: The root agent, or an ``App`` that carries the root agent,
                plugins, and compaction or context cache configuration. A bare
                agent becomes ``App(name=agent.name, root_agent=agent)``. The
                root must be a ``BaseAgent``, such as an ``LlmAgent`` or
                ``SequentialAgent``. The adapter always runs the App as
                resumable, because a paused turn resumes its ADK invocation.
            run_config: ADK run configuration for every run. ``None`` uses
                ``RunConfig(streaming_mode=StreamingMode.SSE)`` so model text
                reaches ``AgentEvents`` as it streams.
            user_id: ADK user ID of every session, which tools read as
                ``tool_context.user_id``. Defaults to ``"user"``.
            artifact_service: ADK artifact service, or ``None`` for none.
            memory_service: ADK memory service, or ``None`` for none.
            credential_service: ADK credential service, or ``None`` for none.
            summary_model: Model of the ``CompactContext`` summary call, an ADK
                ``BaseLlm`` or a model name. ``None`` uses the model of the
                first ``LlmAgent`` of the tree.

                .. versionadded:: 0.3.0
            tool_sources: Tool sources, such as ``ConnectorToolSource``, whose
                tools every ``RunModel`` lists and offers to every ``LlmAgent``
                of the tree. Each source has a unique ``source_name``, which
                the runner stores with every call it builds, so the tool Step
                reaches that source on any Worker. A ``tool_policies`` entry
                for a connector tool changes only its approval. With sources,
                the runner adds a toolset to each ``LlmAgent``'s ``tools``.
                Defaults to none.

                .. versionadded:: 0.4.0
            tool_source_listing_timeout: How long one ``RunModel`` waits for
                each source's ``list_tools``. A source that fails or takes
                longer offers no tools in that model call, except tools the
                turn already called. Defaults to 10 seconds.

                .. versionadded:: 0.4.0
            media_store: The store that holds the session's images, such as
                ``S3MediaStore``. Every Worker and every client that uploads
                images must reach the same store. With a store, the runner
                sets ``build_user_message_with_images``, so the session
                accepts user images. Each model call reads the images of the
                replayed events from the store and sends them as inline image
                parts; a failed read fails that model call, which ``RunModel``
                retries. A tool result's ``images`` reach the model as
                ``FunctionResponse.parts``. An ADK tool that returns image
                ``types.Part`` values with ``inline_data`` gets them uploaded
                in its tool Step, so the record keeps references. ``None``,
                the default, refuses user images and ignores tool result
                images, as before.

                .. versionadded:: 0.5.0

        Raises:
            TypeError: If the App's root is not a ``BaseAgent``, or a tool
                source lacks a ``ToolSource`` method or a non-blank
                ``source_name``.
            ValueError: If two agents of the tree declare different tools with
                one name, because a tool Step finds its tool by name; if an
                agent has a code executor other than ``BuiltInCodeExecutor``,
                because it would run code inside ``RunModel``; or if a
                ``task`` or ``single_turn`` sub-agent sits under a root that is
                not an ``LlmAgent``, which ADK does not support. Also if two
                tool sources share a ``source_name``, a source's
                ``declared_tool_names`` repeat a tool, an agent name, or an
                ADK control tool of the tree, or another source's tool, or
                ``tool_source_listing_timeout`` is not positive.
        """
        app = agent if isinstance(agent, App) else App(name=agent.name, root_agent=agent)
        if not isinstance(app.root_agent, BaseAgent):
            raise TypeError("the ADK App root must be a BaseAgent")
        require_supported_agent_tree(app.root_agent)
        require_distinct_tool_names(app.root_agent)
        self._tool_sources = FrameworkToolSourceRouter(
            tool_sources,
            reserved_tool_names=adk_framework_tool_names(app.root_agent),
            listing_timeout=tool_source_listing_timeout,
        )
        if tool_sources:
            install_source_toolset(app.root_agent, self._tool_sources)
        self._paused_call_toolset = install_paused_call_toolset(app.root_agent)
        self._app = app
        self._root_agent: BaseAgent = app.root_agent
        self._run_config = run_config or RunConfig(streaming_mode=StreamingMode.SSE)
        self._user_id = user_id
        self._artifact_service = artifact_service
        self._memory_service = memory_service
        self._credential_service = credential_service
        self._summary_model = summary_model
        self._fixed_input_tokens: int | None = None
        self._media_store = media_store
        if media_store is not None:
            # The session accepts images only from a runner that has this method.
            self.build_user_message_with_images = self._build_user_message_with_images

    @property
    def app(self) -> App:
        """Return the ADK App this runner runs.

        Returns:
            The App passed to the constructor, or the App built around the agent.
        """
        return self._app

    def build_user_message(self, text: str) -> FrameworkMessage:
        """Store user text as an ADK user event that starts a new ADK invocation.

        The session Flow calls it once per user message, and once for the
        note it stores after a failed turn that ran tools. ADK appends its own
        copy of a user message when the turn's first ``RunModel`` starts the
        invocation; later turns replay the stored event with that copy's
        invocation ID and isolation scope. A note replays as user text, so the
        next model call sees it.

        Args:
            text: The user message text.

        Returns:
            A ``MessageRole.USER`` message whose ``framework_item`` is the ADK
            event JSON.
        """
        event = Event(
            invocation_id=new_invocation_context_id(),
            author="user",
            content=types.Content(role="user", parts=[types.Part(text=text)]),
        )
        return FrameworkMessage(
            role=MessageRole.USER, text=text, framework_item=serialize_adk_event(event)
        )

    def _build_user_message_with_images(
        self, text: str, images: Sequence[AgentImageReference]
    ) -> FrameworkMessage:
        event = Event(
            invocation_id=new_invocation_context_id(),
            author="user",
            content=types.Content(
                role="user",
                parts=[types.Part(text=text), *(image_placeholder_part(image) for image in images)],
            ),
        )
        return FrameworkMessage(
            role=MessageRole.USER, text=text, framework_item=serialize_adk_event(event)
        )

    async def run_model_step(self, turn: AgentTurnContext) -> AgentTurnOutcome:
        """Run the ADK invocation of a turn until the model asks for tools or answers.

        The turn's first ``RunModel`` gives ADK the user message, and ADK
        appends it as it would for any new message, so plugins and task-mode
        sub-agents see it as usual. A later ``RunModel`` resumes the paused
        invocation: it answers every ``adk_request_confirmation`` call, one
        message per ADK branch, with ``confirmed`` set to whether the call was
        approved. ADK re-executes the confirmed calls, and the plugin returns
        each recorded result. A paused call whose tool a deploy renamed or
        removed replays through an undeclared stand-in of the old name, which
        the model never sees.

        .. versionchanged:: 0.6.15
            A paused call whose tool is gone replays its record instead of
            failing the turn with "Tool ... is not registered".

        An ``LlmAgent`` makes one model call per ``RunModel``. Agents that
        continue without tools, such as the next agent of a ``SequentialAgent``,
        the target of ``transfer_to_agent``, or the other branches of a
        ``ParallelAgent``, make their model calls in the same ``RunModel``.

        Args:
            turn: Committed session state for this model step.

        Returns:
            ``ToolCallsRequested`` with every tool call ADK paused on, in call
            order, or ``TurnCompleted`` with every event of the turn.

        Raises:
            RuntimeError: If ADK paused for something a Dex session cannot
                answer, such as a credential request; if one model response
                mixes an ADK control tool with other tool calls; if a tool's
                name resolves to another agent's tool; if a read
                ``AgentTool`` wraps an agent with write tools; if the tool
                calls span several ADK branches other than ``LlmAgent``
                branches of a root ``ParallelAgent``; or if a resumed call did
                not get its
                recorded result.
            ValueError: If a tool source listed a name that another source
                lists, or that a tool, an agent, or an ADK control tool of the
                tree uses.
            Exception: Any exception from ADK, the model, or a control tool.
        """
        user_message_index = _turn_user_message_index(turn)
        earlier_events = stored_adk_events(turn.messages[:user_message_index])
        if turn.context_summary is not None:
            earlier_events = [*build_summary_events(turn.context_summary), *earlier_events]
        suspended: SuspendedAdkTurn | None = None
        if turn.framework_run_state is None:
            resumed_events: Sequence[Event] = []
            new_messages = [_stored_user_content(turn.messages[user_message_index])]
        else:
            suspended = SuspendedAdkTurn.from_framework_run_state(turn.framework_run_state)
            resumed_events = suspended.events
            new_messages = _confirmation_response_messages(turn, suspended)
        session_service = TurnSessionService(
            build_adk_session(
                app_name=self._app.name,
                user_id=self._user_id,
                session_id=turn.flow_id,
                events=[*earlier_events, *resumed_events],
            )
        )
        source_tools = await self._tool_sources.list_source_tools(turn)
        image_references_by_uri = (
            {}
            if self._media_store is None
            else {reference.uri: reference for reference in collect_turn_images(turn)}
        )
        deferral_plugin = ToolDeferralPlugin(
            turn,
            turn.flow_id,
            self._root_agent,
            source_tools,
            () if suspended is None else suspended.confirmation_request_ids.keys(),
            self._media_store,
            image_references_by_uri,
        )
        live_events = _LiveAdkEventWriter(turn.events, deferral_plugin.control_tool_names)
        runner = Runner(
            app=self._app.model_copy(
                update={
                    "plugins": [*self._app.plugins, deferral_plugin],
                    "resumability_config": ResumabilityConfig(is_resumable=True),
                }
            ),
            session_service=session_service,
            artifact_service=self._artifact_service,
            memory_service=self._memory_service,
            credential_service=self._credential_service,
        )
        with (
            offer_source_tools(self._tool_sources, source_tools),
            offer_paused_call_tools(
                self._paused_call_toolset, _paused_call_tool_names(turn, suspended)
            ),
        ):
            for new_message in new_messages:
                async for event in runner.run_async(
                    user_id=self._user_id,
                    session_id=turn.flow_id,
                    invocation_id=None if suspended is None else suspended.invocation_id,
                    new_message=new_message,
                    run_config=self._run_config,
                ):
                    live_events.write(event)
        segment_events = session_service.appended_events
        if suspended is not None:
            _raise_for_missing_recorded_responses(segment_events, suspended)
        if suspended is None:
            user_event = _appended_user_event(segment_events)
            invocation_id, user_event_id = user_event.invocation_id, user_event.id
        else:
            invocation_id, user_event_id = suspended.invocation_id, suspended.user_event_id
        turn_events = [*resumed_events, *segment_events]
        deferred = _in_model_order(segment_events, deferral_plugin.deferred_tool_calls)
        _raise_for_control_tools_beside_deferred_calls(
            segment_events, deferral_plugin.control_tool_names, deferred
        )
        confirmation_request_ids = _confirmation_request_ids(segment_events, deferred)
        _raise_for_tool_calls_across_resumable_branches(segment_events, deferred, self._root_agent)
        _raise_for_unanswered_pauses(
            segment_events, turn_events, set(confirmation_request_ids.values())
        )
        usage = _segment_usage(segment_events, deferral_plugin.model_call_count)
        model_call_metadata = _model_call_metadata(
            deferral_plugin.requested_models, deferral_plugin.model_responses
        )
        if not deferred:
            return TurnCompleted(
                new_messages=[
                    _framework_message_with_images(event, image_references_by_uri)
                    for event in without_confirmation_plumbing(turn_events)
                    if event.id != user_event_id and is_adk_event_kept_after_turn(event)
                ],
                usage=usage,
                model_call_metadata=model_call_metadata,
            )
        return ToolCallsRequested(
            framework_run_state=SuspendedAdkTurn(
                invocation_id=invocation_id,
                user_event_id=user_event_id,
                events=turn_events,
                confirmation_request_ids=confirmation_request_ids,
            ).to_framework_run_state(),
            tool_calls=deferred,
            usage=usage,
            model_call_metadata=model_call_metadata,
        )

    def build_unfinished_turn_messages(self, turn: AgentTurnContext) -> Sequence[FrameworkMessage]:
        """Return the events of a turn that ends without a final answer.

        The session calls it when the user steers or cancels a turn, and when
        a turn fails. The run state holds every event of the turn so far, so
        this method returns them as a completed turn would store them,
        without the user event and the confirmation requests. It adds one
        function response event for the tool calls that waited on their
        Steps. A failed or rejected call gets its record's error, such as the
        steering or cancellation result, as the resumed invocation would have
        given it. A succeeded call gets
        ``{"result": UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT}``, never the
        recorded output: a resumed invocation passes that output through
        application code, such as tool callbacks and plugins, and this method
        runs none. The model still learns that the call succeeded and is told
        not to repeat it. A succeeded call of an earlier step of the turn,
        already answered in the run state, gets the same result, because a
        plugin or model callback may have changed it in the model's copy only.
        A call without a final record gets
        ``OUTCOME_UNKNOWN_TOOL_RESULT``. Each
        event carries the author, branch, and isolation scope of the event
        that made its calls, so every agent of a ``ParallelAgent`` sees its
        own results. The next turn then replays a complete history, and the
        session stores no note in its place.

        The method reads only the turn's run state and records, and derives
        each new event's ID and timestamp from them, so the same committed
        state gives the same messages. It makes no model call and runs no
        tool. Applications call it only in tests.

        .. versionadded:: 0.6.12

        Example:
            >>> messages = runner.build_unfinished_turn_messages(ended_turn)
            >>> messages[-1].role
            <MessageRole.TOOL: 'tool'>

        .. versionchanged:: 0.6.20
           A succeeded call already answered in the run state gets
           ``UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT`` too.

        Args:
            turn: The ending turn, with its run state and its records.

        Returns:
            The turn's events after its user event, each as a stored message,
            ending with the function responses of the unanswered calls.
            Empty when the turn has no run state.

        Raises:
            ValueError: If the run state has an unknown version. The session
                then stores its note instead.
        """
        if turn.framework_run_state is None:
            return []
        suspended = SuspendedAdkTurn.from_framework_run_state(turn.framework_run_state)
        turn_events = without_confirmation_plumbing(suspended.events)
        response_events = _unfinished_tool_response_events(turn, turn_events)
        turn_events = [_omit_succeeded_function_responses(turn, event) for event in turn_events]
        image_references_by_uri = (
            {}
            if self._media_store is None
            else {reference.uri: reference for reference in collect_turn_images(turn)}
        )
        return [
            _framework_message_with_images(event, image_references_by_uri)
            for event in [*turn_events, *response_events]
            if event.id != suspended.user_event_id and is_adk_event_kept_after_turn(event)
        ]

    def estimate_input_tokens(self, turn: AgentTurnContext) -> int:
        """Estimate the next model input from the stored events and the agents' prompts.

        ADK builds the request, so this counts every stored event as stored,
        the summary, the suspended events of a resumed call, and the largest
        static instruction and tool declarations of an agent in the tree.
        Instruction providers and toolsets are not visible here; cover them
        with ``CompactionPolicy.reserved_input_tokens``.

        .. versionadded:: 0.3.0

        Args:
            turn: The context of the next model step.

        Returns:
            The estimated input tokens, from ``estimate_text_tokens``.
        """
        if self._fixed_input_tokens is None:
            # The agent tree must not change after construction, so its prompt size is fixed.
            self._fixed_input_tokens = estimate_agent_tree_prompt_tokens(self._root_agent)
        return estimate_stored_input_tokens(turn, fixed_input_tokens=self._fixed_input_tokens)

    def select_compaction_cutoff(
        self, turn: AgentTurnContext, retained_token_budget: int
    ) -> int | None:
        """Choose the last event to summarize, at a boundary between turns.

        The runner does not compact while a task-mode sub-agent waits for the
        user across turns, because ADK finds that task from its events.

        .. versionadded:: 0.3.0

        Args:
            turn: The context of the model step that crossed the threshold.
            retained_token_budget: Tokens that the kept events may use.

        Returns:
            What ``select_turn_boundary_cutoff`` returns, or ``None`` while a
            task is open at that boundary.
        """
        cutoff = select_turn_boundary_cutoff(turn, retained_token_budget)
        if cutoff is None or has_active_task_at(turn.messages, cutoff, self._app.name):
            return None
        return cutoff

    async def summarize_context(self, request: ContextSummaryRequest) -> ContextSummaryResult:
        """Write a new summary with one ADK model call, and carry the session state.

        The call goes to ``summary_model`` with ``CONTEXT_SUMMARY_INSTRUCTIONS``
        and no tools. After the model's text, the summary keeps a line that
        starts with ``SUMMARY_STATE_MARKER`` and holds the ADK session state
        that the summarized events set, and the agent that replied last. The
        runner restores both, and keeps that line out of the model input.
        The prompt shows ``CONTEXT_SUMMARY_OMITTED_TOOL_OUTPUT`` instead of
        each tool output, because callbacks and plugins may change function
        responses in each model call, and they do not run here.

        .. versionadded:: 0.3.0

        .. versionchanged:: 0.6.20
           The prompt omits every tool output.

        Args:
            request: The previous summary and the events to summarize.

        Returns:
            The summary text and the usage of the call.

        Raises:
            ValueError: If no model is found, or the model returned no text.
            Exception: Any error of the model fails the attempt.
        """
        llm = resolve_summary_llm(self._summary_model, self._root_agent)
        # Callbacks and plugins may change function responses in model calls, not in this prompt.
        prompt = build_context_summary_prompt(
            without_carried_state(request),
            describe_message=describe_stored_message_without_tool_output,
        )
        llm_request = LlmRequest(
            model=llm.model,
            contents=[types.Content(role="user", parts=[types.Part(text=prompt)])],
            config=types.GenerateContentConfig(system_instruction=CONTEXT_SUMMARY_INSTRUCTIONS),
        )
        responses = [response async for response in llm.generate_content_async(llm_request)]
        text = "".join(
            part.text
            for response in responses
            if response.content is not None and not response.partial
            for part in response.content.parts or []
            if part.text and not part.thought
        ).strip()
        if not text:
            raise ValueError("the summary model call returned no text")
        usage = _segment_usage(
            [Event(author="summary", usage_metadata=r.usage_metadata) for r in responses],
            1,
        )
        return ContextSummaryResult(
            text=carry_summary_state(text, request),
            usage=usage,
            model_call_metadata=_model_call_metadata([llm.model], responses),
        )

    async def execute_deferred_tool_call(self, call: DeferredToolExecution) -> DeferredToolOutcome:
        """Run one tool call once, in its Dex tool Step, outside the ADK run.

        A call that a tool source built goes to that source instead, found by
        the source name stored with the call, with the source's own reference
        and the tool Step's live context.

        The tool is the first tool with the record's name in a depth-first walk
        of the agent tree; ``RunModel`` already failed the turn when that is not
        the calling agent's tool. It runs with a fresh ``ToolContext`` whose
        ``function_call_id`` is the tool call ID and whose session ID is the
        Flow ID. Its session has no events and empty state. Its
        ``tool_context.custom_metadata`` carries the call's idempotency key,
        which ``idempotency_key_for_tool_call`` reads. An approved call gets
        ``tool_context.tool_confirmation`` with ``confirmed=True``, so a tool
        built with ``require_confirmation`` runs instead of asking again. Tool
        calls of one model response run concurrently in parallel Steps.

        Args:
            call: The record to run and its idempotency key.

        Returns:
            The tool result: a bare string as is, any other result as the JSON
            text of its ADK function response. For a source call, the source's
            outcome.

        Raises:
            ToolExecutionError: If the tool or source raised it, or the tool
                asked for a confirmation or credential inside its Step.
            ToolOutcomeUnknownError: The source cannot tell whether the call
                took effect. The session records ``OUTCOME_UNKNOWN``.
            LookupError: If no agent in the tree has the tool, or a source
                built the call but no source of that name is configured on
                this Worker.
            Exception: Any other exception from the tool fails the Step attempt;
                after the last attempt the session records ``failed`` for a
                read and ``outcome_unknown`` for a write.
        """
        record = call.tool_call
        if self._tool_sources.is_source_tool_call(record):
            return await self._tool_sources.execute_deferred_tool_call(call)
        session = build_adk_session(
            app_name=self._app.name, user_id=self._user_id, session_id=call.flow_id, events=[]
        )
        invocation_context = InvocationContext(
            session_service=TurnSessionService(session),
            artifact_service=self._artifact_service,
            memory_service=self._memory_service,
            credential_service=self._credential_service,
            invocation_id=new_invocation_context_id(),
            agent=self._root_agent,
            session=session,
            run_config=self._run_config.model_copy(
                update={
                    "custom_metadata": {
                        **(self._run_config.custom_metadata or {}),
                        IDEMPOTENCY_KEY_CUSTOM_METADATA_KEY: call.idempotency_key,
                    }
                }
            ),
            plugin_manager=PluginManager(plugins=list(self._app.plugins)),
        )
        found = await find_agent_tool(self._root_agent, record.tool_name, invocation_context)
        if found is None:
            raise LookupError(f"no agent under {self._root_agent.name} has tool {record.tool_name}")
        invocation_context.agent, tool = found
        dex_approval = ToolConfirmation(confirmed=True) if record.requires_approval else None
        tool_context = ToolContext(
            invocation_context,
            function_call_id=record.tool_call_id,
            tool_confirmation=dex_approval,
        )
        result = await tool.run_async(args=json.loads(record.arguments), tool_context=tool_context)
        images: list[AgentImageReference] = []
        if self._media_store is not None:
            result, image_bytes = extract_tool_result_images(result)
            # The upload is idempotent, so a retried Step stores each image once.
            images = [await self._media_store.put_image(data) for data in image_bytes]
        actions = tool_context.actions
        if actions.requested_tool_confirmations or actions.requested_auth_configs:
            raise ToolExecutionError(
                f"tool {record.tool_name} asked for a confirmation or credential while it ran "
                "in its Dex Step, which cannot answer it"
            )
        if actions.state_delta or actions.artifact_delta:
            _logger.warning(
                "deferred ADK tool %s changed session state or artifacts; Dex discards the change",
                record.tool_name,
            )
        return ToolExecutionResult(output=encode_tool_output(result), images=images)

    def tool_call_step_options(self, tool_call: AgentToolCall) -> ToolCallStepOptions | None:
        """Return a tool source's options for one call's tool Step.

        A source that defines ``tool_call_step_options(tool_call)`` gives its
        calls their own timeout and retry policy, as ``ConnectorToolSource``
        does from each operation's manifest. ADK tools keep the tool Steps'
        defaults.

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


def adk_agent_session_flow(
    agent: BaseAgent | App,
    *,
    flow_type: str,
    tool_policies: Mapping[str, ToolPolicy] | None = None,
    default_tool_effect: ToolEffect = ToolEffect.UNCLASSIFIED,
    interrupt_deadline: timedelta | None = None,
    event_stream_capacity_bytes: int = DEFAULT_AGENT_EVENTS_CAPACITY_BYTES,
    tracing: AgentTracingOptions | None = None,
    run_config: RunConfig | None = None,
    user_id: str = DEFAULT_ADK_USER_ID,
    artifact_service: BaseArtifactService | None = None,
    memory_service: BaseMemoryService | None = None,
    credential_service: BaseCredentialService | None = None,
    compaction: CompactionPolicy | None = None,
    retained_message_limit: int | None = DEFAULT_RETAINED_MESSAGE_LIMIT,
    summary_model: BaseLlm | str | None = None,
    tool_sources: Sequence[ToolSource] = (),
    tool_source_listing_timeout: timedelta = DEFAULT_TOOL_SOURCE_LISTING_TIMEOUT,
    media_store: MediaStore | None = None,
    summary_attributes_indexed: bool = False,
) -> AgentSessionFlow:
    """Build the durable Dex agent session Flow for one Google ADK agent.

    Register the returned Flow in a Registry created with
    ``allow_async_handlers=True`` and serve it with an ``AsyncWorker``. Build it
    once per agent at startup, with a Flow type unique within the Registry.
    Build the same Flow, with the same Flow type, in every process that starts
    sessions or calls their RPCs.

    Tool sources add tools that always run in their own tool Step, reads
    included. ``ConnectorToolSource`` offers reviewed Connector operations
    this way: each call gets the operation's effect class, approval, Call ID,
    timeout, and retry policy from its manifest, as in an agent on the built-in loop.

    Example:
        >>> from google.adk.agents import LlmAgent
        >>> agent = LlmAgent(name="support", model="gemini-2.5-flash",
        ...                  tools=[search_tickets, refund_order])
        >>> flow = adk_agent_session_flow(
        ...     agent,
        ...     flow_type="SupportAgent",
        ...     tool_policies={
        ...         "search_tickets": ToolPolicy(ToolEffect.READ),
        ...         "refund_order": ToolPolicy(ToolEffect.IDEMPOTENT_WRITE,
        ...                                    requires_approval=True),
        ...     },
        ... )
        >>> registry = Registry([flow], allow_async_handlers=True)

    Args:
        agent: The root ``BaseAgent``, or an ``App`` that carries it. See
            ``AdkAgentRunner``.
        flow_type: Protocol Flow type of the agent's sessions, such as
            ``"SupportAgent"``. Keep it stable: running sessions resume by it.
        tool_policies: Policies by tool name. They override ADK metadata and
            ``default_tool_effect``. ``None`` sets none.
        default_tool_effect: Effect of a tool without a policy or ADK metadata.
            Defaults to ``UNCLASSIFIED``: the call runs once, after approval.
        interrupt_deadline: How long an approval may stay pending before the
            session rejects it. ``None`` waits indefinitely.
        event_stream_capacity_bytes: Approximate byte budget of the
            ``AgentEvents`` Stream. Defaults to 10 MiB.
        tracing: OpenTelemetry GenAI span options. ``None``, the default,
            uses ``AgentTracingOptions()``, which emits spans through the global
            tracer provider when the OpenTelemetry API is installed.
        run_config: ADK run configuration. See ``AdkAgentRunner``.
        user_id: ADK user ID of every session. Defaults to ``"user"``.
        artifact_service: ADK artifact service, or ``None`` for none.
        memory_service: ADK memory service, or ``None`` for none.
        credential_service: ADK credential service, or ``None`` for none.
        compaction: When to summarize earlier turns so the model input fits the
            context window. ``None``, the default, never compacts. See
            ``AgentSessionOptions.compaction``.

            .. versionadded:: 0.3.0
        retained_message_limit: With ``compaction``, how many stored messages
            retention keeps. See ``AgentSessionOptions.retained_message_limit``.

            .. versionadded:: 0.3.0
        summary_model: Model of the summary call. See ``AdkAgentRunner``.

            .. versionadded:: 0.3.0
        tool_sources: Tool sources, such as ``ConnectorToolSource``, whose
            tools every ``LlmAgent`` of the tree offers. See
            ``AdkAgentRunner``. A ``tool_policies`` entry for a connector tool
            changes only its approval. Defaults to none.

            .. versionadded:: 0.4.0
        tool_source_listing_timeout: How long one ``RunModel`` waits for each
            source's ``list_tools``. Defaults to 10 seconds.

            .. versionadded:: 0.4.0
        media_store: The store that holds the session's images, such as
            ``S3MediaStore``. With a store, ``send_user_message`` accepts
            images, and user and tool result images reach the model as inline
            image parts while the session stores only references. Build the
            Flow with the same store in every process. ``None``, the default,
            refuses user images. See ``AdkAgentRunner``.

            .. versionadded:: 0.5.0

        summary_attributes_indexed: Whether the session keeps the indexed
            session summary that ``list_agent_sessions`` reads. Defaults to
            ``False``. See ``AgentSessionOptions.summary_attributes_indexed``
            for what it stores and the index keys it registers.

            .. versionadded:: 0.6.0

    Returns:
        An ``AgentSessionFlow`` that runs the agent with an ``AdkAgentRunner``.

    Raises:
        ValueError: If ``flow_type`` is blank, or a capacity or deadline is not
            positive.
        TypeError: If the App's root is not a ``BaseAgent``.
        ValueError: If the agent tree has a feature that cannot run as Dex
            Steps. See ``AdkAgentRunner``.
    """
    return AgentSessionFlow(
        AdkAgentRunner(
            agent,
            run_config=run_config,
            user_id=user_id,
            artifact_service=artifact_service,
            memory_service=memory_service,
            credential_service=credential_service,
            summary_model=summary_model,
            tool_sources=tool_sources,
            tool_source_listing_timeout=tool_source_listing_timeout,
            media_store=media_store,
        ),
        flow_type=flow_type,
        options=AgentSessionOptions(
            tool_policies=tool_policies or {},
            default_tool_effect=default_tool_effect,
            event_stream_capacity_bytes=event_stream_capacity_bytes,
            tracing=AgentTracingOptions() if tracing is None else tracing,
            interrupt_deadline=interrupt_deadline,
            compaction=compaction,
            retained_message_limit=retained_message_limit,
            summary_attributes_indexed=summary_attributes_indexed,
        ),
    )


class _LiveAdkEventWriter:
    """Write streamed model text and control tool completions to ``AgentEvents``."""

    def __init__(self, events: AgentEventWriter, control_tool_names: Mapping[str, str]) -> None:
        self._events = events
        self._control_tool_names = control_tool_names
        self._has_partial_text = False

    def write(self, event: Event) -> None:
        for response in event.get_function_responses():
            tool_name = self._control_tool_names.get(response.id or "")
            if tool_name is not None and not event.partial:
                status = (
                    ToolCallStatus.FAILED
                    if "error" in (response.response or {})
                    else ToolCallStatus.SUCCEEDED
                )
                self._events.write_tool_call_finished(response.id or "", tool_name, status)
        if event.author == "user" or event.content is None or event.content.role != "model":
            return
        if event.partial:
            self._has_partial_text = True
            self._write_text_parts(event)
            return
        # A complete response repeats the text its partial responses already streamed.
        if not self._has_partial_text:
            self._write_text_parts(event)
        self._has_partial_text = False

    def _write_text_parts(self, event: Event) -> None:
        for part in _event_parts(event):
            if not part.text:
                continue
            if part.thought:
                self._events.write_reasoning_delta(part.text)
            else:
                self._events.write_text_delta(part.text)


def _event_parts(event: Event) -> Iterator[types.Part]:
    if event.content is not None:
        yield from event.content.parts or []


def _in_model_order(
    segment_events: Sequence[Event], deferred_tool_calls: Sequence[DeferredToolCall]
) -> list[DeferredToolCall]:
    # ADK runs the calls of one response concurrently; ordered writes need the model's order.
    model_order: dict[str, int] = {}
    for event in segment_events:
        for function_call in event.get_function_calls():
            if function_call.id is not None:
                model_order.setdefault(function_call.id, len(model_order))
    return sorted(
        deferred_tool_calls,
        key=lambda call: model_order.get(call.tool_call_id, len(model_order)),
    )


def _stored_user_content(message: AgentMessage) -> types.Content:
    """Return the content of a stored user event, with any image placeholders."""
    content = deserialize_adk_event(message.framework_item).content
    if content is None:
        raise RuntimeError(f"stored user message {message.sequence} has no content")
    return content


def _framework_message_with_images(
    event: Event, image_references_by_uri: Mapping[str, AgentImageReference]
) -> FrameworkMessage:
    message = framework_message_for_adk_event(event)
    if message.role is not MessageRole.TOOL or event.content is None:
        return message
    images = image_references_in_parts(event.content.parts or [], image_references_by_uri)
    return replace(message, images=images) if images else message


def _turn_user_message_index(turn: AgentTurnContext) -> int:
    for index, message in enumerate(turn.messages):
        if message.role is MessageRole.USER and message.turn_id == turn.turn_id:
            return index
    raise RuntimeError(f"turn {turn.turn_id} has no stored user message")


def _appended_user_event(segment_events: Sequence[Event]) -> Event:
    for event in segment_events:
        if event.author == "user" and not event.get_function_responses():
            return event
    raise RuntimeError("ADK did not append the turn's user message")


def _confirmation_response_messages(
    turn: AgentTurnContext, suspended: SuspendedAdkTurn
) -> list[types.Content]:
    """Answer every confirmation, one message per branch, because ADK stamps one branch."""
    branch_by_request_id = {
        function_call.id: event.branch
        for event in suspended.events
        for function_call in event.get_function_calls()
        if function_call.name == REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
    }
    parts_by_branch: dict[str | None, list[types.Part]] = {}
    for tool_call_id, request_id in suspended.confirmation_request_ids.items():
        record = turn.recorded_tool_call(tool_call_id)
        if record is None or not record.status.is_final:
            raise RuntimeError(f"tool call {tool_call_id} has no final record")
        confirmation = ToolConfirmation(confirmed=record.status is not ToolCallStatus.REJECTED)
        parts_by_branch.setdefault(branch_by_request_id.get(request_id), []).append(
            types.Part(
                function_response=types.FunctionResponse(
                    id=request_id,
                    name=REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
                    response=confirmation.model_dump(by_alias=True, exclude_none=True),
                )
            )
        )
    if not parts_by_branch:
        raise RuntimeError(f"turn {turn.turn_id} resumed without a tool call")
    return [types.Content(role="user", parts=parts) for parts in parts_by_branch.values()]


def _paused_call_tool_names(turn: AgentTurnContext, suspended: SuspendedAdkTurn | None) -> set[str]:
    if suspended is None:
        return set()
    return {
        record.tool_name
        for tool_call_id in suspended.confirmation_request_ids
        if (record := turn.recorded_tool_call(tool_call_id)) is not None
    }


def _unfinished_tool_response_events(
    turn: AgentTurnContext, turn_events: Sequence[Event]
) -> list[Event]:
    """Answer each unanswered call, grouped as ADK groups the responses of aborted calls."""
    answered_call_ids = {
        response.id
        for event in turn_events
        for response in event.get_function_responses()
        if response.id
    }
    calls_by_issuer: dict[tuple[str, str | None, str | None], list[types.FunctionCall]] = {}
    issuing_events: dict[tuple[str, str | None, str | None], Event] = {}
    for event in turn_events:
        for function_call in event.get_function_calls():
            if not function_call.id or function_call.id in answered_call_ids:
                continue
            answered_call_ids.add(function_call.id)
            # A response pairs with its call only in the issuing agent's branch and scope.
            issuer = (event.author, event.branch, event.isolation_scope)
            calls_by_issuer.setdefault(issuer, []).append(function_call)
            issuing_events.setdefault(issuer, event)
    response_events: list[Event] = []
    for issuer, function_calls in calls_by_issuer.items():
        issuing_event = issuing_events[issuer]
        response_events.append(
            Event(
                # Derived from committed state, so a retried Step stores the same event.
                id=str(
                    uuid.uuid5(
                        uuid.NAMESPACE_URL,
                        f"dex-agents-google-adk:{turn.flow_id}/{turn.turn_id}/"
                        f"{function_calls[0].id}",
                    )
                ),
                invocation_id=issuing_event.invocation_id,
                author=issuing_event.author,
                branch=issuing_event.branch,
                isolation_scope=issuing_event.isolation_scope,
                timestamp=issuing_event.timestamp,
                content=types.Content(
                    role="user",
                    parts=[
                        types.Part(
                            function_response=_unfinished_function_response(
                                function_call,
                                turn.recorded_tool_call(function_call.id or ""),
                            )
                        )
                        for function_call in function_calls
                    ],
                ),
            )
        )
    return response_events


def _omit_succeeded_function_responses(turn: AgentTurnContext, event: Event) -> Event:
    """Return the event with each succeeded call's response set to the omitted-output result."""
    if event.content is None or not event.content.parts:
        return event
    parts: list[types.Part] = []
    for part in event.content.parts:
        response = part.function_response
        record = None if response is None else turn.recorded_tool_call(response.id or "")
        if response is None or record is None or record.status is not ToolCallStatus.SUCCEEDED:
            parts.append(part)
            continue
        # A plugin or model callback may have changed this response only in the model's copy.
        parts.append(
            types.Part(
                function_response=types.FunctionResponse(
                    id=response.id,
                    name=response.name,
                    response={"result": UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT},
                )
            )
        )
    if all(kept is original for kept, original in zip(parts, event.content.parts, strict=True)):
        return event
    content = event.content.model_copy(update={"parts": parts})
    return event.model_copy(update={"content": content})


def _unfinished_function_response(
    function_call: types.FunctionCall, record: AgentToolCall | None
) -> types.FunctionResponse:
    if record is None or not record.status.is_final:
        response = {"error": OUTCOME_UNKNOWN_TOOL_RESULT}
    elif record.status is ToolCallStatus.SUCCEEDED:
        # The resumed invocation would pass the output through application code first.
        response = {"result": UNFINISHED_TURN_SUCCEEDED_TOOL_RESULT}
    else:
        response = recorded_tool_response(record)
    return types.FunctionResponse(id=function_call.id, name=function_call.name, response=response)


def _raise_for_control_tools_beside_deferred_calls(
    segment_events: Sequence[Event],
    control_tool_names: Mapping[str, str],
    deferred_tool_calls: Sequence[DeferredToolCall],
) -> None:
    deferred_ids = {deferred.tool_call_id for deferred in deferred_tool_calls}
    for event in segment_events:
        call_ids = {function_call.id for function_call in event.get_function_calls()}
        control_names = sorted(
            name for call_id, name in control_tool_names.items() if call_id in call_ids
        )
        if control_names and call_ids & deferred_ids:
            raise RuntimeError(
                f"the model called {', '.join(control_names)} together with tools that need "
                "Dex Steps; ADK applies a control tool in the same response, before those "
                "results exist, so Dex fails the turn instead"
            )


def _raise_for_missing_recorded_responses(
    segment_events: Sequence[Event], suspended: SuspendedAdkTurn
) -> None:
    """Fail when ADK resumed without giving an agent the recorded result of its call."""
    answered_call_ids = {
        response.id
        for event in segment_events
        for response in event.get_function_responses()
        if response.id and response.id not in event.actions.requested_tool_confirmations
    }
    missing = [
        tool_call_id
        for tool_call_id in suspended.confirmation_request_ids
        if tool_call_id not in answered_call_ids
    ]
    if missing:
        raise RuntimeError(
            "ADK resumed the turn without giving the recorded results of tool calls "
            + ", ".join(missing)
            + " to their agents"
        )


def _raise_for_tool_calls_across_resumable_branches(
    segment_events: Sequence[Event],
    deferred_tool_calls: Sequence[DeferredToolCall],
    root_agent: BaseAgent,
) -> None:
    """Fail before any Step runs when ADK could not resume each branch with its answers.

    Each branch gets its own resume message, and ADK runs on after the first
    one finishes its branch. That is safe only for ``LlmAgent`` branches
    directly under a root ``ParallelAgent``.
    """
    deferred_ids = {deferred.tool_call_id for deferred in deferred_tool_calls}
    branches = {
        event.branch
        for event in segment_events
        for function_call in event.get_function_calls()
        if function_call.id in deferred_ids
    }
    if len(branches) <= 1:
        return
    # A branch that is itself a workflow agent runs on past its first answered agent.
    direct_branches = (
        {
            f"{root_agent.name}.{sub_agent.name}"
            for sub_agent in root_agent.sub_agents
            if isinstance(sub_agent, LlmAgent)
        }
        if isinstance(root_agent, ParallelAgent)
        else set()
    )
    if not branches <= direct_branches:
        raise RuntimeError(
            "one model step asked for tool calls in several ADK branches ("
            + ", ".join(sorted(str(branch) for branch in branches))
            + "); Dex resumes separate branches only when each is an LlmAgent directly "
            "under a root ParallelAgent, so it fails the turn before any tool runs"
        )


def _confirmation_request_ids(
    segment_events: Sequence[Event], deferred_tool_calls: Sequence[DeferredToolCall]
) -> dict[str, str]:
    request_ids: dict[str, str] = {}
    for event in segment_events:
        for function_call in event.get_function_calls():
            if function_call.name != REQUEST_CONFIRMATION_FUNCTION_CALL_NAME:
                continue
            original_call = (function_call.args or {}).get("originalFunctionCall")
            if isinstance(original_call, dict) and function_call.id:
                request_ids[str(original_call.get("id"))] = function_call.id
    ordered: dict[str, str] = {}
    for deferred in deferred_tool_calls:
        request_id = request_ids.get(deferred.tool_call_id)
        if request_id is None:
            raise RuntimeError(
                f"ADK did not pause for tool call {deferred.tool_call_id} ({deferred.tool_name})"
            )
        ordered[deferred.tool_call_id] = request_id
    return ordered


def _raise_for_unanswered_pauses(
    segment_events: Sequence[Event],
    turn_events: Sequence[Event],
    confirmation_request_ids: set[str],
) -> None:
    answered_call_ids = {
        response.id
        for event in turn_events
        for response in event.get_function_responses()
        if response.id
    }
    unanswered_tool_names = sorted(
        function_call.name or "<unnamed>"
        for event in segment_events
        for function_call in event.get_function_calls()
        if function_call.id in (event.long_running_tool_ids or set())
        and function_call.id not in answered_call_ids
        and function_call.id not in confirmation_request_ids
    )
    if unanswered_tool_names:
        raise RuntimeError(
            "ADK paused the turn for "
            + ", ".join(unanswered_tool_names)
            + ", which a Dex agent session cannot answer"
        )


def _model_call_metadata(
    requested_models: Sequence[str | None], model_responses: Sequence[LlmResponse]
) -> ModelCallMetadata | None:
    if not requested_models:
        return None
    request_model = _shared_value(requested_models)
    # Parallel branches interleave responses, so only one call's responses are attributable.
    if len(requested_models) > 1:
        return ModelCallMetadata(request_model=request_model)
    finish_reasons = [
        response.finish_reason.lower()
        for response in model_responses
        if response.finish_reason is not None
        and response.finish_reason is not types.FinishReason.FINISH_REASON_UNSPECIFIED
    ]
    return ModelCallMetadata(
        request_model=request_model,
        response_model=_shared_value([response.model_version for response in model_responses]),
        finish_reasons=finish_reasons[-1:],
    )


def _shared_value(values: Sequence[str | None]) -> str | None:
    distinct_values = set(values)
    if len(distinct_values) != 1:
        return None
    (value,) = distinct_values
    return value or None


def _segment_usage(segment_events: Sequence[Event], model_call_count: int) -> AgentUsage:
    usage = AgentUsage(model_calls=model_call_count)
    for event in segment_events:
        metadata = event.usage_metadata
        if metadata is None:
            continue
        reasoning_tokens = metadata.thoughts_token_count or 0
        usage = usage.combined_with(
            AgentUsage(
                input_tokens=(metadata.prompt_token_count or 0)
                + (metadata.tool_use_prompt_token_count or 0),
                output_tokens=(metadata.candidates_token_count or 0) + reasoning_tokens,
                cached_input_tokens=metadata.cached_content_token_count or 0,
                reasoning_tokens=reasoning_tokens,
            )
        )
    return usage
