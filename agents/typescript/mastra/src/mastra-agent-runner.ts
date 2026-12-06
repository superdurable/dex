// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { Agent } from "@mastra/core/agent";
import type { AIV5Type, MastraDBMessage, MessageListInput } from "@mastra/core/agent/message-list";
import type { InputProcessorOrWorkflow } from "@mastra/core/processors";
import { standardSchemaToJSONSchema, toStandardSchema } from "@mastra/core/schema";
import { MASTRA_RESOURCE_ID_KEY, MASTRA_THREAD_ID_KEY, RequestContext } from "@mastra/core/request-context";
import type { LLMStepResult, MastraModelOutput, StepStartPayload } from "@mastra/core/stream";
import {
  ToolSourceRouter,
  addAgentUsage,
  buildContextSummaryNote,
  buildContextSummaryPrompt,
  contextSummaryInstructions,
  describeStoredMessageWithoutToolOutput,
  describeToolCallOutcome,
  emptyAgentUsage,
  estimateStoredInputTokens,
  estimateTextTokens,
  isFinalToolCallStatus,
  loadImages,
  omittedOutputToolResult,
  outcomeUnknownToolResult,
  selectTurnBoundaryCutoff,
  type AgentEventWriter,
  type AgentFrameworkRunner,
  type AgentImageReference,
  type AgentToolCall,
  type AgentTurnContext,
  type AgentTurnOutcome,
  type AgentUsage,
  type ContextSummaryRequest,
  type ContextSummaryResult,
  type DeferredToolCall,
  type DeferredToolExecution,
  type FrameworkMessage,
  type ListedSourceTool,
  type MediaStore,
  type ModelCallMetadata,
  type ToolCallStepOptions,
  type ToolExecutionResult,
  type ToolPolicy,
  type ToolSource,
} from "@superdurable/dex-agents";

import { toGenAIProviderName } from "./gen-ai-provider-names.js";
import { executeMastraDeferredToolCall } from "./mastra-deferred-tool-execution.js";
import {
  answerPendingMastraToolInvocations,
  assignIncreasingCreatedAt,
  buildMastraToolResultMessage,
  buildMastraUserFrameworkMessage,
  decodeMastraTurnRunState,
  decodeStoredMastraMessages,
  encodeMastraTurnRunState,
  listPendingMastraToolInvocations,
  projectMastraMessage,
  type MastraTurnRunState,
} from "./mastra-message-codec.js";
import {
  createImageInjectionProcessor,
  listMastraMessageImages,
  listToolResultMessageImages,
} from "./mastra-message-images.js";
import {
  planMastraModelStepTools,
  requireMastraToolName,
  type MastraModelStepToolPlan,
} from "./mastra-tool-plan.js";

// The runner's envelope around a source's toolSourceReference: the building source's name.
const mastraToolSourceNameKey = "mastra_tool_source";

/**
 * The session and turn for which the runner asks the application for a Mastra `RequestContext`.
 *
 * {@link MastraAgentRunnerOptions.createRequestContext} receives it once per model call (`RunModel`) and
 * once per tool call (`CallTool` or `CallSingleAttemptTool`).
 */
export interface MastraTurnIdentity {
  /** Flow ID, which is the session ID. */
  readonly flowId: string;
  /** Turn ID, `turn-<n>`. */
  readonly turnId: string;
}

/**
 * Options of {@link MastraAgentRunner}.
 *
 * Applications usually pass these through {@link createMastraAgentSessionFlow}, which also forwards the
 * session options to the shared Flow.
 */
export interface MastraAgentRunnerOptions {
  /**
   * Tool policies by tool name, the same object passed to the session Flow. Besides classifying the
   * agent's tools, the names allow tools that Mastra adds outside the agent's `tools`, such as sub-agents
   * (`agent-<name>`) and workflows (`workflow-<name>`). Mastra runs such a tool itself inside `RunModel`,
   * so the runner offers it to the model only when its policy here is `read` without approval, and it
   * is at-least-once. Defaults to none.
   *
   * Changed in 0.4.0: with {@link toolSources} or {@link mastraRunToolNames}, a policy key no longer allows such a
   * tool by itself; the tool must also be in {@link mastraRunToolNames}.
   */
  readonly toolPolicies?: Readonly<Record<string, ToolPolicy>>;
  /**
   * Maximum model calls in one `RunModel`, passed to Mastra as `maxSteps`. A `RunModel` makes one model
   * call whenever the model calls an agent tool or answers. Mastra calls the model again inside the same
   * `RunModel` only after the model called nothing but tools Mastra runs itself, or a tool it was not
   * offered. Defaults to Mastra's own default, which is 5 in `@mastra/core` 1.81.
   */
  readonly maxSteps?: number;
  /**
   * Whether MCP annotations on tools that came from an MCP server (tools with `mcpMetadata`) classify
   * their effect. Annotations on tools the application created with `createTool` are always read.
   * Defaults to `false`, because a server's hints are not a guarantee.
   */
  readonly shouldTrustMcpServerToolAnnotations?: boolean;
  /**
   * Creates the Mastra `RequestContext` for one model call or one tool call. It must build the same
   * values in any Worker process, because a turn's Steps may run in different processes. It must not set
   * `mastra__threadId` or `mastra__resourceId`, which select a Mastra Memory thread; the runner throws
   * `TypeError` then. Defaults to an empty `RequestContext`.
   */
  readonly createRequestContext?: (turn: MastraTurnIdentity) => RequestContext;
  /**
   * Model of the `CompactContext` summary call, as a Mastra model config such as `"openai/gpt-5-mini"`, when the
   * session options set `compaction`. Defaults to the agent's model for the turn's `RequestContext`.
   * @since 0.3.0
   */
  readonly summaryModel?: ConstructorParameters<typeof Agent>[0]["model"];
  /**
   * Tool sources whose tools the agent offers next to its own tools, such as `ConnectorToolSource` from
   * `@superdurable/dex-agents/connectors`. Defaults to none.
   *
   * Every `RunModel` lists each source and passes its tools to Mastra as client tools with the source's
   * description and JSON Schema and without `execute`, so a call of one never runs inside the model call. A
   * source whose listing throws or takes longer than {@link toolSourceListingTimeoutMs} offers no tools in that
   * model call. The source builds each call, so the source alone decides its effect, its approval, and whether it
   * is a write that runs in the model's order after the response's earlier writes; Mastra approval settings and
   * MCP annotations do not apply, and a {@link toolPolicies} entry for a `ConnectorToolSource` tool changes only
   * its approval. The call then runs once in its own tool Step through the source, with the Step options the
   * source gives it, such as a connector operation's timeout and retry policy. `createRequestContext` does not
   * apply to it.
   *
   * The runner polls no tool tasks and asks no tool questions: a source call that asks a question records
   * `failed`, and one that starts a task records `failed` for a `read` call and `outcome_unknown` otherwise.
   * Each source needs a unique `sourceName`, stored with every call it builds, so keep it stable across deploys.
   * Construction fails when two sources declare one tool name or a declared name does not match Mastra's tool name
   * pattern. The agent's tools resolve per `RequestContext`, so a source tool that repeats an agent tool fails its
   * `RunModel` attempt instead, as does a listing that repeats another source's tool.
   *
   * @example
   * ```ts
   * import manifest from "@superdurable/connector-stripe/dex-connector.json" with { type: "json" };
   * import { CreateRefundInputSchema, newProjectConnection } from "@superdurable/connector-stripe";
   * import { ConnectorToolSource, connectorTool } from "@superdurable/dex-agents/connectors";
   *
   * const stripe = newProjectConnection(project, "billing-stripe");
   * const runner = new MastraAgentRunner(supportAgent, {
   *   toolSources: [
   *     new ConnectorToolSource([
   *       connectorTool(stripe.operations.createRefund(), stripe.reference, {
   *         manifest,
   *         inputValidator: CreateRefundInputSchema,
   *       }),
   *     ]),
   *   ],
   * });
   * ```
   * @since 0.4.0
   */
  readonly toolSources?: readonly ToolSource[];
  /**
   * How long one `RunModel` waits for each tool source's listing, in milliseconds. Defaults to 10 seconds.
   * @since 0.4.0
   */
  readonly toolSourceListingTimeoutMs?: number;
  /**
   * Names of the tools Mastra adds itself, such as `agent-researcher`, that may run inside `RunModel`. Each also
   * needs a {@link toolPolicies} entry with effect `read` and no approval.
   *
   * When it is omitted and the runner has no {@link toolSources}, every such policy key is allowed, as before
   * 0.4.0. With tool sources, a policy key may be meant for a source tool that a source does not list at the
   * moment, so policy keys allow nothing by themselves, and only the names here may run inline. A name here that a
   * source declares or lists is refused. Defaults to none.
   *
   * @example
   * ```ts
   * const runner = new MastraAgentRunner(supervisorAgent, {
   *   toolPolicies: { "agent-researcher": { effect: "read" } },
   *   mastraRunToolNames: ["agent-researcher"],
   *   toolSources: [connectorTools],
   * });
   * ```
   * @since 0.4.0
   */
  readonly mastraRunToolNames?: readonly string[];
  /**
   * The media store that holds the session's images, such as `S3MediaStore` from `@superdurable/dex-agents/s3`.
   * Defaults to none.
   *
   * With a store, the runner implements `buildUserMessageWithImages`, so `send_user_message` accepts images. The
   * model sees a user message's text, then each image as a file part, and a tool result's text, then each image
   * that `ToolExecutionResult.images` returned, as `content` output. Stored messages and `FrameworkRunState` keep
   * only references. Before each `RunModel` that replays an image, the runner reads the bytes with `loadImages` and
   * adds an input processor that swaps them into the prompt of each model request, after the agent's own input
   * processors; a store read failure fails the model call, and its Step retries. Use the same store, or one that
   * reads the same objects, in every Worker process of the Flow type.
   *
   * Without a store, `send_user_message` refuses images and tool result images do not reach the model.
   *
   * @example
   * ```ts
   * import { S3MediaStore } from "@superdurable/dex-agents/s3";
   *
   * const mediaStore = new S3MediaStore({ bucket: "agent-media", prefix: "sessions" });
   * const flow = createMastraAgentSessionFlow(supportAgent, "SupportAgent", { mediaStore });
   * ```
   * @since 0.5.0
   */
  readonly mediaStore?: MediaStore;
}

/**
 * Runs a Mastra `Agent` inside the shared Dex agent session Flow.
 *
 * Most applications call {@link createMastraAgentSessionFlow} instead. Construct the runner yourself only
 * to pass it to `createAgentSessionFlow` from `@superdurable/dex-agents` with other session wiring.
 *
 * The session runs in Step mode: every model call is a `RunModel` Step and every tool call its own tool
 * Step, and the tool calls of one model response run in parallel. Each `RunModel` calls `agent.stream()`
 * with the stored history and no Memory thread, so Dex holds the conversation and Mastra keeps nothing
 * between Steps. History is stored as Mastra messages (`MastraDBMessage` JSON). Every agent tool, `read`
 * tools included, is passed to Mastra as a client tool without its `execute` function, so Mastra stops
 * after the model call and returns the calls; the runner returns `ToolCallsRequested`. The next
 * `RunModel` appends each recorded result as a tool result message and calls `agent.stream()` again.
 *
 * The runner keeps no state between calls, so one instance may serve many sessions concurrently.
 *
 * @example
 * ```ts
 * import { Agent } from "@mastra/core/agent";
 * import { createAgentSessionFlow } from "@superdurable/dex-agents";
 * import { MastraAgentRunner } from "@superdurable/dex-agents-mastra";
 *
 * const toolPolicies = { search_orders: { effect: "read" } } as const;
 * const runner = new MastraAgentRunner(supportAgent, { toolPolicies, maxSteps: 10 });
 * const flow = createAgentSessionFlow(runner, "SupportAgent", { toolPolicies });
 * ```
 */
export class MastraAgentRunner implements AgentFrameworkRunner {
  /**
   * Builds the stored Mastra user message for a text with images: the text part, then one placeholder part per
   * image holding its reference. It is present only when {@link MastraAgentRunnerOptions.mediaStore} is set, so a
   * runner without a store refuses images.
   *
   * @param text - User message text.
   * @param images - The message's images, at least one, each valid for `validateImageReference`.
   * @returns The user message, without `id` and `createdAt`, as {@link buildUserMessage} builds it.
   * @since 0.5.0
   */
  public readonly buildUserMessageWithImages?: (
    text: string,
    images: readonly AgentImageReference[],
  ) => FrameworkMessage;
  private readonly mediaStore: MediaStore | undefined;
  private readonly toolPolicies: Readonly<Record<string, ToolPolicy>>;
  private readonly maxSteps: number | undefined;
  private readonly shouldTrustMcpServerToolAnnotations: boolean;
  private readonly createRequestContext: (turn: MastraTurnIdentity) => RequestContext;
  private readonly summaryModel: MastraAgentRunnerOptions["summaryModel"];
  private readonly toolSources: ToolSourceRouter;
  /** The tools Mastra adds that may run inline, or `undefined` to allow every policy key. */
  private readonly mastraRunToolNameAllowlist: ReadonlySet<string> | undefined;

  /**
   * Creates a runner for one Mastra agent.
   *
   * @param agent - The Mastra agent. Its tools, instructions, model, and processors are read in every
   * Step, so changes to a dynamic configuration apply from the next Step.
   * @param options - Tool policy names, step limit, MCP annotation trust, request context factory, and tool
   * sources.
   * @throws {RangeError} When `maxSteps` or `toolSourceListingTimeoutMs` is not positive.
   * @throws {TypeError} When a tool source is invalid, two sources declare one tool name, a declared name does
   * not match Mastra's tool name pattern, or a declared name is in `mastraRunToolNames`.
   */
  public constructor(
    private readonly agent: Agent,
    options: MastraAgentRunnerOptions = {},
  ) {
    if (options.maxSteps !== undefined && (!Number.isInteger(options.maxSteps) || options.maxSteps < 1)) {
      throw new RangeError(`maxSteps must be a positive integer, got ${options.maxSteps}`);
    }
    this.mediaStore = options.mediaStore;
    if (options.mediaStore !== undefined) {
      this.buildUserMessageWithImages = buildMastraUserFrameworkMessage;
    }
    this.toolPolicies = options.toolPolicies ?? {};
    this.maxSteps = options.maxSteps;
    this.shouldTrustMcpServerToolAnnotations = options.shouldTrustMcpServerToolAnnotations ?? false;
    this.createRequestContext = options.createRequestContext ?? (() => new RequestContext());
    this.summaryModel = options.summaryModel;
    this.toolSources = new ToolSourceRouter(options.toolSources ?? [], {
      sourceNameKey: mastraToolSourceNameKey,
      ...(options.toolSourceListingTimeoutMs === undefined
        ? {}
        : { listingTimeoutMs: options.toolSourceListingTimeoutMs }),
    });
    this.mastraRunToolNameAllowlist =
      options.mastraRunToolNames !== undefined || this.toolSources.hasToolSources
        ? new Set(options.mastraRunToolNames ?? [])
        : undefined;
    for (const toolName of this.toolSources.declaredToolNames()) {
      requireMastraToolName(toolName, "a tool source declares it");
      if (this.mastraRunToolNameAllowlist?.has(toolName) === true) {
        throw new TypeError(`tool ${toolName} of a tool source uses the name of a tool Mastra runs itself`);
      }
    }
  }

  /**
   * Builds the stored Mastra user message for one user text.
   *
   * The `frameworkItem` is a `MastraDBMessage` without `id` and `createdAt`, because this method must be
   * deterministic. At replay the runner assigns the ID `dex-message-<sequence>` and the stored message time.
   *
   * @param text - User message text.
   * @returns The user message.
   */
  public buildUserMessage(text: string): FrameworkMessage {
    return buildMastraUserFrameworkMessage(text);
  }

  /**
   * Returns `null` for every record, so the session's tool call notes show the core's text, such as its omitted-output
   * text for a succeeded call.
   *
   * The agent's input processors may change a tool result before each model call, and the runner cannot list them
   * here: they may depend on the turn's `RequestContext`, and listing them is asynchronous. A note is a user message,
   * which such a processor may leave unchanged, so it never copies the recorded output. Stored tool results still
   * pass through the processors at every model call.
   * @param _toolCall - A final record.
   * @returns `null`.
   * @since 0.6.20
   */
  public describeModelVisibleToolOutput(_toolCall: AgentToolCall): string | null {
    return null;
  }

  /**
   * Makes one model call of a turn with `agent.stream()`.
   *
   * Every tool of the agent is passed as a Mastra client tool, so Mastra stops after the model call
   * and returns the requested calls without running them. When the turn continues, the recorded result
   * of every call of the previous response is appended first as an AI SDK tool result message.
   *
   * @param turn - Turn context from the session.
   * @returns `TurnCompleted` with every Mastra message of the turn, or `ToolCallsRequested` with the calls
   * of this model response and the turn's messages so far as `FrameworkRunState`.
   * @throws {TypeError} When a tool name is invalid, a tool that Mastra adds replaces an agent tool, or the
   * `RequestContext` selects a Mastra Memory thread or resource.
   * @throws {Error} When the model call fails, the attempt is cancelled, Mastra suspends a tool itself, or
   * the model response leaves the turn without any message, such as an empty response; the session reruns
   * the model call, and after the last attempt the turn fails.
   */
  public async runModelStep(turn: AgentTurnContext): Promise<AgentTurnOutcome> {
    const requestContext = this.createTurnRequestContext({ flowId: turn.flowId, turnId: turn.turnId });
    const history = decodeStoredMastraMessages(turn.messages);
    if (turn.contextSummary) {
      // The fixed ID keeps the summary out of the turn's messages; time 0 sorts it first.
      const summaryMessage = JSON.parse(
        buildMastraUserFrameworkMessage(buildContextSummaryNote(turn.contextSummary)).frameworkItem,
      ) as Omit<(typeof history)[number], "id" | "createdAt">;
      history.unshift({
        ...summaryMessage,
        id: `dex-context-summary-${turn.contextSummary.generation}`,
        createdAt: new Date(0),
      });
    }
    const runState = turn.frameworkRunState === null ? null : decodeMastraTurnRunState(turn.frameworkRunState);
    const sourceTools = await this.toolSources.listSourceTools();
    const toolPlan = planMastraModelStepTools(
      await this.agent.listTools({ requestContext }),
      this.toolPolicies,
      (toolName, frameworkEffect) => turn.resolveToolPolicy(toolName, frameworkEffect),
      this.shouldTrustMcpServerToolAnnotations,
      sourceTools,
      this.mastraRunToolNameAllowlist,
    );
    await this.assertClientToolsReachModel(toolPlan, requestContext);
    const storedMessages = assignIncreasingCreatedAt([...history, ...(runState?.turnMessages ?? [])]);
    const toolResultMessages = buildRecordedToolResultMessages(turn, runState, this.mediaStore !== undefined);
    const messages: MessageListInput = [...storedMessages, ...toolResultMessages];
    const output = await this.agent.stream(messages, {
      requestContext,
      clientTools: toolPlan.clientTools,
      activeTools: [...toolPlan.activeToolNames],
      requireToolApproval: false,
      abortSignal: turn.cancellationSignal,
      ...(this.maxSteps === undefined ? {} : { maxSteps: this.maxSteps }),
      ...(await this.createImageInputProcessors(storedMessages, toolResultMessages, requestContext)),
    });
    const streamReport = await forwardMastraStreamEvents(output, turn.events, toolPlan);
    const usage = await readMastraModelStepUsage(output, turn);
    if (streamReport.suspendedToolNames.length > 0) {
      throw new Error(
        `Mastra suspended tool ${streamReport.suspendedToolNames.join(", ")} inside RunModel; ` +
          "only the session's approval can pause a tool call",
      );
    }
    const modelCallMetadata = createModelCallMetadata(streamReport.stepStarts, await output.steps);
    const historyMessageIds = new Set(history.map((message) => message.id));
    const turnMessages = output.messageList.get.all
      .db()
      .filter((message) => !historyMessageIds.has(message.id));
    const pendingInvocations = listPendingMastraToolInvocations(turnMessages);
    if (pendingInvocations.length === 0) {
      if (turnMessages.length === 0) {
        throw new Error(`Mastra produced no message for turn ${turn.turnId}`);
      }
      return {
        kind: "completed",
        newMessages: turnMessages.map(projectMastraMessage),
        usage,
        ...modelCallMetadata,
      };
    }
    const toolCalls = pendingInvocations.map((invocation): DeferredToolCall => {
      const listedSourceTool = sourceTools.get(invocation.toolName);
      if (listedSourceTool !== undefined) {
        // The source decides the effect, the approval, and the write order; Mastra settings never apply.
        return this.toolSources.buildDeferredToolCall(turn, listedSourceTool, {
          toolCallId: invocation.toolCallId,
          arguments: JSON.stringify(invocation.args ?? {}),
        });
      }
      const policy = toolPlan.clientToolPolicies.get(invocation.toolName);
      if (policy === undefined) {
        throw new Error(`Mastra left tool call ${invocation.toolCallId} of ${invocation.toolName} without a result`);
      }
      return {
        toolCallId: invocation.toolCallId,
        toolName: invocation.toolName,
        arguments: JSON.stringify(invocation.args ?? {}),
        policy,
      };
    });
    return {
      kind: "tool_calls_requested",
      frameworkRunState: encodeMastraTurnRunState({
        turnMessages,
        pendingToolCalls: toolCalls.map(({ toolCallId, toolName }) => ({ toolCallId, toolName })),
      }),
      toolCalls,
      usage,
      ...modelCallMetadata,
    };
  }

  /**
   * Returns the Mastra messages that a turn ending without a final answer still needs.
   *
   * The session calls it when the user steers or cancels a turn, and when a turn fails. The turn's messages so far
   * live in the run state until the turn ends, so this method returns them, with a result for every tool invocation
   * that waits for one. The result comes from the call's final record, as the next model call would have received
   * it: the failure or the rejection, such as the steering or cancellation result. A succeeded call gets
   * {@link omittedOutputToolResult} without images, because input processors may change a result once before the
   * model reads it, and this method runs none of them. A call without a final record gets
   * {@link outcomeUnknownToolResult}.
   * Each invocation then has state `result`, as Mastra stores a call after its result, so the next turn replays a
   * complete conversation and the session stores no note.
   *
   * The method runs no application code and reads only the turn's run state and its records, so it returns the same
   * messages for the same committed state. Each result is the text the next model call would have sent. Applications
   * call it only in tests.
   *
   * @example
   * ```ts
   * const runner = new MastraAgentRunner(supportAgent, { toolPolicies });
   * const messages = runner.buildUnfinishedTurnMessages(endedTurn);
   * assert.equal(messages.at(-1)?.toolOutput, omittedOutputToolResult);
   * ```
   * @param turn - The ended turn, with its run state and its final records.
   * @returns Every Mastra message of the turn after its user message; none when the turn made no model call that
   * requested tools.
   * @throws {TypeError} When the run state is malformed. The session then stores its note instead.
   * @since 0.6.12
   * Changed in 0.6.20: a succeeded call gets {@link omittedOutputToolResult} without images, not its recorded output.
   */
  public buildUnfinishedTurnMessages(turn: AgentTurnContext): FrameworkMessage[] {
    if (turn.frameworkRunState === null) {
      return [];
    }
    return decodeMastraTurnRunState(turn.frameworkRunState)
      .turnMessages.map((message) =>
        answerPendingMastraToolInvocations(message, (toolCall) => {
          const record = turn.recordedToolCall(toolCall.toolCallId);
          if (record === undefined || !isFinalToolCallStatus(record.status)) {
            return { outputText: outcomeUnknownToolResult, images: [] };
          }
          // Input processors may change a result once; this runs none of them.
          if (record.status === "succeeded") {
            return { outputText: omittedOutputToolResult, images: [] };
          }
          return { outputText: describeToolCallOutcome(record), images: [] };
        }),
      )
      .map(projectMastraMessage);
  }

  /**
   * Estimates the next model input: every stored message as stored, the summary, the run state of a resumed call,
   * the agent's instructions, and its tool definitions for the turn's `RequestContext`. Input processors and
   * Memory are not visible here; cover what they add with `CompactionPolicy.reservedInputTokens`.
   * @param turn - The context of the next model call.
   * @returns The estimated input tokens.
   * @since 0.3.0
   */
  public async estimateInputTokens(turn: AgentTurnContext): Promise<number> {
    const requestContext = this.createTurnRequestContext({ flowId: turn.flowId, turnId: turn.turnId });
    const [instructions, tools] = await Promise.all([
      this.agent.getInstructions({ requestContext }),
      this.agent.listTools({ requestContext }),
    ]);
    let fixedInputTokens = estimateTextTokens(JSON.stringify(instructions ?? ""));
    for (const [toolName, tool] of Object.entries(tools)) {
      const { description, inputSchema } = tool as { readonly description?: unknown; readonly inputSchema?: unknown };
      fixedInputTokens += estimateTextTokens(`${toolName} ${typeof description === "string" ? description : ""}`);
      fixedInputTokens += estimateTextTokens(describeToolInputSchema(inputSchema));
    }
    fixedInputTokens += estimateSourceToolTokens(this.toolSources.readCachedSourceTools());
    return estimateStoredInputTokens(turn, fixedInputTokens);
  }

  /**
   * Chooses the last message to summarize, at a boundary between turns; a resumed model call never compacts.
   * @param turn - The context of the model call that crossed the threshold.
   * @param retainedTokenBudget - Tokens that the kept messages may use.
   * @returns What `selectTurnBoundaryCutoff` returns.
   * @since 0.3.0
   */
  public selectCompactionCutoff(turn: AgentTurnContext, retainedTokenBudget: number): number | null {
    return selectTurnBoundaryCutoff(turn, retainedTokenBudget);
  }

  /**
   * Writes a new summary with one model call of a tool-less Mastra agent, on
   * {@link MastraAgentRunnerOptions.summaryModel} or the agent's model. The agent's processors and Memory do not
   * apply to it. Since they may change tool results in the agent's model calls, the prompt shows no tool output: it
   * shows the core's `contextSummaryOmittedToolOutput` in its place.
   * @param request - The previous summary and the messages to summarize.
   * @returns The summary text and the usage of the call.
   * @throws {Error} When the model returns no text, or any model error.
   * @since 0.3.0
   * Changed in 0.6.20: the prompt omits every tool output.
   */
  public async summarizeContext(request: ContextSummaryRequest): Promise<ContextSummaryResult> {
    const requestContext = this.createTurnRequestContext({ flowId: request.flowId, turnId: request.turnId });
    const summaryAgent = new Agent({
      id: `${this.agent.id}-context-summary`,
      name: `${this.agent.name} context summary`,
      instructions: contextSummaryInstructions,
      model: this.summaryModel ?? (({ requestContext: context }) => this.agent.getModel({ requestContext: context })),
    });
    // The agent's processors may change tool results in model calls, not in this one user message.
    const prompt = buildContextSummaryPrompt(request, describeStoredMessageWithoutToolOutput);
    const output = await summaryAgent.generate(prompt, {
      requestContext,
      abortSignal: request.cancellationSignal,
    });
    const text = output.text.trim();
    if (text === "") {
      throw new Error("the summary model call returned no text");
    }
    const usage = output.totalUsage;
    return {
      text,
      usage: addAgentUsage(emptyAgentUsage(), {
        modelCalls: 1,
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cachedInputTokens: usage.cachedInputTokens ?? 0,
        reasoningTokens: usage.reasoningTokens ?? 0,
      }),
    };
  }

  /**
   * Runs the agent's original tool for one tool call, in `CallTool` or `CallSingleAttemptTool`.
   *
   * A call that a tool source built goes to that source instead, with the whole execution, including the Step
   * context and the heartbeat checkpoint. A source that asks the user a question records `failed`.
   *
   * The tool receives the parsed arguments and a context with `toolCallId`, `abortSignal`, and a copy of
   * the `RequestContext` from {@link MastraAgentRunnerOptions.createRequestContext} that also holds the
   * call's idempotency key under {@link idempotencyKeyRequestContextKey}. A Mastra input validation
   * failure and a `ToolExecutionError` thrown by the tool are recorded as `failed`. A tool that calls
   * `suspend()` fails with `ToolExecutionError`. Any other thrown error is an unexpected failure:
   * `CallTool` retries it, and the session records `failed` for a `read` and `outcome_unknown` for a write
   * once the attempts run out. A Mastra tool whose `requestContextSchema` rejects the `RequestContext` is
   * recorded as `failed`, because Mastra checks it before the tool runs. A validation error that Mastra
   * returns otherwise, such as from the tool's `outputSchema`, is unexpected, because the tool may have run.
   *
   * @param call - The approved call.
   * @returns The tool result: a string unchanged, `undefined` as empty text, other values as JSON text.
   * @throws {ToolExecutionError} When the tool is missing, has no `execute`, rejects its input, or throws it.
   */
  public async executeDeferredToolCall(call: DeferredToolExecution): Promise<ToolExecutionResult> {
    if (this.toolSources.isSourceToolCall(call.toolCall)) {
      return this.toolSources.executeDeferredToolCallForResult(call);
    }
    const requestContext = this.createTurnRequestContext({ flowId: call.flowId, turnId: call.toolCall.turnId });
    return executeMastraDeferredToolCall(
      await this.agent.listTools({ requestContext }),
      this.agent.id,
      call,
      requestContext,
    );
  }

  /**
   * Returns a tool source's timeout and retry policy for one call's tool Step, such as a connector operation's.
   * Mastra tools keep the tool Steps' defaults.
   * @param toolCall - The record whose tool Step starts.
   * @returns The source's options, or `undefined` for the defaults.
   * @throws {RangeError} When a source built the call but is not configured on this Worker.
   * @since 0.4.0
   */
  public toolCallStepOptions(toolCall: AgentToolCall): ToolCallStepOptions | undefined {
    return this.toolSources.toolCallStepOptions(toolCall);
  }

  /** Without images it returns nothing, so the model call runs exactly as before. */
  private async createImageInputProcessors(
    storedMessages: readonly MastraDBMessage[],
    toolResultMessages: readonly AIV5Type.ToolModelMessage[],
    requestContext: RequestContext,
  ): Promise<{ readonly inputProcessors?: InputProcessorOrWorkflow[] }> {
    if (this.mediaStore === undefined) {
      return {};
    }
    const references = [
      ...listMastraMessageImages(storedMessages),
      ...listToolResultMessageImages(toolResultMessages),
    ];
    if (references.length === 0) {
      return {};
    }
    const images = await loadImages(this.mediaStore, references);
    // The option replaces the agent's configured input processors, so they come first.
    return {
      inputProcessors: [
        ...(await this.agent.listConfiguredInputProcessors(requestContext)),
        createImageInjectionProcessor(images),
      ],
    };
  }

  private createTurnRequestContext(turn: MastraTurnIdentity): RequestContext {
    const requestContext = this.createRequestContext(turn);
    // Mastra would load and save that Memory thread, so the model would see the history twice.
    for (const memoryKey of [MASTRA_THREAD_ID_KEY, MASTRA_RESOURCE_ID_KEY]) {
      if (requestContext.has(memoryKey)) {
        throw new TypeError(`createRequestContext must not set ${memoryKey}: Dex stores the conversation`);
      }
    }
    return requestContext;
  }

  // Tools Mastra adds itself, such as sub-agents, are merged after client tools and would replace them.
  private async assertClientToolsReachModel(
    toolPlan: MastraModelStepToolPlan,
    requestContext: RequestContext,
  ): Promise<void> {
    const executionTools = await this.agent.getToolsForExecution({ requestContext, clientTools: toolPlan.clientTools });
    for (const toolName of Object.keys(toolPlan.clientTools)) {
      const executionTool: unknown = executionTools[toolName];
      if (typeof (executionTool as { readonly execute?: unknown } | undefined)?.execute === "function") {
        throw new TypeError(
          `tool ${toolName} of Mastra agent ${this.agent.id} is replaced by a tool Mastra adds itself, ` +
            "such as a sub-agent or workflow tool; rename one of them",
        );
      }
    }
  }
}

function estimateSourceToolTokens(sourceTools: ReadonlyMap<string, ListedSourceTool>): number {
  let tokens = 0;
  for (const { tool: definition } of sourceTools.values()) {
    tokens += estimateTextTokens(`${definition.name} ${definition.description} ${JSON.stringify(definition.inputSchema)}`);
  }
  return tokens;
}

/** Returns a tool's input schema as the JSON schema text the model receives. */
function describeToolInputSchema(schema: unknown): string {
  if (typeof schema !== "object" || schema === null) {
    return "";
  }
  try {
    return JSON.stringify(standardSchemaToJSONSchema(toStandardSchema(schema as never))) ?? "";
  } catch {
    // Estimating must never fail a model call; the name and description still count.
    return "";
  }
}

function buildRecordedToolResultMessages(
  turn: AgentTurnContext,
  runState: MastraTurnRunState | null,
  shouldShowImages: boolean,
): AIV5Type.ToolModelMessage[] {
  const pendingToolCalls = runState?.pendingToolCalls ?? [];
  if (new Set(pendingToolCalls.map(({ toolCallId }) => toolCallId)).size !== pendingToolCalls.length) {
    throw new Error(`turn ${turn.turnId} resumed with a tool call requested more than once`);
  }
  return pendingToolCalls.map((pendingToolCall) => {
    const record = turn.recordedToolCall(pendingToolCall.toolCallId);
    if (record === undefined || !isFinalToolCallStatus(record.status)) {
      throw new Error(`turn ${turn.turnId} resumed without a final record for ${pendingToolCall.toolCallId}`);
    }
    if (record.toolName !== pendingToolCall.toolName) {
      throw new Error(
        `turn ${turn.turnId} resumed tool call ${pendingToolCall.toolCallId} of ${pendingToolCall.toolName} with ` +
          `the record of tool ${record.toolName}`,
      );
    }
    return buildMastraToolResultMessage(
      pendingToolCall,
      describeToolCallOutcome(record),
      shouldShowImages ? (record.images ?? []) : [],
    );
  });
}

interface MastraStreamReport {
  readonly suspendedToolNames: readonly string[];
  readonly stepStarts: readonly StepStartPayload[];
}

/**
 * Writes live events and returns the tools Mastra suspended natively, which the runner cannot resume, and the
 * `step-start` payloads, which name each step's model.
 */
async function forwardMastraStreamEvents(
  output: MastraModelOutput<unknown>,
  events: AgentEventWriter,
  toolPlan: MastraModelStepToolPlan,
): Promise<MastraStreamReport> {
  const suspendedToolNames: string[] = [];
  const stepStarts: StepStartPayload[] = [];
  const isRunInsideTurn = (toolName: string): boolean => toolPlan.mastraRunToolNames.has(toolName);
  for await (const chunk of output.fullStream) {
    switch (chunk.type) {
      case "step-start":
        stepStarts.push(chunk.payload);
        break;
      case "text-delta":
        events.writeTextDelta(chunk.payload.text);
        break;
      case "reasoning-delta":
        events.writeReasoningDelta(chunk.payload.text);
        break;
      case "tool-call":
        if (isRunInsideTurn(chunk.payload.toolName)) {
          events.writeToolCallStarted(chunk.payload.toolCallId, chunk.payload.toolName);
        }
        break;
      case "tool-result":
        if (isRunInsideTurn(chunk.payload.toolName)) {
          events.writeToolCallFinished(chunk.payload.toolCallId, chunk.payload.toolName, "succeeded");
        }
        break;
      case "tool-error":
        if (isRunInsideTurn(chunk.payload.toolName)) {
          events.writeToolCallFinished(chunk.payload.toolCallId, chunk.payload.toolName, "failed");
        }
        break;
      case "tool-call-approval":
      case "tool-call-suspended":
        suspendedToolNames.push(chunk.payload.toolName);
        break;
      case "tripwire":
        events.writeEvent("mastra.tripwire", { reason: chunk.payload.reason });
        break;
      default:
        break;
    }
  }
  return { suspendedToolNames, stepStarts };
}

/**
 * Reads `modelCallMetadata` from the `step-start` chunks and the step results of one `RunModel`. It reports no
 * response ID: Mastra generates one when the provider sends none, and its public API does not say which it is.
 */
function createModelCallMetadata(
  stepStarts: readonly StepStartPayload[],
  steps: readonly LLMStepResult<unknown>[],
): { readonly modelCallMetadata?: ModelCallMetadata } {
  if (steps.length === 0) {
    return {};
  }
  const requestModel = readValueSharedByEvery(stepStarts.map((stepStart) => stepStart.modelId));
  const providerName = readValueSharedByEvery(
    stepStarts.map((stepStart) =>
      stepStart.provider === undefined ? undefined : toGenAIProviderName(stepStart.provider),
    ),
  );
  // Mastra fills a missing response model with the requested one, or leaves it empty; neither is the provider's.
  const requestedModelIds = new Set(stepStarts.map((stepStart) => stepStart.modelId));
  const responseModel = readValueSharedByEvery(
    steps.map((step) => {
      const responseModelId = step.response.modelId;
      return responseModelId === undefined || responseModelId === "" || requestedModelIds.has(responseModelId)
        ? undefined
        : responseModelId;
    }),
  );
  // A finish reason describes one response, so several model calls report none.
  const finishReason = steps.length === 1 ? steps[0]?.finishReason : undefined;
  return {
    modelCallMetadata: {
      ...(requestModel === undefined ? {} : { requestModel }),
      ...(providerName === undefined ? {} : { providerName }),
      ...(responseModel === undefined ? {} : { responseModel }),
      ...(finishReason === undefined ? {} : { finishReasons: [finishReason] }),
    },
  };
}

function readValueSharedByEvery(values: readonly (string | undefined)[]): string | undefined {
  const distinctValues = new Set(values);
  return distinctValues.size === 1 ? [...distinctValues][0] : undefined;
}

async function readMastraModelStepUsage(
  output: MastraModelOutput<unknown>,
  turn: AgentTurnContext,
): Promise<AgentUsage> {
  const [finishReason, totalUsage, steps] = await Promise.all([output.finishReason, output.totalUsage, output.steps]);
  if (turn.cancellationSignal.aborted) {
    throw new Error(`turn ${turn.turnId} was cancelled`, { cause: turn.cancellationSignal.reason });
  }
  if (output.error !== undefined) {
    throw output.error;
  }
  if (finishReason === "error") {
    throw new Error(`Mastra agent stream of turn ${turn.turnId} finished with an error`);
  }
  return {
    modelCalls: steps.length,
    inputTokens: totalUsage.inputTokens ?? 0,
    outputTokens: totalUsage.outputTokens ?? 0,
    cachedInputTokens: totalUsage.cachedInputTokens ?? 0,
    reasoningTokens: totalUsage.reasoningTokens ?? 0,
  };
}
