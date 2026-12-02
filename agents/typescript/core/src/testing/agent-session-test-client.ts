// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { setTimeout as delay } from "node:timers/promises";

import { RpcLockConflictError, type Client, type StartFlowOptions } from "@superdurable/dex";

import type { AgentFrameworkRunner, DeferredToolOutcome } from "../agent-framework-runner.js";
import type { AgentSessionFlow } from "../agent-session-flow.js";
import type {
  AgentEvent,
  AgentImageReference,
  AgentInterrupt,
  AgentMessagesPage,
  AgentSnapshot,
  AgentState,
  AgentToolCallRecord,
  PendingUserMessage,
  SessionSettings,
} from "../agent-session-values.js";
import { startAgentSession } from "../agent-session-start.js";
import { pollUntil } from "./polling.js";

const lockConflictRetryTimeoutMs = 30_000;
const lockConflictRetryIntervalMs = 50;
const streamPageSize = 500;

/** Options of the `waitFor*` methods of {@link AgentSessionTestClient}. */
export interface AgentSessionWaitOptions {
  /** Total milliseconds to wait. Defaults to 60,000. */
  readonly timeoutMs?: number;
}

/**
 * Typed Client calls for one agent session Flow, with waits suited to integration tests.
 *
 * RPC methods need a running Worker. The `read*` and `waitFor*` methods use `Client.getAttributes`,
 * which reads committed Attributes without a Worker, so they also work while a killed Worker is down.
 *
 * @example
 * ```ts
 * const sessions = new AgentSessionTestClient(environment.client, flow);
 * await sessions.startSession(sessionId, "send the report");
 * const interrupt = await sessions.waitForPendingInterrupt(sessionId, "send_email");
 * assert.equal(await sessions.resolveInterrupt(sessionId, interrupt.interruptId, true), true);
 * const state = await sessions.waitForCompletedTurns(sessionId, 1);
 * const snapshot = await sessions.getAgentSnapshot(sessionId);
 * ```
 */
export class AgentSessionTestClient {
  /**
   * Creates the helper.
   * @param client - Client whose Registry contains `flow`.
   * @param flow - The agent session Flow, the same object registered in the Client's Registry.
   */
  public constructor(
    /** Client used for every call. */
    public readonly client: Client,
    /** Flow whose sessions this helper drives. */
    public readonly flow: AgentSessionFlow<AgentFrameworkRunner<DeferredToolOutcome>>,
  ) {}

  /**
   * Starts a session.
   * @param sessionId - Flow ID of the new session.
   * @param initialMessage - First user message, or `null` to start idle. Defaults to `null`.
   * @param startFlowOptions - Start options, such as a `configOverride` with `stepDurability`.
   * @param sessionSettings - The session's settings, or `null` to start without settings. Defaults to `null`.
   * @returns A Promise that resolves after Dex accepted the start.
   * @throws {TypeError | RangeError} From `validateSessionSettings`, before anything is sent.
   */
  public async startSession(
    sessionId: string,
    initialMessage: string | null = null,
    startFlowOptions: StartFlowOptions = {},
    sessionSettings: SessionSettings | null = null,
  ): Promise<void> {
    await startAgentSession(this.client, this.flow, sessionId, { initialMessage, sessionSettings }, startFlowOptions);
  }

  /**
   * Calls `update_session_settings`.
   * @param sessionId - Session Flow ID.
   * @param sessionSettings - The complete new settings; `{}` clears them.
   * @returns The RPC result: `false` before the session initialized or for settings over the limit.
   */
  public updateSessionSettings(sessionId: string, sessionSettings: SessionSettings): Promise<boolean> {
    return this.client.invokeRPC(this.flow.updateSessionSettings, sessionId, { sessionSettings });
  }

  /**
   * Calls `send_user_message`.
   * @param sessionId - Session Flow ID.
   * @param text - Message text.
   * @param planMode - Whether the message starts a planning turn. Defaults to `false`.
   * @param images - Images of the message, uploaded first; none by default. The client does not check them, so a
   * test can send references that the session refuses. Since 0.5.0.
   * @returns The RPC result: `false` for blank text, for a `planMode` message when plan mode is off, or for images
   * that the session refuses.
   */
  public sendUserMessage(
    sessionId: string,
    text: string,
    planMode = false,
    images: readonly AgentImageReference[] = [],
  ): Promise<boolean> {
    return this.client.invokeRPC(this.flow.sendUserMessage, sessionId, {
      text,
      planMode,
      ...(images.length > 0 ? { images } : {}),
    });
  }

  /**
   * Calls `execute_plan`, retrying an `RpcLockConflictError` for up to 30 seconds.
   * @param sessionId - Session Flow ID.
   * @param revision - Plan revision to execute.
   * @returns The RPC result: `false` when the revision is stale, already pending, or the session is busy.
   */
  public executePlan(sessionId: string, revision: number): Promise<boolean> {
    return retryLockConflicts(() => this.client.invokeRPC(this.flow.executePlan, sessionId, { revision }));
  }

  /**
   * Calls `steer_user_message` with new text; while no turn is active, the RPC queues it.
   * @param sessionId - Session Flow ID.
   * @param text - Text of the steered message.
   * @returns The RPC result: `false` for blank text or a turn that does not accept steering.
   */
  public steerUserMessage(sessionId: string, text: string): Promise<boolean> {
    return this.client.invokeRPC(this.flow.steerUserMessage, sessionId, { messageId: null, text });
  }

  /**
   * Calls `steer_user_message` with a queued message's ID, which moves that message.
   * @param sessionId - Session Flow ID.
   * @param messageId - {@link PendingUserMessage.messageId} of a queued message.
   * @returns The RPC result: `false` when the message is no longer queued.
   * @throws {ChannelMessageNotFoundError} When the session consumed the message while the RPC ran.
   */
  public steerQueuedMessage(sessionId: string, messageId: string): Promise<boolean> {
    return this.client.invokeRPC(this.flow.steerUserMessage, sessionId, { messageId, text: null });
  }

  /**
   * Calls `delete_queued_message`.
   * @param sessionId - Session Flow ID.
   * @param messageId - {@link PendingUserMessage.messageId} of a queued message.
   * @returns The RPC result: `false` when the message is no longer queued.
   * @throws {ChannelMessageNotFoundError} When the session consumed the message while the RPC ran.
   */
  public deleteQueuedMessage(sessionId: string, messageId: string): Promise<boolean> {
    return this.client.invokeRPC(this.flow.deleteQueuedMessage, sessionId, { messageId });
  }

  /**
   * Calls `cancel_turn`, retrying an `RpcLockConflictError` for up to 30 seconds.
   * @param sessionId - Session Flow ID.
   * @param turnId - The turn to stop, or `null` for the active turn. Defaults to `null`.
   * @returns The RPC result: `false` when no turn is active, `turnId` names another turn, or the turn does not
   * accept cancellation.
   */
  public cancelTurn(sessionId: string, turnId: string | null = null): Promise<boolean> {
    return retryLockConflicts(() => this.client.invokeRPC(this.flow.cancelTurn, sessionId, { turnId }));
  }

  /**
   * Calls `resolve_interrupt`, retrying an `RpcLockConflictError` for up to 30 seconds.
   * @param sessionId - Session Flow ID.
   * @param interruptId - Interrupt to resolve.
   * @param approved - Whether the tool call may run.
   * @param rejectionMessage - Text shown to the model on rejection. Defaults to `null`.
   * @param resolverName - Display name the person who resolves declared; see
   * `ResolveInterruptInput.resolverName`. Defaults to none. Since 0.6.20.
   * @param rememberRuleKind - With `approved` `true`, also add a session rule for later calls like this one:
   * `"tool"` or `"exact_argument"`; see `ResolveInterruptInput.rememberRuleKind`. Defaults to none. Since 0.6.20.
   * @returns The RPC result: `false` when the interrupt was not pending, the resolver name was refused, or the rule
   * could not be added.
   */
  public resolveInterrupt(
    sessionId: string,
    interruptId: string,
    approved: boolean,
    rejectionMessage: string | null = null,
    resolverName?: string,
    rememberRuleKind?: string,
  ): Promise<boolean> {
    return retryLockConflicts(() =>
      this.client.invokeRPC(this.flow.resolveInterrupt, sessionId, {
        interruptId,
        approved,
        rejectionMessage,
        ...(resolverName === undefined ? {} : { resolverName }),
        ...(rememberRuleKind === undefined ? {} : { rememberRuleKind }),
      }),
    );
  }

  /**
   * Calls `set_approval_policy`, retrying an `RpcLockConflictError` for up to 30 seconds.
   *
   * @example
   * ```ts
   * assert.equal(await sessions.setApprovalPolicy(sessionId, { mode: "low_risk" }), true);
   * ```
   * @param sessionId - Session Flow ID.
   * @param change - The new mode, the rule to remove, or both; an absent field is `null`.
   * @returns The RPC result: `false` when the session offers no approval modes, the mode is not offered, the rule
   * does not exist, or both fields are `null`.
   * @since 0.6.20
   */
  public setApprovalPolicy(
    sessionId: string,
    change: { readonly mode?: string | null; readonly removeRuleId?: string | null },
  ): Promise<boolean> {
    return retryLockConflicts(() =>
      this.client.invokeRPC(this.flow.setApprovalPolicy, sessionId, {
        mode: change.mode ?? null,
        removeRuleId: change.removeRuleId ?? null,
      }),
    );
  }

  /**
   * Calls `answer_question`, retrying an `RpcLockConflictError` for up to 30 seconds.
   * @param sessionId - Session Flow ID.
   * @param interruptId - Pending `question` interrupt to answer.
   * @param answer - The answer text.
   * @param resolverName - Display name the person who answers declared; see
   * `AnswerQuestionRequest.resolverName`. Defaults to none. Since 0.6.20.
   * @returns The RPC result: `false` when the question was not pending or the answer or resolver name was refused.
   */
  public answerQuestion(sessionId: string, interruptId: string, answer: string, resolverName?: string): Promise<boolean> {
    return retryLockConflicts(() =>
      this.client.invokeRPC(this.flow.answerQuestion, sessionId, {
        interruptId,
        answer,
        ...(resolverName === undefined ? {} : { resolverName }),
      }),
    );
  }

  /**
   * Calls `get_agent_snapshot`.
   * @param sessionId - Session Flow ID.
   * @returns The snapshot.
   */
  public getAgentSnapshot(sessionId: string): Promise<AgentSnapshot> {
    return this.client.invokeRPC(this.flow.getAgentSnapshot, sessionId);
  }

  /**
   * Calls `list_agent_messages`.
   * @param sessionId - Session Flow ID.
   * @param beforeSequence - Exclusive upper bound, or `null` for the newest page.
   * @param limit - Page size, clamped by the session to 1..200.
   * @returns The page.
   */
  public listAgentMessages(
    sessionId: string,
    beforeSequence: number | null,
    limit: number,
  ): Promise<AgentMessagesPage> {
    return this.client.invokeRPC(this.flow.listAgentMessages, sessionId, { beforeSequence, limit });
  }

  /**
   * Reads the committed `AgentState` without a Worker.
   * @param sessionId - Session Flow ID.
   * @returns The state, or `undefined` before `StartAgentSession` committed.
   */
  public async readAgentState(sessionId: string): Promise<AgentState | undefined> {
    const [state] = await this.client.getAttributes(sessionId, this.flow.agentState);
    return state;
  }

  /**
   * Reads one committed tool call record without a Worker.
   * @param sessionId - Session Flow ID.
   * @param toolCallId - Tool call ID.
   * @returns The record, or `undefined` when it does not exist or its turn completed.
   */
  public async readToolCall(sessionId: string, toolCallId: string): Promise<AgentToolCallRecord | undefined> {
    const [toolCall] = await this.client.getAttributes(
      sessionId,
      this.flow.agentToolCalls.instance(toolCallId),
    );
    return toolCall;
  }

  /**
   * Reads the committed `PendingInterrupts` without a Worker.
   * @param sessionId - Session Flow ID.
   * @returns The pending interrupts, or an empty array.
   */
  public async readPendingInterrupts(sessionId: string): Promise<readonly AgentInterrupt[]> {
    const [interrupts] = await this.client.getAttributes(
      sessionId,
      this.flow.pendingInterrupts,
    );
    return interrupts ?? [];
  }

  /**
   * Polls `get_agent_snapshot` until a predicate holds; RPC failures while no Worker runs count as not ready.
   * @param sessionId - Session Flow ID.
   * @param predicate - Returns `true` for the awaited snapshot.
   * @param description - What is awaited, for the timeout error.
   * @param options - Timeout.
   * @returns The first matching snapshot.
   * @throws {Error} When the timeout passes.
   */
  public waitForAgentSnapshot(
    sessionId: string,
    predicate: (snapshot: AgentSnapshot) => boolean,
    description: string,
    options: AgentSessionWaitOptions = {},
  ): Promise<AgentSnapshot> {
    return pollUntil(
      async () => {
        const snapshot = await this.getAgentSnapshot(sessionId);
        return predicate(snapshot) ? snapshot : undefined;
      },
      { description: `${description} in session ${sessionId}`, ...options },
    );
  }

  /**
   * Polls the committed `AgentState` until a predicate holds.
   * @param sessionId - Session Flow ID.
   * @param predicate - Returns `true` for the awaited state.
   * @param description - What is awaited, for the timeout error.
   * @param options - Timeout.
   * @returns The first matching state.
   * @throws {Error} When the timeout passes.
   */
  public waitForAgentState(
    sessionId: string,
    predicate: (state: AgentState) => boolean,
    description: string,
    options: AgentSessionWaitOptions = {},
  ): Promise<AgentState> {
    return pollUntil(
      async () => {
        const state = await this.readAgentState(sessionId);
        return state !== undefined && predicate(state) ? state : undefined;
      },
      { description: `${description} in session ${sessionId}`, ...options },
    );
  }

  /**
   * Waits until the session is idle after at least `turnCount` completed or failed turns.
   * @param sessionId - Session Flow ID.
   * @param turnCount - Minimum `turnCount`.
   * @param options - Timeout.
   * @returns The idle state.
   */
  public waitForCompletedTurns(
    sessionId: string,
    turnCount: number,
    options: AgentSessionWaitOptions = {},
  ): Promise<AgentState> {
    return this.waitForAgentState(
      sessionId,
      (state) => state.status === "waiting_for_user_message" && state.turnCount >= turnCount,
      `${turnCount} finished turns`,
      options,
    );
  }

  /**
   * Polls `PendingInterrupts` until an interrupt appears.
   * @param sessionId - Session Flow ID.
   * @param toolName - Tool whose interrupt is awaited, or `undefined` for any tool.
   * @param options - Timeout.
   * @returns The first matching pending interrupt.
   */
  public waitForPendingInterrupt(
    sessionId: string,
    toolName?: string,
    options: AgentSessionWaitOptions = {},
  ): Promise<AgentInterrupt> {
    return pollUntil(
      async () =>
        (await this.readPendingInterrupts(sessionId)).find(
          (interrupt) => toolName === undefined || interrupt.toolName === toolName,
        ),
      { description: `pending interrupt for ${toolName ?? "any tool"} in session ${sessionId}`, ...options },
    );
  }

  /**
   * Polls one tool call record until a predicate holds.
   * @param sessionId - Session Flow ID.
   * @param toolCallId - Tool call ID.
   * @param predicate - Returns `true` for the awaited record.
   * @param options - Timeout.
   * @returns The first matching record.
   */
  public waitForToolCall(
    sessionId: string,
    toolCallId: string,
    predicate: (toolCall: AgentToolCallRecord) => boolean,
    options: AgentSessionWaitOptions = {},
  ): Promise<AgentToolCallRecord> {
    return pollUntil(
      async () => {
        const toolCall = await this.readToolCall(sessionId, toolCallId);
        return toolCall !== undefined && predicate(toolCall) ? toolCall : undefined;
      },
      { description: `tool call ${toolCallId} in session ${sessionId}`, ...options },
    );
  }

  /**
   * Reads every retained `AgentEvents` message, oldest first.
   * @param sessionId - Session Flow ID.
   * @returns The retained events; trimming may have removed the oldest.
   */
  public async listAgentEvents(sessionId: string): Promise<AgentEvent[]> {
    const newestFirst: AgentEvent[] = [];
    let pageToken = "";
    do {
      const page = await this.client.listStreamMessages(
        sessionId,
        this.flow.agentEvents,
        streamPageSize,
        pageToken,
      );
      newestFirst.push(...page.messages.map((message) => message.value));
      pageToken = page.nextPageToken;
    } while (pageToken !== "");
    return newestFirst.reverse();
  }
}

async function retryLockConflicts(invoke: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + lockConflictRetryTimeoutMs;
  for (;;) {
    try {
      return await invoke();
    } catch (error: unknown) {
      if (!(error instanceof RpcLockConflictError) || Date.now() >= deadline) {
        throw error;
      }
    }
    await delay(lockConflictRetryIntervalMs);
  }
}
