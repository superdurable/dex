// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import {
  Agent,
  ModelBehaviorError,
  RunContext,
  RunState,
  Runner,
  ToolInputGuardrailTripwireTriggered,
  invokeFunctionTool,
  runToolInputGuardrails,
  type AgentInputItem,
  type CallModelInputFilter,
  type Model,
  type RunConfig,
  type RunStreamEvent,
  type RunToolApprovalItem,
  type StreamedRunResult,
  type protocol,
} from "@openai/agents";
import { getToolCallDisplayName } from "@openai/agents/utils";
import {
  ToolExecutionError,
  ToolSourceRouter,
  buildContextSummaryNote,
  buildContextSummaryPrompt,
  contextSummaryInstructions,
  defaultRejectionToolResult,
  describeStoredMessage,
  describeStoredMessageWithoutToolOutput,
  describeToolCallOutcome,
  estimateStoredInputTokens,
  estimateTextTokens,
  isFinalToolCallStatus,
  selectTurnBoundaryCutoff,
  collectTurnImages,
  type AgentEventWriter,
  type AgentFrameworkRunner,
  type AgentImageReference,
  type AgentToolCall,
  type AgentTurnContext,
  type AgentMessage,
  type AgentTurnOutcome,
  type ContextSummaryRequest,
  type ContextSummaryResult,
  type DeferredToolCall,
  type DeferredToolExecution,
  type FrameworkMessage,
  type ListedSourceTool,
  type MediaStore,
  type ModelCallMetadata,
  type ResolvedToolPolicy,
  type SourceToolDefinition,
  type ToolCallStepOptions,
  type ToolExecutionResult,
  type ToolSource,
} from "@superdurable/dex-agents";

import {
  describeReplayOnlyToolRefusal,
  listAgentGraphToolNames,
  readFunctionToolName,
  wrapAgentGraph,
  type AgentGraphConfiguration,
  type GraphFunctionTool,
  type WrappedAgentGraph,
} from "./openai-agents-agent-graph.js";
import { buildUserImageMessageItem, createImageBytesInputFilter } from "./openai-agents-images.js";
import {
  buildUserMessageItem,
  readAgentInputItems,
  toAgentUsage,
  toFrameworkMessage,
} from "./openai-agents-items.js";
import {
  runningDeferredToolExecutionScope,
  runningModelStepScope,
} from "./openai-agents-tool-scopes.js";
import { readUnfinishedTurnItems } from "./openai-agents-unfinished-turns.js";

type AnyAgent = Agent<any, any>;
type AnyRunState = RunState<any, AnyAgent>;
type AnyStreamedRunResult = StreamedRunResult<any, AnyAgent>;

interface OpenAIAgentsModelStepRun {
  readonly result: AnyStreamedRunResult;
  /** The agent current when `RunModel` started, then each handoff target, in order. */
  readonly modelCallAgents: readonly AnyAgent[];
  /** The `response_done` response ID of each model call, in order. */
  readonly responseIds: readonly string[];
}

const handoffEventType = "openai_agents.handoff";

// The Python adapter records the same text, so either Worker reads the other's evidence.
const unchangedToolOutputEvidence = '{"v":1,"output_reaches_model_unchanged":true}';
// The SDK's Chat Completions model reports this response ID when the provider sent none.
const placeholderResponseId = "FAKE_ID";
const reasoningSummaryDeltaEventType = "response.reasoning_summary_text.delta";
// The text tool() returns from its default errorFunction, which hides whether the tool ran.
const defaultToolErrorOutput = "An error occurred while running the tool. Please try again.";
// The runner's envelope around a source's toolSourceReference: the building source's name.
const openAIAgentsToolSourceNameKey = "openai_agents_tool_source";

/** The agent graph of one `RunModel`, with the source tools it offers by the name the model sees. */
interface ModelStepAgentGraph {
  readonly agentGraph: WrappedAgentGraph;
  readonly sourceToolsByFunctionToolName: ReadonlyMap<string, ListedSourceTool>;
  /** The source's name of each replay-only tool, by the name the model sees. */
  readonly replayOnlySourceToolNames: ReadonlyMap<string, string>;
  /** The record's tool name of every source tool, listed or replay-only, by the name the model sees. */
  readonly recordToolNames: ReadonlyMap<string, string>;
}

/** Settings of {@link OpenAIAgentsRunner}, resolved by `createOpenAIAgentsSessionFlow`. */
export interface OpenAIAgentsRunnerSettings<TContext> extends AgentGraphConfiguration {
  readonly runConfig: Partial<RunConfig>;
  readonly maxTurns: number | null | undefined;
  readonly createContext: ((flowId: string) => TContext | Promise<TContext>) | undefined;
  readonly summaryModel?: string | Model | undefined;
  readonly toolSources: readonly ToolSource[];
  readonly toolSourceListingTimeoutMs: number | undefined;
  /**
   * The store of the session's images; with it the runner shows images to the model. Defaults to none.
   * @since 0.5.0
   */
  readonly mediaStore?: MediaStore | undefined;
}

/**
 * Runs an OpenAI Agents SDK agent graph in Step mode: one model call per `RunModel` Step. It implements the
 * compaction methods: with `AgentSessionOptions.compaction` the session compacts at turn boundaries, and the
 * summary enters as the first input item of a turn's first model call. A resumed call continues from the
 * `RunState`, which holds its input, so it never compacts. With tool sources, every `RunModel` lists them and
 * wraps the agent graph again, so every agent offers the listed tools as gated function tools.
 *
 * With a media store, a user message's images become `input_image` parts after its `input_text` part, and a tool
 * call record's images become `input_image` parts after the text of its `function_call_result` output, except for a
 * function tool with an output schema. Stored items and the `RunState` hold each image's `uri`, never its bytes.
 * Every model call reads the bytes with `loadImages` and sends each image as a `data:` URL, after the run
 * configuration's own `callModelInputFilter`.
 */
export class OpenAIAgentsRunner<TContext> implements AgentFrameworkRunner {
  private readonly agentGraph: WrappedAgentGraph;
  private readonly sdkRunner: Runner;
  private readonly toolSources: ToolSourceRouter;
  private readonly graphToolNames: ReadonlySet<string>;
  private fixedInputTokens: number | undefined;
  /**
   * Converts user text and its images into the stored SDK user message. Set only on a runner with a media store,
   * so a runner without one refuses images.
   * @since 0.5.0
   */
  public readonly buildUserMessageWithImages?: (
    text: string,
    images: readonly AgentImageReference[],
  ) => FrameworkMessage;

  public constructor(
    private readonly startingAgent: Agent<TContext, any>,
    private readonly settings: OpenAIAgentsRunnerSettings<TContext>,
  ) {
    this.agentGraph = wrapAgentGraph(startingAgent, settings);
    this.sdkRunner = new Runner(settings.runConfig);
    this.graphToolNames = listAgentGraphToolNames(this.agentGraph.startingAgent);
    this.toolSources = new ToolSourceRouter(settings.toolSources, {
      sourceNameKey: openAIAgentsToolSourceNameKey,
      localToolNames: this.graphToolNames,
      localToolDescription: "a tool or handoff of the agent graph",
      ...(settings.toolSourceListingTimeoutMs === undefined
        ? {}
        : { listingTimeoutMs: settings.toolSourceListingTimeoutMs }),
    });
    this.mapSourceToolNamesToFunctionToolNames([...this.toolSources.declaredToolNames()]);
    if (settings.mediaStore !== undefined) {
      this.buildUserMessageWithImages = (text, images) => toFrameworkMessage(buildUserImageMessageItem(text, images));
    }
  }

  public buildUserMessage(text: string): FrameworkMessage {
    return toFrameworkMessage(buildUserMessageItem(text));
  }

  /**
   * Returns the result text the model sees for a succeeded call, so the session's tool call notes show only that.
   *
   * It returns the recorded output only when the runner can prove the model reads it unchanged, and
   * `runConfig.callModelInputFilter` is not set. The proof is that no handoff of the graph has an input filter, and
   * that the call is a tool source's call, or a function tool call whose tool Step recorded in `runnerToolState` that
   * its tool had no `outputGuardrails`, and whose tool still exists under the recorded name without them. Otherwise it
   * returns `null`, and a note shows the core's omitted-output text: output guardrails and input filters may change
   * what the model sees, and a renamed, removed, or replaced tool's guardrails on the Worker that ran it are unknown.
   * Records of other statuses get `null`, and the core builds their text. The method runs no application code.
   *
   * @param toolCall - A final record.
   * @returns The recorded output as `describeToolCallOutcome` gives it, or `null` when the runner cannot prove the
   * model saw it.
   * @since 0.6.20
   */
  public describeModelVisibleToolOutput(toolCall: AgentToolCall): string | null {
    // The filter may hide the result in a tool result item but not in a note's user message.
    const hasInputFilter = this.settings.runConfig.callModelInputFilter !== undefined;
    const isVerified = toolCall.status === "succeeded" && !hasInputFilter && this.isRecordedOutputToolResult(toolCall);
    return isVerified ? describeToolCallOutcome(toolCall) : null;
  }

  // Output guardrails and handoff input filters change a result once, so stored history never shows the change.
  private isRecordedOutputToolResult(toolCall: AgentToolCall): boolean {
    if (this.hasHandoffInputFilter()) {
      return false;
    }
    if (this.toolSources.isSourceToolCall(toolCall)) {
      return true;
    }
    const originalTool = this.agentGraph.functionTools.get(toolCall.toolName)?.originalTool;
    const hasNoGuardrails = originalTool !== undefined && (originalTool.outputGuardrails?.length ?? 0) === 0;
    return hasNoGuardrails && toolCall.runnerToolState === unchangedToolOutputEvidence;
  }

  // The tool Step's evidence that this Worker gives the model the output unchanged, or none.
  private describeToolOutputEvidence(graphTool: GraphFunctionTool): string | undefined {
    const hasGuardrails = (graphTool.originalTool.outputGuardrails?.length ?? 0) > 0;
    return this.hasHandoffInputFilter() || hasGuardrails ? undefined : unchangedToolOutputEvidence;
  }

  private hasHandoffInputFilter(): boolean {
    return this.agentGraph.hasHandoffInputFilter || this.settings.runConfig.handoffInputFilter !== undefined;
  }

  /**
   * Makes one model call of the turn: from the stored items for a new turn, else from the restored `RunState`.
   *
   * When the last model response calls a function tool the agent no longer has, such as after a deploy renamed or
   * removed it, the SDK cannot restore the `RunState`. The runner then rebuilds the turn from the session's
   * records: it returns the turn's items so far, with every call's recorded result, as `newMessages`, and runs the
   * model call from that history with the agent's current tools. The rebuilt run gets the turn's remaining
   * `maxTurns`, and the agent's input guardrails run again. As in `buildUnfinishedTurnMessages`, a succeeded call whose
   * unchanged output the runner cannot prove, such as one of the renamed or removed tool, gets `omittedOutputToolResult`.
   *
   * Changed in 0.6.15: a call of a renamed or removed tool rebuilds the turn instead of failing it.
   *
   * Changed in 0.6.20: such a rebuilt succeeded call gets `omittedOutputToolResult`, not its recorded output.
   * @param turn - Committed session state for this model call.
   * @returns `tool_calls_requested` when the model asked for tools, else `completed` with the turn's new items.
   * @throws {Error} When a call's tool is gone and the turn's items cannot be rebuilt, or any SDK or model error.
   */
  public async runModelStep(turn: AgentTurnContext): Promise<AgentTurnOutcome> {
    const runContext = new RunContext<TContext | undefined>(await this.createContextValue(turn.flowId));
    const modelStepGraph = await this.wrapModelStepAgentGraph(turn);
    const agentGraph = modelStepGraph.agentGraph;
    const unreturnedResumedToolCallIds = new Set<string>();
    let rebuiltMessages: FrameworkMessage[] = [];
    let maxTurns = this.settings.maxTurns;
    let runInput: AgentInputItem[] | AnyRunState;
    if (turn.frameworkRunState === null) {
      runInput = readTurnInputItems(turn);
    } else if (hasResumedCallOfMissingTool(turn.frameworkRunState, modelStepGraph)) {
      // The SDK cannot restore a call of a renamed or removed tool, so the turn's records rebuild its items.
      const rebuiltItems = this.rebuildTurnItems(turn);
      rebuiltMessages = rebuiltItems.map((item) => toFrameworkMessage(item, (id) => turn.recordedToolCall(id)));
      maxTurns = readRemainingMaxTurns(maxTurns, turn.frameworkRunState);
      runInput = [...readTurnInputItems(turn), ...rebuiltItems];
    } else {
      runInput = await this.restoreRunState(
        turn,
        modelStepGraph,
        turn.frameworkRunState,
        runContext,
        unreturnedResumedToolCallIds,
      );
    }
    const modelStep = { turn, unreturnedResumedToolCallIds, showsToolImages: this.settings.mediaStore !== undefined };
    const callModelInputFilter = this.createCallModelInputFilter(turn);
    let modelStepRun = await runningModelStepScope.run(modelStep, () =>
      this.streamModelCall(turn, agentGraph, runInput, runContext, callModelInputFilter, maxTurns),
    );
    // A new call of a replay-only tool stops the run like any gated call; refuse it and continue the run.
    while (this.refuseReplayOnlyToolCalls(turn, modelStepGraph, modelStepRun.result)) {
      const refusedRunState = modelStepRun.result.state;
      const resumedRun = await runningModelStepScope.run(modelStep, () =>
        this.streamModelCall(turn, agentGraph, refusedRunState, runContext, callModelInputFilter, maxTurns),
      );
      modelStepRun = {
        result: resumedRun.result,
        modelCallAgents: [...modelStepRun.modelCallAgents, ...resumedRun.modelCallAgents.slice(1)],
        responseIds: [...modelStepRun.responseIds, ...resumedRun.responseIds],
      };
    }
    const result = modelStepRun.result;
    const usage = toAgentUsage(result.state.usage);
    const modelCallMetadata = createModelCallMetadata(modelStepRun, this.settings.runConfig.model);
    const interruptions = result.interruptions;
    if (interruptions.length === 0) {
      const newMessages = [
        ...rebuiltMessages,
        ...result.output.map((item) => toFrameworkMessage(item, (id) => turn.recordedToolCall(id))),
      ];
      return { kind: "completed", newMessages, usage, ...modelCallMetadata };
    }
    const toolCalls: DeferredToolCall[] = [];
    for (const interruption of interruptions) {
      toolCalls.push(await this.toDeferredToolCall(turn, modelStepGraph, interruption, runContext));
    }
    return {
      kind: "tool_calls_requested",
      frameworkRunState: serializeRunStateWithoutContext(result.state),
      toolCalls,
      usage,
      ...modelCallMetadata,
      ...(rebuiltMessages.length === 0 ? {} : { newMessages: rebuiltMessages }),
    };
  }

  /**
   * Returns the items of a steered, cancelled, or failed turn, which the runner keeps in the `RunState` until the
   * turn completes. They are the SDK's items of the turn so far, as a completed turn stores them, and a
   * `function_call_result` for every call of the last model response without one. That result is what the resumed
   * run would give the model from the call's final record: its output, failure, or rejection text, such as the
   * core's steering result. A call without a final record gets `outcomeUnknownToolResult`. The next turn's model
   * input then holds every call with its result, and no note.
   *
   * A succeeded call gets `omittedOutputToolResult`, without images, unless the runner can prove the model reads its
   * output unchanged, as in {@link describeModelVisibleToolOutput}, apart from the call-model input filter: its tool has
   * `outputGuardrails`, or is renamed, removed, or replaced since its tool Step, or a handoff has an input filter. The
   * resumed run would pass the output through the guardrails or filters once, and this method runs no application
   * code. `runConfig.callModelInputFilter` still sees every stored result at each model call, so it does not change
   * the stored result.
   *
   * Changed in 0.6.20: such a call gets `omittedOutputToolResult`, not its recorded output.
   * @param turn - The ended turn, with every record final.
   * @returns The turn's items not stored yet, in order; none when the turn has no run state.
   * @throws {Error} When the `RunState` cannot be read or holds a call that cannot be answered, such as one before
   * the last model response; the session then stores its note instead.
   * @since 0.6.12
   */
  public buildUnfinishedTurnMessages(turn: AgentTurnContext): readonly FrameworkMessage[] {
    return this.readUnfinishedTurnItems(turn).map((item) => toFrameworkMessage(item, (id) => turn.recordedToolCall(id)));
  }

  private rebuildTurnItems(turn: AgentTurnContext): AgentInputItem[] {
    try {
      return this.readUnfinishedTurnItems(turn);
    } catch (error) {
      throw new Error(
        "the RunState names a tool the agent no longer has, and the turn's items cannot be rebuilt from its " +
          `records: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  private readUnfinishedTurnItems(turn: AgentTurnContext): AgentInputItem[] {
    return readUnfinishedTurnItems(turn, {
      showsToolImages: this.settings.mediaStore !== undefined,
      isRecordedOutputToolResult: (record) => this.isRecordedOutputToolResult(record),
      inspectFunctionCall: (functionCall) => {
        const functionToolName = getToolCallDisplayName(functionCall) ?? functionCall.name;
        return {
          // As on resume: a source tool's record names the source's tool, which the model sees renamed.
          isRecordOfCall: (record) =>
            this.toolSources.isSourceToolCall(record)
              ? readFunctionToolName(record.toolName) === functionToolName
              : record.toolName === functionToolName,
          hasOutputSchema: this.agentGraph.functionTools.get(functionToolName)?.originalTool.outputSchema !== undefined,
        };
      },
    });
  }

  /**
   * Estimates the next model input: every stored item as stored, the summary, the `RunState` of a resumed call,
   * and the largest prompt in the agent graph, from static instructions and function tool definitions. Dynamic
   * instructions and MCP tools are not visible here; cover them with `CompactionPolicy.reservedInputTokens`.
   * @param turn - The context of the next model call.
   * @returns The estimated input tokens.
   * @since 0.3.0
   */
  public estimateInputTokens(turn: AgentTurnContext): number {
    this.fixedInputTokens ??= estimateGraphPromptTokens(this.agentGraph.startingAgent);
    const sourceToolTokens = estimateSourceToolTokens(this.toolSources.readCachedSourceTools());
    return estimateStoredInputTokens(turn, this.fixedInputTokens + sourceToolTokens);
  }

  /**
   * Chooses the last message to summarize, at a boundary between turns.
   * @param turn - The context of the model call that crossed the threshold.
   * @param retainedTokenBudget - Tokens that the kept messages may use.
   * @returns What `selectTurnBoundaryCutoff` returns.
   * @since 0.3.0
   */
  public selectCompactionCutoff(turn: AgentTurnContext, retainedTokenBudget: number): number | null {
    return selectTurnBoundaryCutoff(turn, retainedTokenBudget);
  }

  /**
   * Writes a new summary with one model call of a tool-less agent, on the summary model or the agent's model,
   * without guardrails. Encrypted reasoning and compaction items are left out of the prompt.
   *
   * When `runConfig` has a `callModelInputFilter` or a `handoffInputFilter`, or a reachable handoff has an
   * `inputFilter`, the prompt shows no tool output: the filters see tool result items in each model call, not the
   * summary's user message. The prompt then shows the core's `contextSummaryOmittedToolOutput` in its place.
   * @param request - The previous summary and the messages to summarize.
   * @returns The summary text and the usage of the call.
   * @throws {Error} When the model returns no text, or any SDK or model error.
   * @since 0.3.0
   * Changed in 0.6.20: with a model input filter or a handoff input filter, the prompt omits every tool output.
   */
  public async summarizeContext(request: ContextSummaryRequest): Promise<ContextSummaryResult> {
    const startingAgent = this.agentGraph.startingAgent;
    const summaryModel = this.settings.summaryModel ?? this.settings.runConfig.model;
    // A tool choice without tools is an error, so the summary call keeps the other settings only.
    const { toolChoice, parallelToolCalls, ...modelSettings } = startingAgent.modelSettings;
    const summaryAgent = new Agent({
      name: `${startingAgent.name} summary`,
      instructions: contextSummaryInstructions,
      model: summaryModel ?? startingAgent.model,
      modelSettings,
    });
    const summaryRunner = new Runner({
      ...this.settings.runConfig,
      ...(summaryModel === undefined ? {} : { model: summaryModel }),
      inputGuardrails: [],
      outputGuardrails: [],
    });
    // Input filters see tool result items in each model call, not the summary's one user message.
    const hidesToolOutputs = this.settings.runConfig.callModelInputFilter !== undefined || this.hasHandoffInputFilter();
    const describeMessage = (message: AgentMessage): string | null => describeForSummary(message, hidesToolOutputs);
    const result = await summaryRunner.run(summaryAgent, buildContextSummaryPrompt(request, describeMessage), {
      maxTurns: 1,
      signal: request.cancellationSignal,
    });
    const text = typeof result.finalOutput === "string" ? result.finalOutput.trim() : "";
    if (text === "") {
      throw new Error("the summary model call returned no text");
    }
    return {
      text,
      usage: toAgentUsage(result.state.usage),
      ...(typeof summaryModel === "string" || typeof startingAgent.model === "string"
        ? { modelCallMetadata: { requestModel: String(summaryModel ?? startingAgent.model) } }
        : {}),
    };
  }

  /**
   * Runs one deferred call in its tool Step. A call that a tool source built goes to that source with the whole
   * execution, including the Step context and the heartbeat checkpoint. Any other call runs the function tool's
   * input guardrails and the original tool once.
   * @param call - The approved call.
   * @returns The source's result, or the tool output as text. Since 0.6.20, a result whose output this Worker gives the
   * model unchanged carries that evidence in `runnerToolState`.
   * @throws {ToolExecutionError} When the graph has no such function tool, the arguments are invalid, a guardrail
   * rejects the call, the tool or its source throws it, or the source asks the user a question.
   * @throws {RangeError} When a source built the call but is not configured on this Worker, so the effect decides
   * the outcome.
   * @throws Any other error of the tool or the source, which fails the Step attempt.
   */
  public async executeDeferredToolCall(call: DeferredToolExecution): Promise<ToolExecutionResult> {
    const toolCall = call.toolCall;
    if (this.toolSources.isSourceToolCall(toolCall)) {
      return this.toolSources.executeDeferredToolCallForResult(call);
    }
    const graphTool = this.agentGraph.functionTools.get(toolCall.toolName);
    if (graphTool === undefined) {
      throw new ToolExecutionError(`the agent has no function tool named ${toolCall.toolName}`);
    }
    const originalTool = graphTool.originalTool;
    const runContext = new RunContext<TContext | undefined>(await this.createContextValue(call.flowId));
    const functionCall: protocol.FunctionCallItem = {
      type: "function_call",
      callId: toolCall.toolCallId,
      name: originalTool.name,
      arguments: toolCall.arguments,
      status: "completed",
      ...(toolCall.toolName === originalTool.name
        ? {}
        : { namespace: toolCall.toolName.slice(0, -(originalTool.name.length + 1)) }),
    };
    return runningDeferredToolExecutionScope.run(call, async () => {
      await requireInputGuardrailsAllow(graphTool, runContext, functionCall);
      let output: unknown;
      try {
        output = await invokeFunctionTool({
          tool: originalTool,
          runContext,
          input: toolCall.arguments,
          details: { toolCall: functionCall, signal: call.cancellationSignal },
        });
      } catch (error: unknown) {
        // The SDK rejects invalid arguments before the tool runs, so the model may correct them.
        if (error instanceof ModelBehaviorError) {
          throw new ToolExecutionError(error.message, { cause: error });
        }
        throw error;
      }
      const outputText = typeof output === "string" ? output : JSON.stringify(output);
      // A write's model reads this message, so it neither quotes the SDK's "Please try again." nor advises developers.
      if (outputText === defaultToolErrorOutput) {
        throw new Error(`tool ${toolCall.toolName} failed, and the SDK default text replaced its error message`);
      }
      if (outputText === describeDefaultTimeout(graphTool)) {
        throw new Error(`tool ${toolCall.toolName} returned the SDK default timeout text: ${outputText}`);
      }
      const evidence = this.describeToolOutputEvidence(graphTool);
      return evidence === undefined ? { output: outputText } : { output: outputText, runnerToolState: evidence };
    });
  }

  /**
   * Returns a tool source's timeout and retry policy for one call's tool Step, such as a connector operation's.
   * Function tools keep the tool Steps' defaults.
   * @param toolCall - The record whose tool Step starts.
   * @returns The source's options, or `undefined` for the defaults.
   * @throws {RangeError} When a source built the call but is not configured on this Worker.
   * @since 0.4.0
   */
  public toolCallStepOptions(toolCall: AgentToolCall): ToolCallStepOptions | undefined {
    return this.toolSources.toolCallStepOptions(toolCall);
  }

  private async wrapModelStepAgentGraph(turn: AgentTurnContext): Promise<ModelStepAgentGraph> {
    if (!this.toolSources.hasToolSources) {
      return {
        agentGraph: this.agentGraph,
        sourceToolsByFunctionToolName: new Map(),
        replayOnlySourceToolNames: new Map(),
        recordToolNames: new Map(),
      };
    }
    const sourceTools = await this.toolSources.listSourceTools();
    // The SDK resumes an interrupted call by tool name, so a call the listing lacks still needs its tool.
    const replayOnlyToolNames = new Set(
      turn.toolCalls
        .filter((record) => this.toolSources.isSourceToolCall(record) && !sourceTools.has(record.toolName))
        .map((record) => record.toolName),
    );
    const graphSourceTools: SourceToolDefinition[] = [
      ...[...sourceTools.values()].map((listed) => listed.tool),
      ...[...replayOnlyToolNames].map((toolName) => ({
        name: toolName,
        description: "",
        inputSchema: { type: "object", properties: {} },
      })),
    ];
    const functionToolNames = this.mapSourceToolNamesToFunctionToolNames(graphSourceTools.map(({ name }) => name));
    const sourceToolsByFunctionToolName = new Map<string, ListedSourceTool>();
    for (const listed of sourceTools.values()) {
      sourceToolsByFunctionToolName.set(functionToolNames.get(listed.tool.name) ?? listed.tool.name, listed);
    }
    const replayOnlySourceToolNames = new Map(
      [...replayOnlyToolNames].map((toolName) => [functionToolNames.get(toolName) ?? toolName, toolName] as const),
    );
    return {
      agentGraph: wrapAgentGraph(this.startingAgent, this.settings, graphSourceTools),
      sourceToolsByFunctionToolName,
      replayOnlySourceToolNames,
      recordToolNames: new Map(
        [...functionToolNames].map(([sourceToolName, functionToolName]) => [functionToolName, sourceToolName] as const),
      ),
    };
  }

  /** The model sees `_` for a source name's other characters, so two source names may meet one graph name. */
  private mapSourceToolNamesToFunctionToolNames(sourceToolNames: readonly string[]): ReadonlyMap<string, string> {
    const functionToolNames = new Map<string, string>();
    const sourceToolNamesByFunctionToolName = new Map<string, string>();
    for (const sourceToolName of sourceToolNames) {
      const functionToolName = readFunctionToolName(sourceToolName);
      if (this.graphToolNames.has(functionToolName)) {
        throw new TypeError(
          `tool ${sourceToolName} of a tool source becomes function tool ${functionToolName}, the name of a tool ` +
            "or handoff of the agent graph",
        );
      }
      const otherSourceToolName = sourceToolNamesByFunctionToolName.get(functionToolName);
      if (otherSourceToolName !== undefined && otherSourceToolName !== sourceToolName) {
        throw new TypeError(
          `tools ${otherSourceToolName} and ${sourceToolName} of tool sources both become function tool ` +
            functionToolName,
        );
      }
      sourceToolNamesByFunctionToolName.set(functionToolName, sourceToolName);
      functionToolNames.set(sourceToolName, functionToolName);
    }
    return functionToolNames;
  }

  /**
   * Rejects, with the refusal text, every interruption that is a new call of a replay-only tool, so it ends inside
   * the turn without a Step.
   * @returns Whether it rejected any, so the run must continue.
   */
  private refuseReplayOnlyToolCalls(
    turn: AgentTurnContext,
    modelStepGraph: ModelStepAgentGraph,
    result: AnyStreamedRunResult,
  ): boolean {
    let isAnyRefused = false;
    for (const interruption of result.interruptions) {
      const functionCall = readInterruptedFunctionCall(interruption);
      const sourceToolName = modelStepGraph.replayOnlySourceToolNames.get(
        getToolCallDisplayName(functionCall) ?? functionCall.name,
      );
      if (sourceToolName !== undefined && turn.recordedToolCall(functionCall.callId) === undefined) {
        result.state.reject(interruption, { message: describeReplayOnlyToolRefusal(sourceToolName) });
        isAnyRefused = true;
      }
    }
    return isAnyRefused;
  }

  private async restoreRunState(
    turn: AgentTurnContext,
    modelStepGraph: ModelStepAgentGraph,
    frameworkRunState: string,
    runContext: RunContext<TContext | undefined>,
    unreturnedResumedToolCallIds: Set<string>,
  ): Promise<AnyRunState> {
    const runState = await RunState.fromStringWithContext(
      modelStepGraph.agentGraph.startingAgent,
      frameworkRunState,
      runContext,
    );
    const resumedToolCallIds = new Set<string>();
    for (const interruption of runState.getInterruptions()) {
      const functionCall = readInterruptedFunctionCall(interruption);
      const toolCallId = functionCall.callId;
      const record = turn.recordedToolCall(toolCallId);
      if (record === undefined || !isFinalToolCallStatus(record.status)) {
        throw new Error(`turn ${turn.turnId} resumed before tool call ${toolCallId} had a final record`);
      }
      // A rejected record never reaches the gate, so its name and uniqueness are checked here.
      const functionToolName = getToolCallDisplayName(functionCall) ?? functionCall.name;
      const recordToolName = modelStepGraph.recordToolNames.get(functionToolName) ?? functionToolName;
      if (record.toolName !== recordToolName) {
        throw new Error(
          `turn ${turn.turnId} resumed tool call ${toolCallId} of ${recordToolName} with the record of tool ` +
            record.toolName,
        );
      }
      if (resumedToolCallIds.has(toolCallId)) {
        throw new Error(`turn ${turn.turnId} resumed tool call ${toolCallId} more than once`);
      }
      resumedToolCallIds.add(toolCallId);
      if (record.status === "rejected") {
        runState.reject(interruption, { message: record.rejectionMessage ?? defaultRejectionToolResult });
      } else {
        // The gated tool returns the recorded result instead of running again.
        runState.approve(interruption);
        unreturnedResumedToolCallIds.add(toolCallId);
      }
    }
    return runState;
  }

  private async streamModelCall(
    turn: AgentTurnContext,
    agentGraph: WrappedAgentGraph,
    runInput: AgentInputItem[] | AnyRunState,
    runContext: RunContext<TContext | undefined>,
    callModelInputFilter: CallModelInputFilter | undefined,
    maxTurns: number | null | undefined,
  ): Promise<OpenAIAgentsModelStepRun> {
    const modelCallAgents = [Array.isArray(runInput) ? agentGraph.startingAgent : runInput.currentAgent];
    const responseIds: string[] = [];
    // The run also stops when a response reuses a recorded call ID, which the SDK would skip.
    const runAbort = new AbortController();
    const signal = AbortSignal.any([turn.cancellationSignal, runAbort.signal]);
    const result: AnyStreamedRunResult = await this.sdkRunner.run(
      agentGraph.startingAgent,
      runInput,
      {
        stream: true,
        signal,
        ...(Array.isArray(runInput) ? { context: runContext } : {}),
        ...(maxTurns === undefined ? {} : { maxTurns }),
        ...(callModelInputFilter === undefined ? {} : { callModelInputFilter }),
      },
    );
    for await (const event of result) {
      writeRunStreamEvent(turn.events, event);
      if (event.type === "agent_updated_stream_event") {
        modelCallAgents.push(event.agent);
      } else if (event.type === "raw_model_stream_event" && event.data.type === "response_done") {
        responseIds.push(event.data.response.id);
      }
      const reusedToolCallId = findReusedToolCallId(turn, event);
      if (reusedToolCallId !== undefined) {
        runAbort.abort(
          new Error(
            `a model call of turn ${turn.turnId} reuses an earlier tool call ID ${reusedToolCallId}; the SDK ` +
              "would treat it as already run, so it cannot run in a Dex Step",
          ),
        );
        break;
      }
    }
    if (runAbort.signal.aborted) {
      throw runAbort.signal.reason;
    }
    await result.completed;
    // A cancelled stream ends without an error, so it must never be saved as a completed turn.
    if (result.cancelled || signal.aborted) {
      throw signal.reason ?? new Error(`the model call of turn ${turn.turnId} was cancelled`);
    }
    return { result, modelCallAgents, responseIds };
  }

  /** A per-run filter replaces the configured one, so the image filter runs the configured filter first. */
  private createCallModelInputFilter(turn: AgentTurnContext): CallModelInputFilter | undefined {
    const mediaStore = this.settings.mediaStore;
    if (mediaStore === undefined) {
      return undefined;
    }
    return createImageBytesInputFilter(mediaStore, collectTurnImages(turn), this.settings.runConfig.callModelInputFilter);
  }

  private async toDeferredToolCall(
    turn: AgentTurnContext,
    modelStepGraph: ModelStepAgentGraph,
    interruption: RunToolApprovalItem,
    runContext: RunContext<TContext | undefined>,
  ): Promise<DeferredToolCall> {
    const functionCall = readInterruptedFunctionCall(interruption);
    const toolName = getToolCallDisplayName(functionCall) ?? functionCall.name;
    const listedSourceTool = modelStepGraph.sourceToolsByFunctionToolName.get(toolName);
    if (listedSourceTool !== undefined) {
      // The source decides the effect, the approval, and the write order; the SDK's needsApproval never applies.
      return this.toolSources.buildDeferredToolCall(turn, listedSourceTool, {
        toolCallId: functionCall.callId,
        arguments: functionCall.arguments,
      });
    }
    const graphTool = modelStepGraph.agentGraph.functionTools.get(toolName);
    if (graphTool === undefined || !graphTool.clonedOwnerAgents.has(interruption.agent)) {
      throw new Error(
        `agent ${interruption.agent.name} asked to approve tool ${toolName}, which it does not own in ` +
          "the Dex agent graph",
      );
    }
    return {
      toolCallId: functionCall.callId,
      toolName,
      arguments: functionCall.arguments,
      policy: await this.resolveCallPolicy(turn, graphTool, functionCall, toolName, runContext),
    };
  }

  // An explicit requiresApproval wins; otherwise the tool's own needsApproval can require approval.
  private async resolveCallPolicy(
    turn: AgentTurnContext,
    graphTool: GraphFunctionTool,
    functionCall: protocol.FunctionCallItem,
    toolName: string,
    runContext: RunContext<TContext | undefined>,
  ): Promise<ResolvedToolPolicy> {
    const policy = turn.resolveToolPolicy(toolName);
    const explicitPolicy = Object.hasOwn(this.settings.toolPolicies, toolName)
      ? this.settings.toolPolicies[toolName]
      : undefined;
    if (policy.requiresApproval || explicitPolicy?.requiresApproval !== undefined) {
      return policy;
    }
    const hasNativeApproval = await graphTool.originalTool.needsApproval(
      runContext,
      parseToolArguments(functionCall.arguments),
      functionCall.callId,
    );
    return hasNativeApproval ? { effect: policy.effect, requiresApproval: true } : policy;
  }

  private async createContextValue(flowId: string): Promise<TContext | undefined> {
    const createContext = this.settings.createContext;
    return createContext === undefined ? undefined : createContext(flowId);
  }
}

async function requireInputGuardrailsAllow(
  graphTool: GraphFunctionTool,
  runContext: RunContext<unknown>,
  functionCall: protocol.FunctionCallItem,
): Promise<void> {
  let decision: Awaited<ReturnType<typeof runToolInputGuardrails>>;
  try {
    decision = await runToolInputGuardrails({
      guardrails: graphTool.originalTool.inputGuardrails ?? [],
      context: runContext,
      agent: graphTool.originalOwnerAgent,
      toolCall: functionCall,
    });
  } catch (error: unknown) {
    // A tripwire stops the call before the tool runs.
    if (error instanceof ToolInputGuardrailTripwireTriggered) {
      throw new ToolExecutionError(error.message, { cause: error });
    }
    throw error;
  }
  if (decision.type === "reject") {
    throw new ToolExecutionError(decision.message);
  }
}

/**
 * Reads `modelCallMetadata` for one `RunModel`. The SDK's `ModelResponse` names no model, provider, or finish
 * reason, so only the requested model name and the response ID are known.
 */
function createModelCallMetadata(
  modelStepRun: OpenAIAgentsModelStepRun,
  runConfigModel: RunConfig["model"],
): { readonly modelCallMetadata?: ModelCallMetadata } {
  const requestModelNames = new Set(
    modelStepRun.modelCallAgents.map((agent) => readRequestedModelName(agent, runConfigModel)),
  );
  const requestModel = requestModelNames.size === 1 ? [...requestModelNames][0] : undefined;
  // A response ID describes one response, so several model calls report none.
  const [onlyResponseId] = modelStepRun.responseIds.length === 1 ? modelStepRun.responseIds : [];
  const responseId = onlyResponseId === placeholderResponseId ? undefined : onlyResponseId;
  if (requestModel === undefined && responseId === undefined) {
    return {};
  }
  return {
    modelCallMetadata: {
      ...(requestModel === undefined ? {} : { requestModel }),
      ...(responseId === undefined ? {} : { responseId }),
    },
  };
}

// The Runner's own precedence; only a model given by name has a name the adapter can read.
function readRequestedModelName(agent: AnyAgent, runConfigModel: RunConfig["model"]): string | undefined {
  const selectedModel = agent.model ? agent.model : runConfigModel;
  return typeof selectedModel === "string" && selectedModel !== "" ? selectedModel : undefined;
}

function findReusedToolCallId(turn: AgentTurnContext, event: RunStreamEvent): string | undefined {
  if (event.type !== "raw_model_stream_event" || event.data.type !== "response_done") {
    return undefined;
  }
  for (const item of event.data.response.output) {
    if (item.type === "function_call" && turn.recordedToolCall(item.callId) !== undefined) {
      return item.callId;
    }
  }
  return undefined;
}

function describeDefaultTimeout(graphTool: GraphFunctionTool): string | undefined {
  const timeoutMs = graphTool.originalTool.timeoutMs;
  return timeoutMs === undefined ? undefined : `Tool '${graphTool.originalTool.name}' timed out after ${timeoutMs}ms.`;
}

function parseToolArguments(toolArguments: string): unknown {
  try {
    return JSON.parse(toolArguments) as unknown;
  } catch {
    // Invalid JSON is rejected when the call runs; the policy still sees the raw text.
    return toolArguments;
  }
}

function readInterruptedFunctionCall(interruption: RunToolApprovalItem): protocol.FunctionCallItem {
  const rawItem = interruption.rawItem;
  if (rawItem.type !== "function_call") {
    throw new Error(
      `the Dex adapter cannot run ${rawItem.type} approvals in a Step; only function tools can need approval`,
    );
  }
  return rawItem;
}

// The context is process-local by design, so the persisted run state never carries it.
function serializeRunStateWithoutContext(runState: AnyRunState): string {
  const runContext = runState._context;
  const contextValue = runContext.context;
  // The SDK schema requires a record here.
  runContext.context = {};
  try {
    return runState.toString();
  } finally {
    runContext.context = contextValue;
  }
}

function writeRunStreamEvent(events: AgentEventWriter, event: RunStreamEvent): void {
  switch (event.type) {
    case "raw_model_stream_event": {
      const data = event.data;
      if (data.type === "output_text_delta") {
        events.writeTextDelta(data.delta);
        return;
      }
      if (data.type === "model") {
        const rawEvent = data.event as { type?: unknown; delta?: unknown } | null | undefined;
        if (rawEvent?.type === reasoningSummaryDeltaEventType && typeof rawEvent.delta === "string") {
          events.writeReasoningDelta(rawEvent.delta);
        }
      }
      return;
    }
    case "agent_updated_stream_event":
      events.writeEvent(handoffEventType, { agent_name: event.agent.name });
      return;
    case "run_item_stream_event":
      return;
  }
}

/** Reports whether a call of the last model response names a function tool the model step's graph lacks. */
function hasResumedCallOfMissingTool(frameworkRunState: string, modelStepGraph: ModelStepAgentGraph): boolean {
  const document = JSON.parse(frameworkRunState) as {
    readonly lastProcessedResponse?: { readonly functions?: readonly { readonly toolCall?: unknown }[] };
  };
  return (document.lastProcessedResponse?.functions ?? []).some(({ toolCall }) => {
    if (toolCall === null || typeof toolCall !== "object") {
      return false;
    }
    const functionCall = toolCall as protocol.FunctionCallItem;
    const functionToolName = getToolCallDisplayName(functionCall) ?? functionCall.name;
    return (
      !modelStepGraph.agentGraph.functionTools.has(functionToolName) &&
      !modelStepGraph.recordToolNames.has(functionToolName)
    );
  });
}

/** A rebuilt run counts its model calls from zero, so it gets only the turn's remaining model calls. */
function readRemainingMaxTurns(
  maxTurns: number | null | undefined,
  frameworkRunState: string,
): number | null | undefined {
  const currentTurn = (JSON.parse(frameworkRunState) as { readonly currentTurn?: unknown }).currentTurn;
  return typeof maxTurns !== "number" || typeof currentTurn !== "number" ? maxTurns : maxTurns - currentTurn;
}

function readTurnInputItems(turn: AgentTurnContext): AgentInputItem[] {
  const items = readAgentInputItems(turn.messages);
  if (turn.contextSummary) {
    items.unshift(buildUserMessageItem(buildContextSummaryNote(turn.contextSummary)));
  }
  return items;
}

// Reasoning and server compaction items are encrypted for the provider, not text.
const opaqueItemTypes = new Set(["reasoning", "compaction"]);

function describeForSummary(message: AgentMessage, hidesToolOutputs: boolean): string | null {
  if (message.role === "assistant" && message.text === null) {
    const item = JSON.parse(message.frameworkItem) as { readonly type?: unknown };
    if (typeof item.type === "string" && opaqueItemTypes.has(item.type)) {
      return null;
    }
  }
  return hidesToolOutputs ? describeStoredMessageWithoutToolOutput(message) : describeStoredMessage(message);
}

function estimateSourceToolTokens(sourceTools: ReadonlyMap<string, ListedSourceTool>): number {
  let tokens = 0;
  for (const { tool: definition } of sourceTools.values()) {
    tokens += estimateTextTokens(`${definition.name} ${definition.description} ${JSON.stringify(definition.inputSchema)}`);
  }
  return tokens;
}

function estimateGraphPromptTokens(startingAgent: AnyAgent): number {
  const agents: AnyAgent[] = [startingAgent];
  for (const agent of agents) {
    for (const handoff of agent.handoffs) {
      const target = handoff instanceof Agent ? handoff : (handoff as { readonly agent?: unknown }).agent;
      if (target instanceof Agent && !agents.includes(target)) {
        agents.push(target);
      }
    }
  }
  return Math.max(...agents.map(estimateAgentPromptTokens));
}

function estimateAgentPromptTokens(agent: AnyAgent): number {
  const parts: string[] = [typeof agent.instructions === "string" ? agent.instructions : ""];
  parts.push(agent.handoffDescription);
  for (const tool of agent.tools) {
    parts.push(tool.name);
    if (tool.type === "function") {
      parts.push(tool.description, JSON.stringify(tool.parameters));
    }
  }
  return parts.reduce((tokens, part) => tokens + estimateTextTokens(part), 0);
}
