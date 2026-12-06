// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";

import {
  query,
  type HookCallbackMatcher,
  type HookEvent,
  type McpServerConfig,
  type Options,
  type SDKMessage,
  type SDKResultMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  ToolExecutionError,
  collectTurnImages,
  describeToolCallOutcome,
  isFinalToolCallStatus,
  loadImages,
  omittedOutputToolResult,
  outcomeUnknownToolResult,
  type AgentFrameworkRunner,
  type AgentImageReference,
  type AgentToolCall,
  type AgentTurnContext,
  type AgentTurnOutcome,
  type AgentUsage,
  type DeferredToolExecution,
  type DeferredToolOutcome,
  type FrameworkMessage,
  type MediaStore,
  type ModelCallMetadata,
  type ToolCallStepOptions,
  type ToolTaskCancellation,
  type ToolTaskPoll,
  type ToolTaskPollOutcome,
} from "@superdurable/dex-agents";
import type * as OpenTelemetryApi from "@opentelemetry/api";
import { defaultToolSourceListingTimeoutMs, type ToolSource } from "@superdurable/dex-agents/builtin-loop";
import * as zodV3 from "zod/v3";
import * as zodV4 from "zod/v4";

import {
  ToolCallGate,
  ToolCatalog,
  approvedCliToolOutput,
  cliToolNames,
  type ClaudeCodeToolPermission,
  type ClaudeCustomTool,
} from "./claude-tool-call-gate.js";
import { createClaudeToolServer } from "./claude-tool-server.js";
import {
  ToolSourceRouter,
  withSourceReference,
  type RoutedSourceCall,
  type SourceRoutedToolCall,
} from "./claude-tool-sources.js";
import {
  answeredRunningTurnToolUseIds,
  cliToolNamesByToolUseId,
  buildResumeTranscript,
  withPendingDeferralLast,
  buildUnfinishedToolResultEntries,
  decodeRunState,
  encodeRunState,
  encodeUserPromptItem,
  loadSessionTranscript,
  projectTurnEntries,
  buildTurnPromptContent,
  toolResultText,
  type ClaudeTranscriptEntry,
  type PromptContentBlock,
  type UnfinishedToolResult,
} from "./claude-transcript.js";
import { TranscriptImageCodec, imageReferencesIn } from "./claude-transcript-images.js";
import { TurnSegmentSessionStore } from "./turn-segment-session-store.js";

// Claude Code's ModelUsage provider values that have a well-known gen_ai.provider.name.
const genAIProviderNames: Readonly<Record<string, string>> = {
  firstParty: "anthropic",
  bedrock: "aws.bedrock",
  mantle: "aws.bedrock",
  vertex: "gcp.vertex_ai",
};
// A gateway relays requests to a backend that the CLI does not name.
const claudeProvidersWithoutGenAIProvider: ReadonlySet<string> = new Set(["gateway"]);

/**
 * Name of the in-process MCP server that serves custom tools unless you pass another.
 *
 * The model sees a custom tool `lookup_order` as `mcp__tools__lookup_order`. Tool policies still use
 * the bare name, `lookup_order`. The value matches the Python adapter.
 */
export const defaultCustomToolServerName = "tools";

export { approvedCliToolOutput };

/**
 * Identifies the turn segment that asks an options factory for Claude Agent SDK `Options`.
 *
 * {@link ClaudeAgentRunner} calls a {@link ClaudeAgentOptionsFactory} once per `RunModel` attempt
 * with this context. Use it to give each session its own working directory or sandbox, for example
 * `cwd: \`/srv/agents/${context.flowId}\``. Keep the result deterministic for a Flow ID: a resumed turn
 * must see the same working directory, tools, and model as the attempt that suspended it.
 */
export interface ClaudeAgentOptionsContext {
  /** Session ID, which is the Flow ID. */
  readonly flowId: string;
  /** `turn-<n>` of the running turn. */
  readonly turnId: string;
  /** One-based `RunModel` attempt. */
  readonly attempt: number;
}

/**
 * Claude Agent SDK `Options` that an application may set for a Dex agent session.
 *
 * The adapter owns the options left out of this type and sets them for every turn segment:
 * `canUseTool`, `sessionStore`, `resume`, and `includePartialMessages`, plus its own
 * `abortController`. It also owns `permissionPromptToolName`, `sessionId`, `continue`, `forkSession`,
 * `resumeSessionAt`, `resumeDropsTurn`, and `enableFileCheckpointing`, which it rejects. It adds
 * its PreToolUse hook after yours, its custom tool server to `mcpServers`, and the CLI arguments
 * `--await-initialize` and `--mcp-config` to `extraArgs`; `extraArgs` must not set those, `--resume`,
 * or `--session-id`. A turn segment is one `RunModel` Step: the CLI runs from the turn's prompt or a
 * resumed deferred call until it defers the next call or answers.
 *
 * The adapter also wraps each callback of your PreToolUse hooks, so it is skipped for a resumed call that
 * already has a final record. Changed in 0.4.0: your PreToolUse hooks no longer run for such a call.
 *
 * The adapter also sets `CLAUDE_SECURESTORAGE_CONFIG_DIR` in `env` unless your `env` sets it. Without your
 * `env`, it passes a copy of `process.env`, which may already set it. The value is the effective
 * `CLAUDE_CONFIG_DIR`, or `""` without one. The SDK resumes a session from a temporary `CLAUDE_CONFIG_DIR`, and
 * the variable keeps the CLI on the login that Claude Code stored, such as the macOS Keychain
 * entry. Changed in 0.6.0: the adapter sets `CLAUDE_SECURESTORAGE_CONFIG_DIR`, so a later turn keeps a stored
 * Claude Code login.
 */
export type ClaudeAgentQueryOptions = Omit<
  Options,
  | "abortController"
  | "canUseTool"
  | "continue"
  | "enableFileCheckpointing"
  | "forkSession"
  | "includePartialMessages"
  | "permissionPromptToolName"
  | "resume"
  | "resumeDropsTurn"
  | "resumeSessionAt"
  | "sessionId"
  | "sessionStore"
>;

/**
 * Builds the application's Claude Agent SDK options for one turn segment.
 *
 * @param context - The session, turn, and attempt that run the segment.
 * @returns Options for this segment; see {@link ClaudeAgentQueryOptions} for the options you may set.
 */
export type ClaudeAgentOptionsFactory = (context: ClaudeAgentOptionsContext) => ClaudeAgentQueryOptions;

/** Construction options of {@link ClaudeAgentRunner}. */
export interface ClaudeAgentRunnerOptions {
  /**
   * Custom tools created with `tool()` from `@anthropic-ai/claude-agent-sdk`. The runner serves them
   * from an in-process MCP server. Their MCP annotations classify them when no explicit policy exists:
   * `readOnlyHint` means `read`, and otherwise `idempotentHint` means `idempotent_write`, whatever
   * `destructiveHint` says. Defaults to none.
   */
  readonly customTools?: readonly ClaudeCustomTool[];
  /**
   * Name of the in-process MCP server for custom tools. The model sees each custom tool as
   * `mcp__<name>__<tool>`. It must be letters, digits, `-`, and single underscores. Defaults to
   * {@link defaultCustomToolServerName}.
   */
  readonly customToolServerName?: string;
  /**
   * Tool sources, such as `ConnectorToolSource` from `@superdurable/dex-agents/connectors`, whose tools the runner
   * lists in every `RunModel` attempt and serves from the custom tool server after the custom tools, with each
   * tool's own name, description, and JSON Schema. The model sees a source tool `create_refund` as
   * `mcp__tools__create_refund`; policies, interrupts, and records use `create_refund`.
   *
   * Every call of a source tool runs in its own tool Step, reads included, because the source needs that Step: a
   * connector call derives its Call ID from the Step execution ID and keeps its fence in the Step's heartbeat
   * checkpoint. The source builds each call from the CLI's final input, after your hooks' `updatedInput`, so the
   * source decides the effect and the approval; a session `toolPolicies` entry for a connector tool changes only
   * its approval. The tool Step runs the call through the source's `executeDeferredToolCall`, with the timeout and
   * retry policy of its `toolCallStepOptions`, and the resumed CLI receives the recorded result.
   *
   * A source call can start a tool task: its `executeDeferredToolCall` returns `ToolTaskStarted`, and the session
   * polls the task on a Timer through the source's `pollToolTask` until the source returns its result, which the
   * resumed CLI receives. `McpToolSource` hands its Streamable HTTP tasks to the session this way. `cancel_turn`
   * records a running task's call `outcome_unknown` and cancels the task through the source's `cancelToolTask`; a
   * source without that method leaves the task running. A source call that asks the user a question waits for the
   * answer, and the source runs the call again with it.
   *
   * Changed in 0.6.6: the runner polls and cancels the sources' tool tasks, and a source call may ask the user a
   * question. Before, a call that started a task recorded `failed` for a `read` tool and `outcome_unknown`
   * otherwise, and a call that asked a question recorded `failed`.
   *
   * Each source needs a unique, stable `sourceName`: the runner stores it with every call, so the tool Step finds
   * the source on any Worker. Defaults to none.
   *
   * @example
   * ```ts
   * import manifest from "@superdurable/connector-stripe/dex-connector.json" with { type: "json" };
   * import { CreateRefundInputSchema, newProjectConnection } from "@superdurable/connector-stripe";
   * import { ConnectorToolSource, connectorTool } from "@superdurable/dex-agents/connectors";
   *
   * const stripe = newProjectConnection(project, "billing-stripe");
   * const runner = new ClaudeAgentRunner(buildOptions, {
   *   customTools: [lookupOrder],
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
   * Milliseconds one `RunModel` attempt waits for each tool source's `listTools`. A source whose listing fails or
   * takes longer offers no tools in that attempt. Defaults to 10 seconds.
   * @since 0.4.0
   */
  readonly toolSourceListingTimeoutMs?: number;
  /**
   * Decides each new call of a tool that runs inside the Claude Code CLI from its input: a `ToolPolicy` for that
   * call, a `ClaudeCodeToolDenial` to refuse it, or `undefined` for the session's policies. Use it when one tool
   * needs different approval per call, such as `Bash` commands on an allow list, or must stay inside a directory.
   * The `allowedTools` check keeps using the session's policies. See {@link ClaudeCodeToolPermission}. Defaults to
   * none: every call uses the session's policies.
   * @since 0.5.0
   */
  readonly claudeCodeToolPermission?: ClaudeCodeToolPermission;
  /**
   * The store that holds the session's images, such as `S3MediaStore` from `@superdurable/dex-agents/s3` or
   * `LocalDirectoryMediaStore`. Use the store your clients upload to, on every Worker of the Flow type.
   *
   * With a store, the runner has {@link ClaudeAgentRunner.buildUserMessageWithImages}, so the session accepts user
   * messages with images. The model sees a user message's images as Claude `image` blocks after its text, and a tool
   * result's images as `image` blocks inside its `tool_result`. Every `RunModel` attempt reads the session's images
   * from the store, and the runner uploads every image the CLI produces itself, such as one an inline tool returns,
   * so stored image blocks hold references, not bytes. A deferred custom tool's MCP `image` content is
   * uploaded in its tool Step and recorded as the call's `images`. A store read failure fails the attempt, which the
   * `RunModel` retry policy retries. Omit it to keep images out: the session then refuses user messages with images.
   *
   * @example
   * ```ts
   * const media = new S3MediaStore({ bucket: "agent-media", prefix: "sessions" });
   * const runner = new ClaudeAgentRunner(buildOptions, { customTools: [lookupOrder], mediaStore: media });
   * const reference = await media.putImage(chartPng);
   * await sendAgentUserMessage(client, flow, "session-42", { text: "What does this chart show?", images: [reference] });
   * ```
   * @since 0.5.0
   */
  readonly mediaStore?: MediaStore;
}

const adapterOwnedOptionNames = [
  "abortController",
  "canUseTool",
  "continue",
  "enableFileCheckpointing",
  "forkSession",
  "permissionPromptToolName",
  "resume",
  "resumeDropsTurn",
  "resumeSessionAt",
  "sessionId",
  "sessionStore",
] as const;
const permissionModesThatSkipTheAdapter = new Set(["acceptEdits", "auto", "bypassPermissions"]);
const customToolServerNamePattern = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
// Claude Code keys its stored login by this directory; a store resume moves CLAUDE_CONFIG_DIR.
const secureStorageConfigDirectoryVariable = "CLAUDE_SECURESTORAGE_CONFIG_DIR";
// Without `env`, the SDK strips these from the inherited environment unless an option sets them.
const sdkStrippedEnvironmentVariables: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_QUESTION_EXTENDED",
  "CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS",
  "CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES",
]);
const requireFromAdapter = createRequire(import.meta.url);
let loadedOpenTelemetryApi: typeof OpenTelemetryApi | null | undefined;
const runningDeferredToolExecution = new AsyncLocalStorage<DeferredToolExecution>();
// The error of a call whose custom tool this Worker lacks. The text matches the Python adapter.
const removedCustomToolError = (toolName: string): string =>
  `${toolName} did not run: this Worker no longer offers it.`;

/**
 * Returns the deferred tool call that the running custom tool handler serves.
 *
 * A custom tool handler receives only its arguments and an MCP `extra` object, so it cannot see the Dex
 * Step that runs it. Call this function inside the handler to read the approved record, the attempt,
 * and the idempotency key `<flowId>/<toolCallId>`. Pass that key to an external system that supports
 * idempotency, so an `idempotent_write` retry has no further effect.
 *
 * @example
 * ```ts
 * const createRefund = tool("create_refund", "Refund an order", { orderId: z.string() }, async (args) => {
 *   const execution = currentDeferredToolExecution();
 *   const refund = await payments.refund(args.orderId, { idempotencyKey: execution?.idempotencyKey });
 *   return { content: [{ type: "text", text: `refunded ${refund.id}` }] };
 * }, { annotations: { idempotentHint: true } });
 * ```
 * @returns The `DeferredToolExecution` while `executeDeferredToolCall` runs the handler in a tool Step,
 * or `undefined` when the handler runs inline inside `RunModel`, as `read` tools do.
 */
export function currentDeferredToolExecution(): DeferredToolExecution | undefined {
  return runningDeferredToolExecution.getStore();
}

/**
 * Runs a Claude Agent SDK agent as a durable Dex agent session.
 *
 * The Claude Agent SDK runs its agent loop in a Claude Code CLI subprocess, so it is a whole-turn
 * harness: one `RunModel` Step runs one turn segment, which may make several model calls and inline
 * tool calls, until the CLI defers a call or answers. Every `RunModel` attempt starts a new CLI process
 * with `query()`. The Dex session stores the CLI's transcript entries, and the runner resumes the Claude
 * session from them through a `SessionStore`, so any Worker can run the next segment.
 *
 * Custom tools, created with `tool()`, run in an in-process MCP server that the runner creates. A
 * PreToolUse hook applies the session's tool policies to every call. `read` calls without approval run
 * inline. The first other custom tool call of a segment is deferred: the CLI stops, the session runs
 * the call once in `CallTool` or `CallSingleAttemptTool`, after `AwaitToolApproval` when needed, and
 * `ResumeTurn` starts a `RunModel` whose CLI receives the recorded result instead of running the tool
 * again. A later deferrable call of the same segment is denied with a request to call it again alone,
 * because the CLI resumes only one deferred call. Tools that run inside the CLI, such as `Bash`, `Write`, or `Edit`, cannot be recorded.
 * They defer only when their policy requires approval, run inside the resumed turn after approval, and
 * are at-least-once: a crash during `RunModel` can run them again.
 *
 * Tool sources, such as `ConnectorToolSource`, add tools that the same in-process server offers under the
 * source's name, description, and JSON Schema. Every call of a source tool is deferred, reads included, and runs
 * once in its own tool Step through the source that built it, which picks the effect, the approval, and the tool
 * Step's timeout and retry policy. Because one deferred call leaves each segment, writes of one reply run one at
 * a time in the model's order: a later write is denied inside the turn, and the model reads the earlier result
 * before it calls again. A recorded call whose tool the source no longer lists still replays; a new call of that
 * tool is denied. See {@link ClaudeAgentRunnerOptions.toolSources}.
 *
 * A source call can start a tool task. The session polls it through {@link pollToolTask} while no CLI runs, and the
 * resumed CLI receives the task's result. `cancel_turn` abandons a running task and cancels it through
 * {@link cancelToolTask}. Changed in 0.6.6: the runner polls and cancels the tool tasks of its sources, and
 * {@link executeDeferredToolCall} returns the source's whole `DeferredToolOutcome`.
 *
 * Your PreToolUse hooks do not run for a resumed call that already has a final record: the call passed them when
 * it was deferred, and a later `deny` would hide its recorded result. A resumed tool that runs inside the CLI,
 * such as `Bash`, receives its recorded input, the input that was approved, so a hook's rewrite still applies.
 *
 * Changed in 0.4.0: your PreToolUse hooks are skipped for a resumed call with a final record, and an approved tool
 * that runs inside the CLI resumes with its recorded input.
 *
 * With a {@link ClaudeAgentRunnerOptions.mediaStore}, the runner takes images: the model sees them as Claude `image`
 * blocks, and the session stores only references. Without one, the runner has no `buildUserMessageWithImages`, so
 * the session refuses images. Changed in 0.5.0: the runner takes images with a media store.
 *
 * Most applications call {@link createClaudeAgentSessionFlow} instead of constructing the runner.
 *
 * A turn attempt fails with a `TypeError` when the options set an option the adapter owns (see
 * {@link ClaudeAgentQueryOptions}); when `permissionMode` is `"acceptEdits"`, `"auto"`, or
 * `"bypassPermissions"`; when `mcpServers` already uses the custom tool server name; when an
 * `allowedTools` entry names a tool whose calls must defer, such as any source tool; or when a source lists a
 * tool whose name repeats a custom tool, a Claude Code tool, or another source's tool. `permissionMode` unset,
 * `"default"`, and `"dontAsk"` all work.
 *
 * @example
 * ```ts
 * const runner = new ClaudeAgentRunner(
 *   (context) => ({ model: "claude-sonnet-5", cwd: `/srv/agents/${context.flowId}`, settingSources: [] }),
 *   { customTools: [lookupOrder, createRefund] },
 * );
 * const flow = createAgentSessionFlow(runner, "SupportAgent");
 * ```
 */
export class ClaudeAgentRunner implements AgentFrameworkRunner<DeferredToolOutcome> {
  /**
   * Stores user text and its images as the prompt of the next turn. Present only when the runner has a
   * {@link ClaudeAgentRunnerOptions.mediaStore}; without it the session refuses images.
   *
   * The next turn's prompt sends the text, then each image as a Claude `image` block whose bytes the runner reads
   * from the store, in reference order.
   *
   * @param text - The user message text.
   * @param images - The message's images.
   * @returns A `"user"` message whose `frameworkItem` is `{"kind": "user_prompt", "text": text, "images": [...]}`,
   * each image as its wire fields (`uri`, `mime_type`, `sha256`, `size_bytes`, `type`).
   * @since 0.5.0
   */
  public readonly buildUserMessageWithImages?: (text: string, images: readonly AgentImageReference[]) => FrameworkMessage;
  private readonly toolCatalog: ToolCatalog;
  private readonly toolSourceRouter: ToolSourceRouter;
  private readonly claudeCodeToolPermission: ClaudeCodeToolPermission | undefined;
  private readonly mediaStore: MediaStore | undefined;

  /**
   * Creates a runner for one agent.
   *
   * @param options - The application's Claude Agent SDK options, or a factory that returns them for
   * each turn segment. A factory runs on the Worker for every `RunModel` attempt.
   * @param runnerOptions - Custom tools, the custom tool server name, tool sources, and the media store.
   * @throws {TypeError} When the server name is invalid; two custom tools share a name; a tool source lacks a
   * `ToolSource` method or a non-blank `sourceName`; two sources share a `sourceName`; or a source's
   * `declaredToolNames` repeat a custom tool, a Claude Code tool, or another source's tool.
   * @throws {RangeError} When `toolSourceListingTimeoutMs` is not positive.
   */
  public constructor(
    private readonly options: ClaudeAgentQueryOptions | ClaudeAgentOptionsFactory,
    runnerOptions: ClaudeAgentRunnerOptions = {},
  ) {
    const customToolServerName = runnerOptions.customToolServerName ?? defaultCustomToolServerName;
    if (!customToolServerNamePattern.test(customToolServerName)) {
      throw new TypeError(
        "customToolServerName must be letters, digits, '-', and single underscores",
      );
    }
    this.toolCatalog = new ToolCatalog(runnerOptions.customTools ?? [], customToolServerName);
    this.claudeCodeToolPermission = runnerOptions.claudeCodeToolPermission;
    this.toolSourceRouter = new ToolSourceRouter(
      runnerOptions.toolSources ?? [],
      runnerOptions.toolSourceListingTimeoutMs ?? defaultToolSourceListingTimeoutMs,
      [...cliToolNames, ...this.toolCatalog.customTools.map((customTool) => customTool.name)],
    );
    this.mediaStore = runnerOptions.mediaStore;
    // The session takes images only from a runner that has this method.
    if (this.mediaStore !== undefined) {
      this.buildUserMessageWithImages = (text, images) => ({
        ...this.buildUserMessage(text),
        frameworkItem: encodeUserPromptItem(text, images),
      });
    }
  }

  /**
   * Stores user text as the prompt of the next turn.
   *
   * The CLI records its own copy of the prompt in the transcript when the turn runs, so this item is
   * never replayed to the CLI.
   *
   * @param text - The user message text.
   * @returns A `"user"` message whose `frameworkItem` is `{"kind": "user_prompt", "text": text}`.
   */
  public buildUserMessage(text: string): FrameworkMessage {
    return {
      role: "user",
      text,
      toolCallId: null,
      toolName: null,
      toolArguments: null,
      toolOutput: null,
      frameworkItem: encodeUserPromptItem(text),
    };
  }

  /**
   * Returns the result text the model sees for a succeeded call, so the session's tool call notes may show it.
   *
   * The CLI runs PostToolUse hooks on a custom tool's or a tool source's result, and their `updatedToolOutput` or
   * `updatedMCPToolOutput` may replace what the model sees. Hooks come from the options and from settings files, which `settingSources` and
   * managed settings control, so the runner cannot prove that none applies. Such a record gets `null`, and a note
   * shows the core's omitted-output text. An approved Claude Code tool's record holds {@link approvedCliToolOutput}
   * instead of a result, which holds no tool output, so it gets that text.
   * Records of other statuses get `null`, and the core builds their text.
   * @param toolCall - A final record.
   * @returns `describeToolCallOutcome(toolCall)` for an approved Claude Code tool's succeeded record, else `null`.
   * @since 0.6.20
   */
  public describeModelVisibleToolOutput(toolCall: AgentToolCall): string | null {
    const isApprovedCliTool = toolCall.status === "succeeded" && toolCall.output === approvedCliToolOutput;
    return isApprovedCliTool ? describeToolCallOutcome(toolCall) : null;
  }

  /**
   * Runs or resumes one turn segment in a new Claude Code CLI process.
   *
   * A first segment sends the turn's prompt and resumes the Claude session from the transcript of
   * earlier turns. A resumed segment sends no prompt: the CLI finds the deferred tool use at the end of
   * the transcript and resumes it by itself, through the PreToolUse hook, which now answers from the
   * call's final record. The CLI then adds a hidden "Continue from where you left off." message. The
   * runner keeps the CLI's input open until the segment's result message, then closes it.
   *
   * Every segment also answers each tool use of an ended turn that has no result, with
   * {@link outcomeUnknownToolResult}. Only a Worker without {@link buildUnfinishedTurnMessages}, such as adapter
   * 0.6.11 or the Python adapter, ends a turn that way after a deferral this adapter stored. Without the answer, the
   * CLI would resume that call as a pending deferral and fill in its own missing-result text. The segment stores a new
   * answer before its own messages. The CLI always gets each answer right after its tool use, and no deferral
   * attachment of an answered call. Since 0.6.12.
   *
   * A custom tool that the turn deferred but this Worker no longer has, such as one a deploy renamed, is served
   * replay-only, so the resumed CLI receives the call's recorded result and the model sees the new tool list. Changed
   * in 0.6.15: before, the resumed CLI could not find the old tool and the segment failed.
   *
   * @param turn - Committed session state for this segment.
   * @returns `ToolCallsRequested` with the one call the CLI deferred, the Claude session ID as run state, and the
   * segment's transcript entries grouped into `newMessages`; otherwise `TurnCompleted` with the segment's
   * transcript entries grouped into messages. Entries that an earlier adapter's run state still holds come first
   * in either. Changed in 0.6.12: `ToolCallsRequested` stores the turn so far in `newMessages` instead of keeping
   * it in the run state, and `TurnCompleted` holds only what the turn has not stored yet.
   * @throws {TypeError} When the options are unsupported, or a tool source listed a name another tool uses.
   * @throws {Error} When the CLI reported an error result, ended without a result, deferred a call that the
   * adapter's PreToolUse hook did not defer, or its transcript could not be stored. The session retries the
   * segment. Changed in 0.4.0: a deferred call the hook did not defer fails the segment instead of being recorded.
   */
  public async runModelStep(turn: AgentTurnContext): Promise<AgentTurnOutcome> {
    const committedTranscript = loadSessionTranscript(turn.messages);
    let sessionId: string | null;
    let earlierTurnEntries: readonly ClaudeTranscriptEntry[];
    let promptContent: string | PromptContentBlock[] | undefined;
    if (turn.frameworkRunState === null) {
      sessionId = committedTranscript.sessionId;
      earlierTurnEntries = [];
      promptContent = buildTurnPromptContent(turn.messages, turn.turnId);
    } else {
      const suspendedTurn = decodeRunState(turn.frameworkRunState);
      sessionId = suspendedTurn.sessionId;
      earlierTurnEntries = suspendedTurn.turnEntries;
      promptContent = undefined;
    }
    const resumeTranscript = buildResumeTranscript(
      committedTranscript.sessionId,
      [...committedTranscript.entries, ...earlierTurnEntries],
      loadSessionTranscript(turn.messages.filter((message) => message.turnId !== turn.turnId)).entries,
      outcomeUnknownToolResult,
    );
    const resumedEntries =
      promptContent === undefined ? withPendingDeferralLast(resumeTranscript.entries) : resumeTranscript.entries;
    const resumedSessionId = resumedEntries.length === 0 ? null : sessionId;
    const imageCodec = this.transcriptImageCodec(turn, [resumedEntries, promptContent]);
    const sessionStore = new TurnSegmentSessionStore(resumedSessionId, resumedEntries, imageCodec);
    const runningTurnEntries = [
      ...loadSessionTranscript(turn.messages.filter((message) => message.turnId === turn.turnId)).entries,
      ...earlierTurnEntries,
    ];
    const toolCatalog = await this.listSegmentTools(turn, runningTurnEntries);
    const toolCallGate = new ToolCallGate(
      turn,
      toolCatalog,
      // Records belong to the running turn; an earlier turn's result for a reused ID answers none.
      answeredRunningTurnToolUseIds(committedTranscript.sessionId, runningTurnEntries),
      this.claudeCodeToolPermission,
      await this.loadRecordedToolImages(turn),
    );
    const observer = new TurnSegmentObserver(turn, toolCallGate);
    if (imageCodec !== undefined && promptContent !== undefined) {
      promptContent = await imageCodec.restoreImageBytes(promptContent);
    }
    const segmentInput = new TurnSegmentInput(promptContent);
    const abortController = new AbortController();
    const abortSegment = (): void => abortController.abort(turn.cancellationSignal.reason);
    if (turn.cancellationSignal.aborted) {
      abortSegment();
    }
    turn.cancellationSignal.addEventListener("abort", abortSegment, { once: true });
    let applicationOptions: ClaudeAgentQueryOptions;
    try {
      applicationOptions = this.readApplicationOptions(turn, toolCatalog, toolCallGate);
      const options = this.buildTurnOptions(applicationOptions, {
        toolCatalog,
        resumedSessionId,
        sessionStore,
        toolCallGate,
        abortController,
      });
      for await (const message of query({ prompt: segmentInput, options })) {
        observer.observe(message);
        if (message.type === "result") {
          segmentInput.close();
        }
      }
    } finally {
      segmentInput.close();
      turn.cancellationSignal.removeEventListener("abort", abortSegment);
      toolCallGate.finishUnreportedToolCalls();
    }
    const result = observer.successfulResult();
    const segmentTranscript = sessionStore.takeSegmentTranscript();
    // A run state from adapter 0.6.11 or earlier holds the turn's unstored entries so far.
    const unstoredTurnEntries = [...resumeTranscript.newAnswerEntries, ...earlierTurnEntries, ...segmentTranscript.entries];
    const newMessages = projectTurnEntries(
      segmentTranscript.sessionId,
      unstoredTurnEntries,
      (cliToolName) => toolCatalog.policyToolName(cliToolName),
      committedTranscript.entries,
    );
    const usage = observer.usage(result);
    const modelCallMetadata = observer.modelCallMetadata(result, applicationOptions.model);
    if (result.subtype === "success" && result.deferred_tool_use !== undefined) {
      return {
        kind: "tool_calls_requested",
        frameworkRunState: encodeRunState(segmentTranscript.sessionId, []),
        toolCalls: [toolCallGate.deferredToolCall(result.deferred_tool_use)],
        usage,
        modelCallMetadata,
        newMessages,
      };
    }
    return { kind: "completed", newMessages, usage, modelCallMetadata };
  }

  /**
   * Returns the transcript messages that a turn ending without a final answer still needs.
   *
   * The session calls it when the user steers or cancels a turn, and when a turn fails. Each `RunModel` that defers
   * a call stores the turn's transcript so far, so most of the turn is already stored. This method adds a tool
   * result for every tool use of the turn that has none, which is usually the last deferred call. The result comes
   * from the call's final record: its failure, or its rejection, such as the steering or cancellation result. A
   * succeeded custom or source tool gets {@link omittedOutputToolResult} without images, because the CLI's PostToolUse
   * hooks, which may replace the output, run only when the resumed CLI receives it. A tool that runs inside the CLI, such as
   * `Bash`, gets the unknown-outcome text, because a failed `RunModel` attempt may have run it. A tool use without a
   * final record gets the same text. Each result is a Claude Code tool result entry, so the next turn resumes a
   * complete Claude session: the model sees what ran and its result, and nothing resumes the abandoned call.
   *
   * The method reads only the turn's stored messages, its run state, and its records, so it returns the same
   * messages for the same committed state. Each entry's uuid derives from the Claude session ID, the uuid of the tool
   * use's assistant entry, and the tool use ID, so a tool use ID that a later turn reuses gets a different entry, and
   * the Python adapter builds the same entries. Applications call it only in tests.
   *
   * @example
   * ```ts
   * const runner = new ClaudeAgentRunner(buildOptions, { customTools: [publish] });
   * const messages = runner.buildUnfinishedTurnMessages(endedTurn);
   * assert.equal(messages.at(-1)?.toolOutput, omittedOutputToolResult);
   * ```
   * @param turn - The ended turn, with its stored messages, its run state, and its final records.
   * @returns The turn's entries that are not stored yet, from an earlier adapter's run state, followed by one `"tool"`
   * message per tool use without a result; none when every tool use has a result or the turn stored no transcript.
   * Each `frameworkItem` is a `claude_transcript` item.
   * @throws {TypeError} When a stored transcript item or the run state is malformed. The session then stores its note
   * instead.
   * @since 0.6.12
   *
   * Changed in 0.6.20: a succeeded custom or source tool gets {@link omittedOutputToolResult} instead of its output.
   */
  public buildUnfinishedTurnMessages(turn: AgentTurnContext): FrameworkMessage[] {
    const storedTurnTranscript = loadSessionTranscript(
      turn.messages.filter((message) => message.turnId === turn.turnId),
    );
    const suspendedTurn = turn.frameworkRunState === null ? null : decodeRunState(turn.frameworkRunState);
    const sessionId = suspendedTurn?.sessionId ?? storedTurnTranscript.sessionId;
    const unstoredTurnEntries = suspendedTurn?.turnEntries ?? [];
    const turnEntries = [...storedTurnTranscript.entries, ...unstoredTurnEntries];
    if (sessionId === null || turnEntries.length === 0) {
      return [];
    }
    const toolCatalog = this.toolCatalog.withSourceTools(
      new Map(),
      turn.toolCalls
        .filter((toolCall) => this.toolSourceRouter.isSourceCall(toolCall))
        .map((toolCall) => toolCall.toolName),
      this.removedCustomToolNames(turn, turnEntries),
    );
    const resultEntries = buildUnfinishedToolResultEntries(sessionId, turnEntries, (toolUse) =>
      this.describeUnfinishedToolResult(turn.recordedToolCall(toolUse.toolUseId), toolCatalog),
    );
    return projectTurnEntries(
      sessionId,
      [...unstoredTurnEntries, ...resultEntries],
      (cliToolName) => toolCatalog.policyToolName(cliToolName),
      storedTurnTranscript.entries,
    );
  }

  /**
   * Runs one approved or deferred call outside the CLI.
   *
   * A call that a tool source built goes to that source, found by the source name stored with the call, with the
   * source's own reference and the tool Step's live context, heartbeat checkpoint, and attempt. A custom tool runs
   * its handler once, after its arguments are parsed with the tool's input schema.
   * {@link currentDeferredToolExecution} returns `call` inside the handler, and the handler's `extra`
   * argument carries only `signal`, `requestId`, and `_meta`. A tool that runs inside the CLI is only
   * marked approved here; the resumed turn runs it.
   *
   * A call whose custom tool this Worker no longer has, because a deploy renamed or removed it, cannot run here.
   * When the call needed no approval, it can only be such a custom tool, because a tool that runs inside the CLI
   * defers only for approval. That call throws `ToolExecutionError` with the text "<tool> did not run: this Worker
   * no longer offers it." The session then applies its rule for a refusal: the first attempt records `failed`, and
   * the model reads the text. A retry records `outcome_unknown`, because an earlier attempt may have run the tool.
   * The resumed CLI receives that record. A call that needed approval cannot be told from a tool that runs inside
   * the CLI, so it is still marked approved.
   *
   * Changed in 0.6.18: a call without approval whose custom tool this Worker no longer has throws
   * `ToolExecutionError`. Before, it returned {@link approvedCliToolOutput}, and the call's record said `succeeded`
   * while the model read that its outcome was unknown.
   *
   * A source's outcome reaches the session unchanged. A `ToolTaskStarted` makes the session poll the task through
   * {@link pollToolTask}, and a `ToolInputRequested` makes it wait for the user's answer and run the call again.
   *
   * Changed in 0.6.6: it returns `Promise<DeferredToolOutcome>` instead of `Promise<ToolExecutionResult>`, and a
   * source's `ToolTaskStarted` or `ToolInputRequested` reaches the session. A subclass that overrides this method
   * declares the same return type.
   *
   * @example
   * ```ts
   * class AuditedClaudeAgentRunner extends ClaudeAgentRunner {
   *   public override async executeDeferredToolCall(call: DeferredToolExecution): Promise<DeferredToolOutcome> {
   *     audit.record(call.toolCall.toolName);
   *     return super.executeDeferredToolCall(call);
   *   }
   * }
   * ```
   * @param call - The approved record and its idempotency key.
   * @returns The source's outcome: a `ToolExecutionResult`, a `ToolTaskStarted`, or a `ToolInputRequested`; the
   * custom tool's text output; or {@link approvedCliToolOutput} with `isFinishedByResumedTurn` for a tool that runs
   * inside the CLI, whose `tool_call_finished` the resumed turn writes from the CLI's result. Non-text content of a
   * custom tool is replaced by a short placeholder. With a media store, its MCP `image` content is uploaded and
   * returned as `images` instead.
   * @throws {ToolExecutionError} When the arguments do not match the input schema, the custom tool
   * returned `isError`, or the source threw it, or when a call without approval finds no custom tool of its name on
   * this Worker. The model sees the text, unless a retry records `outcome_unknown`; see {@link ToolExecutionError}.
   * @throws {ToolOutcomeUnknownError} When the source cannot tell whether the call took effect. The session records
   * `outcome_unknown`.
   * @throws {RangeError} When a source built the call but no source of that name is configured on this Worker, so
   * the effect decides the outcome.
   * @throws Any error the handler or the source throws, which fails the Step attempt.
   */
  public async executeDeferredToolCall(call: DeferredToolExecution): Promise<DeferredToolOutcome> {
    const record = call.toolCall;
    // Before the custom tool lookup: a source call must never record the CLI placeholder.
    const routed = this.toolSourceRouter.route(record);
    if (routed !== undefined) {
      return routed.source.executeDeferredToolCall({
        ...call,
        toolCall: withSourceReference(record, routed.reference),
      });
    }
    const customTool = this.toolCatalog.customTool(record.toolName);
    if (customTool === undefined) {
      // Claude Code tools defer only for approval, so this was a custom tool a deploy removed.
      if (!record.requiresApproval) {
        throw new ToolExecutionError(removedCustomToolError(record.toolName));
      }
      return { output: approvedCliToolOutput, isFinishedByResumedTurn: true };
    }
    const toolArguments = parseCustomToolArguments(customTool, record.arguments);
    const handlerExtra = {
      signal: call.cancellationSignal,
      requestId: record.toolCallId,
      _meta: { "claudecode/toolUseId": record.toolCallId },
    };
    const result = await runningDeferredToolExecution.run(call, () =>
      customTool.handler(toolArguments, handlerExtra),
    );
    let content: readonly unknown[] = result.content;
    const images: AgentImageReference[] = [];
    if (this.mediaStore !== undefined && result.isError !== true) {
      for (const block of content) {
        if (isMcpImageContent(block)) {
          images.push(await this.mediaStore.putImage(new Uint8Array(Buffer.from(block.data, "base64"))));
        }
      }
      content = content.filter((block) => !isMcpImageContent(block));
    }
    const text = toolResultText(content);
    if (result.isError === true) {
      throw new ToolExecutionError(text);
    }
    return images.length === 0 ? { output: text } : { output: text, images };
  }

  /**
   * Polls a tool source's task once, through the source that built the call.
   *
   * A source call whose `executeDeferredToolCall` returns `ToolTaskStarted` records `waiting_for_task`. The
   * session's `PollToolTask` Step then calls this method after each poll interval, on any Worker, while no CLI
   * runs. The source that built the call gets it with its own reference. Once the source returns a result,
   * `ResumeTurn` starts a `RunModel` whose CLI receives that result as the call's `tool_result`. Applications call
   * this method only in tests.
   *
   * @example
   * ```ts
   * const runner = new ClaudeAgentRunner(buildOptions, { toolSources: [reportSource] });
   * const outcome = await runner.pollToolTask(poll);
   * if ("output" in outcome) {
   *   console.log(outcome.output);
   * }
   * ```
   * @param poll - The call's record and its idempotency key from `PollToolTask`.
   * @returns The source's `pollToolTask` outcome: a `ToolExecutionResult` when the task finished, a
   * `ToolTaskPending` while it runs, or a `ToolInputRequested` when it needs the user's answer.
   * @throws {RangeError} When no tool source built the call, or the source that built it is not configured on this
   * Worker. The task may still run, so `PollToolTask` retries and then records the call by its effect.
   * @throws {ToolExecutionError} When the source reports that the task failed. The session records `failed`.
   * @throws {ToolOutcomeUnknownError} When the source cannot tell whether the task took effect. The session records
   * `outcome_unknown`.
   * @throws Any other error the source throws, which fails the poll attempt.
   * @since 0.6.6
   */
  public async pollToolTask(poll: ToolTaskPoll): Promise<ToolTaskPollOutcome> {
    const routed = this.requireToolSource(poll.toolCall);
    return routed.source.pollToolTask({ ...poll, toolCall: withSourceReference(poll.toolCall, routed.reference) });
  }

  /**
   * Cancels a tool source's task that `cancel_turn` abandoned, through the source that built the call.
   *
   * The session records the call `outcome_unknown` with `cancellationReason` `turn_cancelled`, and then its
   * `CancelToolTask` Step calls this method best-effort. The source gets the call with its own reference. A source
   * without `cancelToolTask` leaves its task running. Applications call this method only in tests.
   *
   * @example
   * ```ts
   * const runner = new ClaudeAgentRunner(buildOptions, { toolSources: [reportSource] });
   * await runner.cancelToolTask(cancellation);
   * ```
   * @param cancellation - The abandoned call's record from `CancelToolTask`.
   * @returns A Promise that resolves once the source took the cancellation.
   * @throws {RangeError} When no tool source built the call, or the source that built it is not configured on this
   * Worker. `CancelToolTask` retries and then records the call `outcome_unknown`.
   * @throws Any error the source throws.
   * @since 0.6.6
   */
  public async cancelToolTask(cancellation: ToolTaskCancellation): Promise<void> {
    const routed = this.requireToolSource(cancellation.toolCall);
    await routed.source.cancelToolTask?.({
      ...cancellation,
      toolCall: withSourceReference(cancellation.toolCall, routed.reference),
    });
  }

  /**
   * Returns a tool source's timeout and retry policy for one call's tool Step.
   *
   * A source that defines `toolCallStepOptions` gives its calls their own options, as `ConnectorToolSource` does
   * from each operation's manifest. Custom tools and tools that run inside the CLI keep the tool Steps' defaults.
   * The session calls this method whenever it starts a tool Step. Applications call it only in tests, to check
   * the options a source call gets.
   *
   * @example
   * ```ts
   * const runner = new ClaudeAgentRunner(buildOptions, { toolSources: [ledgerSource] });
   * const options = runner.toolCallStepOptions(record);
   * assert.equal(options?.executeMethodTimeout, 30_000);
   * ```
   * @param toolCall - The record whose tool Step starts.
   * @returns The source's options, or `undefined` for the defaults.
   * @throws {RangeError} When a source built the call but no source of that name is configured on this Worker. The
   * session then uses the defaults.
   * @since 0.4.0
   */
  public toolCallStepOptions(toolCall: AgentToolCall): ToolCallStepOptions | undefined {
    const routed = this.toolSourceRouter.route(toolCall);
    if (routed === undefined) {
      return undefined;
    }
    return routed.source.toolCallStepOptions?.(withSourceReference(toolCall, routed.reference));
  }

  private requireToolSource(toolCall: SourceRoutedToolCall): RoutedSourceCall {
    const routed = this.toolSourceRouter.route(toolCall);
    if (routed === undefined) {
      throw new RangeError(`no tool source built the call of tool ${toolCall.toolName}`);
    }
    return routed;
  }

  // Custom tools the turn called that this Worker no longer has, found by the transcript's CLI tool name.
  private removedCustomToolNames(
    turn: AgentTurnContext,
    runningTurnEntries: readonly ClaudeTranscriptEntry[],
  ): string[] {
    const cliToolNames = cliToolNamesByToolUseId(runningTurnEntries);
    return turn.toolCalls
      .filter(
        (toolCall) =>
          !this.toolSourceRouter.isSourceCall(toolCall) &&
          this.toolCatalog.customTool(toolCall.toolName) === undefined &&
          cliToolNames.get(toolCall.toolCallId) === this.toolCatalog.cliToolNameOfCustomTool(toolCall.toolName),
      )
      .map((toolCall) => toolCall.toolName);
  }

  private describeUnfinishedToolResult(record: AgentToolCall | undefined, toolCatalog: ToolCatalog): UnfinishedToolResult {
    if (record === undefined || !isFinalToolCallStatus(record.status)) {
      return { text: outcomeUnknownToolResult, isError: true, images: [] };
    }
    if (record.status !== "succeeded") {
      return { text: describeToolCallOutcome(record), isError: true, images: [] };
    }
    const isCliToolCall =
      this.toolSourceRouter.route(record) === undefined &&
      this.toolCatalog.customTool(record.toolName) === undefined &&
      !(toolCatalog.isRemovedCustomTool(record.toolName) && record.output !== approvedCliToolOutput);
    // An approved CLI tool runs only in the resumed CLI, which may have run it before failing.
    if (isCliToolCall) {
      return { text: outcomeUnknownToolResult, isError: true, images: [] };
    }
    // The CLI's PostToolUse hooks may replace the output, and they run only when the CLI receives it.
    return { text: omittedOutputToolResult, isError: false, images: [] };
  }

  private async loadRecordedToolImages(turn: AgentTurnContext): Promise<ReadonlyMap<string, Uint8Array>> {
    const references = turn.toolCalls.flatMap((record) => record.images ?? []);
    if (this.mediaStore === undefined || references.length === 0) {
      return new Map();
    }
    return loadImages(this.mediaStore, references);
  }

  private transcriptImageCodec(turn: AgentTurnContext, storedValues: readonly unknown[]): TranscriptImageCodec | undefined {
    if (this.mediaStore === undefined) {
      if (imageReferencesIn(storedValues).length > 0) {
        throw new Error("the session stored image references, but ClaudeAgentRunner has no mediaStore to read them from");
      }
      return undefined;
    }
    return new TranscriptImageCodec(this.mediaStore, collectTurnImages(turn));
  }

  // A source's listing may lack a tool the turn already called; its record must still replay.
  private async listSegmentTools(
    turn: AgentTurnContext,
    runningTurnEntries: readonly ClaudeTranscriptEntry[],
  ): Promise<ToolCatalog> {
    const removedCustomToolNames = this.removedCustomToolNames(turn, runningTurnEntries);
    if (!this.toolSourceRouter.hasToolSources) {
      return removedCustomToolNames.length === 0
        ? this.toolCatalog
        : this.toolCatalog.withSourceTools(new Map(), [], removedCustomToolNames);
    }
    const replayOnlyToolNames = turn.toolCalls
      .filter((toolCall) => this.toolSourceRouter.isSourceCall(toolCall))
      .map((toolCall) => toolCall.toolName);
    return this.toolCatalog.withSourceTools(
      await this.toolSourceRouter.listSourceTools(),
      replayOnlyToolNames,
      removedCustomToolNames,
    );
  }

  private readApplicationOptions(
    turn: AgentTurnContext,
    toolCatalog: ToolCatalog,
    toolCallGate: ToolCallGate,
  ): ClaudeAgentQueryOptions {
    const applicationOptions =
      typeof this.options === "function"
        ? this.options({ flowId: turn.flowId, turnId: turn.turnId, attempt: turn.attempt })
        : this.options;
    this.validateApplicationOptions(applicationOptions, toolCatalog, toolCallGate);
    return applicationOptions;
  }

  private buildTurnOptions(
    applicationOptions: ClaudeAgentQueryOptions,
    segment: TurnSegmentResources,
  ): Options {
    const serverName = segment.toolCatalog.customToolServerName;
    const mcpServers: Record<string, McpServerConfig> = { ...applicationOptions.mcpServers };
    const extraArgs: Record<string, string | null> = { ...applicationOptions.extraArgs };
    // A defense: an earlier design saw the CLI resume a deferred call before registering the hooks.
    extraArgs["await-initialize"] = null;
    if (segment.toolCatalog.hasServedTools) {
      mcpServers[serverName] = createClaudeToolServer(segment.toolCatalog, segment.toolCallGate);
      // Declared at startup, as the Python SDK does, the server's tools exist when a deferred call resumes.
      extraArgs["mcp-config"] = JSON.stringify({ mcpServers: { [serverName]: { type: "sdk", name: serverName } } });
    }
    const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...applicationOptions.hooks };
    // A replayed call passed these hooks when it was first decided; a deny now would hide it.
    const applicationPreToolUseMatchers = (hooks.PreToolUse ?? []).map((matcher) => ({
      ...matcher,
      hooks: matcher.hooks.map((callback) => segment.toolCallGate.skipHookOnReplay(callback)),
    }));
    hooks.PreToolUse = [...applicationPreToolUseMatchers, { hooks: [segment.toolCallGate.decidePreToolUse] }];
    return {
      ...applicationOptions,
      mcpServers,
      hooks,
      canUseTool: segment.toolCallGate.decideToolPermission,
      sessionStore: segment.sessionStore,
      ...(segment.resumedSessionId === null ? {} : { resume: segment.resumedSessionId }),
      includePartialMessages: true,
      abortController: segment.abortController,
      extraArgs,
      env: withSecureStorageConfigDirectory(applicationOptions.env),
    };
  }

  private validateApplicationOptions(
    options: ClaudeAgentQueryOptions,
    toolCatalog: ToolCatalog,
    toolCallGate: ToolCallGate,
  ): void {
    const optionValues = options as Readonly<Record<string, unknown>>;
    const setOptionNames = adapterOwnedOptionNames.filter(
      (optionName) => optionValues[optionName] !== undefined && optionValues[optionName] !== false,
    );
    if (setOptionNames.length > 0) {
      throw new TypeError(
        `the Claude agent adapter owns ${setOptionNames.join(", ")}; leave them unset in the options`,
      );
    }
    if (options.permissionMode !== undefined && permissionModesThatSkipTheAdapter.has(options.permissionMode)) {
      throw new TypeError(
        `permissionMode ${JSON.stringify(options.permissionMode)} lets tools run without the ` +
          "session's tool policies; use 'default' or 'dontAsk'",
      );
    }
    for (const argumentName of ["mcp-config", "resume", "session-id", "await-initialize"]) {
      if (options.extraArgs !== undefined && Object.hasOwn(options.extraArgs, argumentName)) {
        throw new TypeError(`the Claude agent adapter owns the CLI argument --${argumentName}; leave it out of extraArgs`);
      }
    }
    const serverName = toolCatalog.customToolServerName;
    if (toolCatalog.hasServedTools && options.mcpServers !== undefined && Object.hasOwn(options.mcpServers, serverName)) {
      throw new TypeError(`mcpServers already has a server named ${JSON.stringify(serverName)}`);
    }
    for (const allowedTool of options.allowedTools ?? []) {
      const cliToolName = allowedTool.split("(", 1)[0]?.trim() ?? "";
      const policyToolName = toolCatalog.policyToolName(cliToolName);
      const policy = toolCallGate.resolvePolicy(cliToolName);
      if (toolCatalog.requiresDeferral(policyToolName, policy)) {
        throw new TypeError(
          `allowedTools entry ${JSON.stringify(allowedTool)} would let ${policyToolName} run without ` +
            "its approval or Step; remove it or give the tool a policy that runs inline",
        );
      }
    }
  }
}

interface TurnSegmentResources {
  readonly toolCatalog: ToolCatalog;
  readonly resumedSessionId: string | null;
  readonly sessionStore: TurnSegmentSessionStore;
  readonly toolCallGate: ToolCallGate;
  readonly abortController: AbortController;
}

/** The CLI's input for one segment: the prompt, if any, then nothing until the result arrives. */
class TurnSegmentInput implements AsyncIterable<SDKUserMessage> {
  private readonly closed: Promise<void>;
  private resolveClosed: () => void = () => undefined;

  public constructor(private readonly promptContent: string | PromptContentBlock[] | undefined) {
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  public close(): void {
    this.resolveClosed();
  }

  public async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    if (this.promptContent !== undefined) {
      yield {
        type: "user",
        session_id: "",
        // The runner restored every image block's base64 data before the segment started.
        message: { role: "user", content: this.promptContent as SDKUserMessage["message"]["content"] },
        parent_tool_use_id: null,
      };
    }
    // Closing stdin early would end the CLI before the segment's result.
    await this.closed;
  }
}

/** Turns the SDK message stream of one segment into events, usage, and a result. */
class TurnSegmentObserver {
  private readonly modelMessageIds = new Set<string>();
  private readonly providerResponseIds = new Set<string>();
  private readonly responseModels = new Set<string>();
  private readonly finishReasons: string[] = [];
  private initModel: string | undefined;
  private hasSubagentModelCall = false;
  private readonly mirrorErrors: string[] = [];
  private result: SDKResultMessage | undefined;

  public constructor(
    private readonly turn: AgentTurnContext,
    private readonly toolCallGate: ToolCallGate,
  ) {}

  public observe(message: SDKMessage): void {
    switch (message.type) {
      case "stream_event":
        if (message.parent_tool_use_id === null) {
          this.writeStreamEventDelta(message.event);
          this.recordFinishReason(message.event);
        }
        return;
      case "assistant":
        if (message.parent_tool_use_id !== null) {
          this.hasSubagentModelCall = true;
        }
        this.recordModelResponse(message.message, message.uuid);
        return;
      case "user":
        this.recordToolResults(message.message.content);
        return;
      case "system":
        if (message.subtype === "init") {
          this.initModel = message.model === "" ? undefined : message.model;
        } else if (message.subtype === "mirror_error") {
          this.mirrorErrors.push(String((message as { readonly error?: unknown }).error ?? "unknown error"));
        }
        return;
      case "result":
        this.result = message;
        return;
      default:
        return;
    }
  }

  public successfulResult(): SDKResultMessage {
    if (this.mirrorErrors.length > 0) {
      throw new Error(`storing the Claude Code transcript failed: ${this.mirrorErrors.join("; ")}`);
    }
    if (this.result === undefined) {
      throw new Error("the Claude Code CLI ended the turn without a result message");
    }
    if (this.result.is_error || this.result.subtype !== "success") {
      const details =
        this.result.subtype === "success" ? this.result.result : this.result.errors.join("; ");
      throw new Error(
        `the Claude Code CLI returned an error result (subtype ${this.result.subtype}): ` +
          (details === "" ? "no details" : details),
      );
    }
    return this.result;
  }

  public usage(result: SDKResultMessage): AgentUsage {
    const resultUsage = result.usage as unknown as Readonly<Record<string, unknown>>;
    const cacheReadTokens = tokenCount(resultUsage["cache_read_input_tokens"]);
    const cacheCreationTokens = tokenCount(resultUsage["cache_creation_input_tokens"]);
    return {
      modelCalls: this.modelMessageIds.size,
      inputTokens: tokenCount(resultUsage["input_tokens"]) + cacheReadTokens + cacheCreationTokens,
      outputTokens: tokenCount(resultUsage["output_tokens"]),
      cachedInputTokens: cacheReadTokens,
      reasoningTokens: 0,
    };
  }

  public modelCallMetadata(result: SDKResultMessage, optionsModel: string | undefined): ModelCallMetadata {
    // Subagents can request other models, so a segment with one has no single request model.
    const requestModel = this.hasSubagentModelCall ? undefined : (this.initModel ?? optionsModel);
    const responseModel = onlyValue(this.responseModels);
    const providerName = genAIProviderName(result, requestModel);
    const isSingleModelCall = this.modelMessageIds.size === 1;
    const responseId = isSingleModelCall ? onlyValue(this.providerResponseIds) : undefined;
    return {
      ...(requestModel === undefined ? {} : { requestModel }),
      ...(responseModel === undefined ? {} : { responseModel }),
      ...(providerName === undefined ? {} : { providerName }),
      ...(responseId === undefined ? {} : { responseId }),
      ...(isSingleModelCall && this.finishReasons.length > 0 ? { finishReasons: [...this.finishReasons] } : {}),
    };
  }

  private recordModelResponse(response: unknown, messageUuid: string): void {
    const responseFields = isRecord(response) ? response : {};
    const providerResponseId = typeof responseFields["id"] === "string" ? responseFields["id"] : undefined;
    this.modelMessageIds.add(providerResponseId ?? messageUuid);
    if (providerResponseId !== undefined) {
      this.providerResponseIds.add(providerResponseId);
    }
    if (typeof responseFields["model"] === "string") {
      this.responseModels.add(responseFields["model"]);
    }
  }

  private recordFinishReason(event: unknown): void {
    if (!isRecord(event) || event["type"] !== "message_delta" || !isRecord(event["delta"])) {
      return;
    }
    const stopReason = event["delta"]["stop_reason"];
    if (typeof stopReason === "string" && stopReason !== "") {
      this.finishReasons.push(stopReason);
    }
  }

  private writeStreamEventDelta(event: unknown): void {
    if (!isRecord(event) || event["type"] !== "content_block_delta" || !isRecord(event["delta"])) {
      return;
    }
    const delta = event["delta"];
    if (delta["type"] === "text_delta") {
      this.turn.events.writeTextDelta(String(delta["text"] ?? ""));
    } else if (delta["type"] === "thinking_delta") {
      this.turn.events.writeReasoningDelta(String(delta["thinking"] ?? ""));
    }
  }

  private recordToolResults(content: unknown): void {
    if (!Array.isArray(content)) {
      return;
    }
    for (const block of content) {
      if (isRecord(block) && block["type"] === "tool_result") {
        this.toolCallGate.recordToolResult(String(block["tool_use_id"]), block["is_error"] === true);
      }
    }
  }
}

/**
 * Returns the CLI environment with the secure-storage directory the CLI would use without a resume.
 *
 * `env` replaces the Worker's environment for the CLI, so without one the result copies `process.env`.
 * The copy leaves out the variables that the SDK strips or injects only when `env` is unset, so the
 * CLI gets the same environment as before. An empty value selects Claude Code's default login.
 */
function withSecureStorageConfigDirectory(applicationEnvironment: Options["env"]): NonNullable<Options["env"]> {
  const environment = applicationEnvironment === undefined ? copyInheritedEnvironment() : { ...applicationEnvironment };
  environment[secureStorageConfigDirectoryVariable] ??= environment["CLAUDE_CONFIG_DIR"] ?? "";
  return environment;
}

/** Copies `process.env` without the variables the SDK would strip or replace in it. */
function copyInheritedEnvironment(): NonNullable<Options["env"]> {
  const replacedVariables = readInjectedTraceVariableNames();
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !sdkStrippedEnvironmentVariables.has(name.toUpperCase()) && !replacedVariables.has(name),
    ),
  );
}

/**
 * Returns the variables the SDK sets from the active trace context, as the SDK propagates it.
 *
 * With a `traceparent` the SDK also drops inherited `TRACEPARENT` and `TRACESTATE`; otherwise they pass through.
 */
function readInjectedTraceVariableNames(): ReadonlySet<string> {
  const openTelemetryApi = loadOpenTelemetryApi();
  if (openTelemetryApi === null) {
    return new Set();
  }
  const carrier: Record<string, string> = {};
  openTelemetryApi.propagation.inject(openTelemetryApi.context.active(), carrier);
  const variableNames = new Set(Object.keys(carrier).map((key) => key.toUpperCase()));
  if ("traceparent" in carrier) {
    variableNames.add("TRACEPARENT");
    variableNames.add("TRACESTATE");
  }
  return variableNames;
}

function loadOpenTelemetryApi(): typeof OpenTelemetryApi | null {
  if (loadedOpenTelemetryApi === undefined) {
    try {
      loadedOpenTelemetryApi = requireFromAdapter("@opentelemetry/api") as typeof OpenTelemetryApi;
    } catch {
      // The API is an optional peer dependency; without it no propagator is registered.
      loadedOpenTelemetryApi = null;
    }
  }
  return loadedOpenTelemetryApi;
}

function parseCustomToolArguments(
  customTool: ClaudeCustomTool,
  argumentsJson: string,
): Record<string, unknown> {
  const rawArguments: unknown = JSON.parse(argumentsJson);
  const shape = customTool.inputSchema as Record<string, unknown>;
  const isZodV4Shape = Object.values(shape).some(
    (schema) => typeof schema === "object" && schema !== null && "_zod" in schema,
  );
  const parsed = isZodV4Shape
    ? zodV4.object(shape as zodV4.ZodRawShape).safeParse(rawArguments)
    : zodV3.object(shape as zodV3.ZodRawShape).safeParse(rawArguments);
  if (!parsed.success) {
    throw new ToolExecutionError(`invalid arguments for ${customTool.name}: ${parsed.error.message}`);
  }
  return parsed.data as Record<string, unknown>;
}

function isMcpImageContent(block: unknown): block is { readonly type: "image"; readonly data: string } {
  return isRecord(block) && block["type"] === "image" && typeof block["data"] === "string";
}

function onlyValue(values: ReadonlySet<string>): string | undefined {
  return values.size === 1 ? values.values().next().value : undefined;
}

function genAIProviderName(result: SDKResultMessage, requestModel: string | undefined): string | undefined {
  if (requestModel === undefined) {
    return undefined;
  }
  const provider = result.modelUsage?.[requestModel]?.provider;
  return provider === undefined ? undefined : readGenAIProviderNameOfClaudeProvider(provider);
}

/**
 * Returns the `gen_ai.provider.name` for a Claude Code `ModelUsage.provider` value, such as `bedrock`.
 * @returns The well-known name when one applies, the value unchanged otherwise, or `undefined` for
 * `gateway` and an empty value.
 */
export function readGenAIProviderNameOfClaudeProvider(claudeProvider: string): string | undefined {
  if (claudeProvider === "" || claudeProvidersWithoutGenAIProvider.has(claudeProvider)) {
    return undefined;
  }
  return genAIProviderNames[claudeProvider] ?? claudeProvider;
}

function tokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
