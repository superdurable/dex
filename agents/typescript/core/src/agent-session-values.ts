// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

/**
 * Status of an agent session, stored in the `status` field of {@link AgentState}.
 *
 * - `waiting_for_user_message`: the session is idle in `AwaitUserMessage`.
 * - `running_model`: `RunModel` makes the turn's next model call.
 * - `running_tools`: the requested tool calls run in parallel Steps, some possibly waiting for
 *   approval, and `ResumeTurn` waits for their results.
 * - `compacting_context`: `CompactContext` summarizes earlier messages before the turn's next model
 *   call. Only a session with {@link AgentSessionOptions.compaction} reaches it.
 * - `failed`: the session ended and takes no more messages. Its Flow closed failed, and
 *   {@link AgentState.lastTurnError} holds the reason.
 */
export type AgentSessionStatus =
  | "waiting_for_user_message"
  | "running_model"
  | "running_tools"
  | "compacting_context"
  | "failed";

/**
 * Kind of a turn, stored in {@link AgentState.interactionMode} when the turn starts, for the runner to choose
 * the tools it offers. Plan mode needs {@link AgentSessionOptions.planModeEnabled}; without it every turn is
 * `chat`.
 *
 * - `chat`: an ordinary turn. The runner offers every tool.
 * - `planning`: a turn that only plans. A message of the turn has `planMode`, or a `draft` plan waits for
 *   review. The runner offers only `write_todos`, and `RunModel` rejects any other call.
 * - `executing`: a turn that `execute_plan` started. The runner offers every tool.
 */
export type InteractionMode = "chat" | "planning" | "executing";

/**
 * Where an {@link AgentPlan} stands.
 *
 * - `draft`: a planning turn wrote the plan, and it waits for `execute_plan`.
 * - `active`: the plan runs, or `write_todos` wrote it outside a planning turn with a task not completed.
 * - `completed`: every task is completed.
 * - `cleared`: `write_todos` replaced the plan with no tasks.
 */
export type PlanStatus = "draft" | "active" | "completed" | "cleared";

/** Where one task of an {@link AgentPlan} stands: `pending`, `in_progress`, or `completed`. */
export type PlanTaskStatus = "pending" | "in_progress" | "completed";

/** One task of an {@link AgentPlan}. */
export interface AgentPlanTask {
  /** What the task does, as the model wrote it; never blank. Wire field: `content`. */
  readonly content: string;
  /** Where the task stands. Wire field: `status`. */
  readonly status: PlanTaskStatus;
}

/**
 * The session's plan, stored in the `AgentPlan` Attribute: a short task list the model replaces as a whole.
 *
 * `write_todos` replaces it with the next revision, and `execute_plan` names the revision the user approves.
 * Compaction never summarizes it.
 */
export interface AgentPlan {
  /**
   * Revision of the plan, starting at 1. Every `write_todos` call that succeeds adds 1, an empty list
   * included. Wire field: `revision`.
   */
  readonly revision: number;
  /** Where the plan stands. Wire field: `status`. */
  readonly status: PlanStatus;
  /** Every task in order; empty when `cleared`. Wire field: `tasks`. */
  readonly tasks: readonly AgentPlanTask[];
  /** RFC 3339 time of the last change. Wire field: `updated_at`. */
  readonly updatedAt: string;
}

/**
 * Input of the `execute_plan` RPC.
 *
 * @example
 * ```ts
 * const snapshot = await client.invokeRPC(flow.getAgentSnapshot, sessionId);
 * if (snapshot.plan?.status === "draft") {
 *   await client.invokeRPC(flow.executePlan, sessionId, { revision: snapshot.plan.revision });
 * }
 * ```
 */
export interface ExecutePlanRequest {
  /**
   * {@link AgentPlan.revision} the user reviewed. A stale revision is refused, so the session never runs a
   * plan the user did not see. Wire field: `revision`.
   */
  readonly revision: number;
}

/**
 * One approved plan execution, published to the `PlanExecutions` ChannelMap instance named by the revision
 * and held in the `PendingPlanExecution` Attribute until `AwaitUserMessage` starts its `executing` turn.
 */
export interface PlanExecutionRequest {
  /** The approved {@link AgentPlan.revision}. Wire field: `revision`. */
  readonly revision: number;
}

/**
 * A session's settings: one JSON object that the application chooses, such as `{ model: "gpt-5-mini" }`.
 *
 * Set them in {@link AgentSessionStartInput.sessionSettings} and replace them with the
 * `update_session_settings` RPC. A runner reads the settings of the running turn from
 * `AgentTurnContext.sessionSettings`; a built-in loop agent maps them to a model client with
 * `AgentDefinition.resolveModel`. Keys keep their spelling on the wire; nothing is converted to snake_case.
 *
 * Settings are stored in the session and returned by `get_agent_snapshot`, so never put a secret in them. Put a
 * reference, such as a credential name, that the Worker resolves. Their compact JSON text must fit in
 * `MAX_SESSION_SETTINGS_BYTES`; see `validateSessionSettings`.
 */
export type SessionSettings = Readonly<Record<string, unknown>>;

/**
 * Points to one image in a media store by the SHA-256 of its bytes.
 *
 * Session state never holds image bytes. A caller uploads the image with `MediaStore.putImage` first and puts the
 * returned reference in {@link AgentUserMessage.images} or `ToolExecutionResult.images`. A runner reads the bytes back
 * with `MediaStore.getImage` or `loadImages` when it builds model input.
 *
 * The store keys every object by its content, so uploading the same bytes twice returns the same reference, and
 * reading a reference always returns the bytes it was made from. `validateImageReference` checks the fields.
 *
 * @example
 * ```ts
 * const reference = await mediaStore.putImage(await readFile("chart.png"));
 * await sessions.sendUserMessage("session-42", "What does this chart show?", { images: [reference] });
 * ```
 * @since 0.5.0
 */
export interface AgentImageReference {
  /** Always `"image"`. Wire field: `type`; a missing value reads as `"image"`. */
  readonly type: "image";
  /**
   * Where the store keeps the bytes, ending in `/sha256/<sha256>`, such as `"s3://media/agents/sha256/<sha256>"`.
   * Wire field: `uri`.
   */
  readonly uri: string;
  /**
   * `"image/png"`, `"image/jpeg"`, `"image/gif"`, or `"image/webp"`, detected from the bytes. Wire field: `mime_type`.
   */
  readonly mimeType: string;
  /** SHA-256 of the bytes as 64 lowercase hex digits. Wire field: `sha256`. */
  readonly sha256: string;
  /** Size of the bytes, from 1 to `maxImageBytes`. Wire field: `size_bytes`. */
  readonly sizeBytes: number;
}

/**
 * Input of the `StartAgentSession` Step, passed to `Client.startFlow`.
 *
 * @example
 * ```ts
 * await client.startFlow(flow, "session-42", {
 *   initialMessage: "Summarize my inbox",
 *   sessionSettings: { model: "gpt-5-mini" },
 * });
 * ```
 */
export interface AgentSessionStartInput {
  /**
   * First user message, or `null` to start idle in `AwaitUserMessage`.
   * Blank text is treated as `null`. Wire field: `initial_message`.
   */
  readonly initialMessage: string | null;
  /**
   * The session's {@link SessionSettings}, which every turn's `AgentTurnContext.sessionSettings` carries until
   * `update_session_settings` replaces them. Absent or `null` starts without settings. Settings that the session
   * refuses, because they are not a JSON object or are too large, fail the session at once with no retry; check
   * them first with `validateSessionSettings`. Never put a secret in them: `get_agent_snapshot` and the browser
   * snapshot JSON return them. Start sessions with settings only after every Worker of the Flow type runs
   * dex-agents 0.2.0, because a 0.1.0 Worker drops them. Wire field: `session_settings`.
   */
  readonly sessionSettings?: SessionSettings | null;
  /**
   * Where the program that started the session ran, as string keys and values, such as a host name and a workspace
   * path. Absent or `null` records nothing. The session never reads it: it stays in the Flow's start input, so a run
   * shows the environment that started it. The Dex Agents CLI records its host, user, configuration file, and
   * workspace here. Never put a secret in it. Workers before dex-agents 0.5.0 ignore it. Wire field:
   * `start_environment`.
   *
   * @since 0.5.0
   */
  readonly startEnvironment?: Readonly<Record<string, string>> | null;
}

/** Small durable summary of an agent session, stored in the `AgentState` Attribute. */
export interface AgentState {
  /** Current session status. Wire field: `status`. */
  readonly status: AgentSessionStatus;
  /** Number of completed or failed turns. Wire field: `turn_count`. */
  readonly turnCount: number;
  /** ID of the running turn, `turn-<n>`, or `null` when idle. Wire field: `active_turn_id`. */
  readonly activeTurnId: string | null;
  /** Sequence assigned to the next stored message; starts at 1. Wire field: `next_message_sequence`. */
  readonly nextMessageSequence: number;
  /**
   * Error text of the most recent failed turn, or `null`. With status `failed`, the reason the session ended.
   * Wire field: `last_turn_error`.
   */
  readonly lastTurnError: string | null;
  /**
   * Kind of the active turn, or of the last turn between turns; the session sets it when a turn starts.
   * Wire field: `interaction_mode`, `chat` by default.
   *
   * Like every field plans added, a decoded value omits it at its default, so a value of a session that
   * uses no plans has its 0.1.0 shape, and code that compares whole values keeps working; the wire always
   * carries it. Treat `undefined` as `chat`.
   */
  readonly interactionMode?: InteractionMode;
  /**
   * Whether `steer_user_message` and `cancel_turn` may end the active turn. A Worker that applies them sets it
   * when a turn starts and clears it when the turn ends. An earlier Worker drops it whenever it writes
   * `AgentState`, so the RPCs refuse a turn that such a Worker started or advanced. Wire field:
   * `accepts_turn_control`. The decoder sets it only when it is `true`, so `undefined` means `false` and an idle
   * state keeps its 0.1.0 shape.
   */
  readonly acceptsTurnControl?: boolean;
  /**
   * The approval modes, besides `"ask"`, that the Worker's {@link AgentSessionOptions.approvalModes} provider offers,
   * in the provider's order.
   *
   * The session writes them when it starts and when each turn starts. The list is absent when the Worker has no
   * provider, or before a Worker that has one first wrote `AgentState`; a UI then offers no mode control. Pass one of
   * the modes, or `"ask"`, to `set_approval_policy`.
   *
   * Wire field: `approval_modes`, omitted when empty; a decoded state omits it then. A Worker before 0.6.20 ignores
   * it, and drops it when it writes `AgentState`.
   * @since 0.6.20
   */
  readonly approvalModes?: readonly ApprovalModeDescriptor[];
}

/**
 * One approval mode that a session offers, for the people who pick it.
 *
 * An {@link ApprovalModeProvider} returns these from `modes()`. The session copies them into
 * {@link AgentState.approvalModes}, so Dex Web and terminals show the modes the Worker offers. `"ask"` is always
 * offered and never listed.
 *
 * @example
 * ```ts
 * const descriptor: ApprovalModeDescriptor = {
 *   mode: "low_risk",
 *   label: "Accept edits",
 *   description: "Approves file edits inside the workspace.",
 * };
 * ```
 * @since 0.6.20
 */
export interface ApprovalModeDescriptor {
  /**
   * The mode ID that `set_approval_policy` takes and {@link AgentApprovalPolicy.mode} stores, such as `"low_risk"`.
   * It is lowercase letters, digits, and underscores, starts with a letter, and has at most 64 characters; see
   * {@link isValidApprovalMode}. It is stored with sessions, so keep it stable and change {@link label} instead.
   * Wire field: `mode`.
   */
  readonly mode: string;
  /** The short name a UI shows, such as `"Accept edits"`. Wire field: `label`. */
  readonly label: string;
  /**
   * One sentence on what the mode approves. Wire field: `description`, `""` when absent; a decoded descriptor always
   * carries it.
   */
  readonly description?: string;
}

/**
 * Which session rule or approval mode approved a tool call without asking a person.
 *
 * The session stores it in {@link AgentToolCall.autoApproval} and in the `tool_call_auto_approved` event.
 *
 * @since 0.6.20
 */
export interface AgentAutoApproval {
  /**
   * `"rule"` when a session rule approved the call, or `"mode"` when the session's approval mode did. Read any
   * other text as an approval whose source this reader does not know. Wire field: `source`.
   */
  readonly source: string;
  /**
   * {@link AgentApprovalRule.ruleId} of the rule, for `"rule"`. Wire field: `rule_id`, omitted when absent; `null`
   * reads as absent.
   */
  readonly ruleId?: string;
  /** The approval mode, for `"mode"`. Wire field: `mode`, omitted when absent; `null` reads as absent. */
  readonly mode?: string;
  /**
   * Text from the {@link ApprovalModeProvider} on why the mode approved the call. Wire field: `reason`, omitted when
   * absent; `null` reads as absent.
   */
  readonly reason?: string;
}

/**
 * A session rule that approves later calls of one tool without asking.
 *
 * A person adds a rule when they approve a call with {@link ResolveInterruptInput.rememberRuleKind}. The session
 * keeps its rules in {@link AgentApprovalPolicy.rules} until the session ends or a person removes one with
 * `set_approval_policy`. A fork copies them.
 *
 * @since 0.6.20
 */
export interface AgentApprovalRule {
  /** `"rule-<n>"`, assigned by the session. Wire field: `rule_id`. */
  readonly ruleId: string;
  /**
   * `"tool"` approves every call of {@link toolName}. `"exact_argument"` approves a call of {@link toolName} whose
   * {@link ToolPolicy.approvalRuleArgument} argument is the string {@link argumentValue}. A Worker never applies a
   * kind it does not know, so such a rule approves nothing there. Wire field: `kind`.
   */
  readonly kind: string;
  /** The tool the rule approves. Wire field: `tool_name`. */
  readonly toolName: string;
  /**
   * The exact argument value, for `"exact_argument"`. Wire field: `argument_value`, omitted when absent; `null`
   * reads as absent.
   */
  readonly argumentValue?: string;
  /**
   * {@link ResolveInterruptInput.resolverName} of the person who added the rule. The person chose it: it is not an
   * authenticated identity. Wire field: `created_by`, omitted when absent; `null` reads as absent.
   */
  readonly createdBy?: string;
  /** RFC 3339 UTC time the rule was added. Wire field: `created_at`, `""` when missing. */
  readonly createdAt: string;
}

/**
 * One session's approval mode and approval rules, stored in the `ApprovalPolicy` Attribute.
 *
 * `set_approval_policy` and `resolve_interrupt` with {@link ResolveInterruptInput.rememberRuleKind} change it. While
 * the Attribute is unset, the session uses its provider's default mode and has no rules, and
 * {@link AgentSnapshot.approvalPolicy} is `null`.
 *
 * @since 0.6.20
 */
export interface AgentApprovalPolicy {
  /**
   * The layout version, {@link approvalPolicyVersion}. A Worker that reads a version it does not know asks a person
   * for every call, as in mode `"ask"`. Wire field: `version`, `1` when missing.
   */
  readonly version: number;
  /**
   * The session's approval mode: `"ask"` or a mode the provider offers. A stored mode the provider no longer offers
   * counts as `"ask"`. Wire field: `mode`, `"ask"` when missing.
   */
  readonly mode: string;
  /** The session's approval rules, oldest first. Wire field: `rules`. */
  readonly rules: readonly AgentApprovalRule[];
  /** The `n` of the next rule's `"rule-<n>"`. Wire field: `next_rule_number`, `1` when missing. */
  readonly nextRuleNumber: number;
}

/**
 * Input of the `set_approval_policy` RPC: a new approval mode, a rule to remove, or both.
 *
 * @example
 * ```ts
 * await client.invokeRPC(flow.setApprovalPolicy, sessionId, { mode: "low_risk", removeRuleId: null });
 * ```
 * @since 0.6.20
 */
export interface SetApprovalPolicyRequest {
  /**
   * The new approval mode: `"ask"` or a mode in {@link AgentState.approvalModes}. `null` or absent keeps the mode.
   * Wire field: `mode`, `null` when absent.
   */
  readonly mode?: string | null;
  /**
   * {@link AgentApprovalRule.ruleId} of a rule to remove, or `null` or absent for none. Wire field:
   * `remove_rule_id`, `null` when absent.
   */
  readonly removeRuleId?: string | null;
}

/** Author of one stored agent message. */
export type AgentMessageRole = "user" | "assistant" | "tool";

/**
 * Framework-neutral projection of one framework message, produced by an {@link AgentFrameworkRunner}.
 *
 * The session stores it as an {@link AgentMessage} after adding a sequence, turn ID, and time.
 * Only `frameworkItem` is replayed to the framework; the other fields are display projections.
 */
export interface FrameworkMessage {
  /** Author of the message. */
  readonly role: AgentMessageRole;
  /** Display text, or `null` for a message without text, such as a bare tool call. */
  readonly text: string | null;
  /** Tool call ID for a tool call or tool result message, otherwise `null`. */
  readonly toolCallId: string | null;
  /** Tool name for a tool call or tool result message, otherwise `null`. */
  readonly toolName: string | null;
  /** Tool call arguments as JSON text, otherwise `null`. */
  readonly toolArguments: string | null;
  /** Tool result text, otherwise `null`. */
  readonly toolOutput: string | null;
  /** Framework-native JSON for this message; the session replays it to the framework unchanged. */
  readonly frameworkItem: string;
  /**
   * Images of the message, for display, such as those of a tool result from {@link AgentToolCall.images}. The
   * session sets the images of a user message itself, from {@link AgentUserMessage.images}. The session checks them
   * with `validateImageReferences` before it stores the message; invalid ones fail the calling Step. Wire field:
   * `images`; a decoded message omits it when there are none.
   * @since 0.5.0
   */
  readonly images?: readonly AgentImageReference[];
}

/**
 * Known values of {@link AgentMessage.origin}: why the session wrote a `user` message itself.
 *
 * - `plan_execution`: `execute_plan` started the turn with the text of `buildPlanExecutionMessage`.
 * - `turn_failure_note`: `RecordTurnFailure` told the model which tool calls of the failed turn ran.
 * - `turn_steered_note`: `steer_user_message` ended the turn, and the note lists the tool calls that ran.
 * - `turn_cancelled_note`: `cancel_turn` ended the turn, and the note lists the tool calls that ran.
 *
 * A later release may add values. Show a message with a value you do not know as a note from the session, never
 * as text the user typed.
 * @since 0.6.0
 */
export type AgentMessageOrigin = "plan_execution" | "turn_failure_note" | "turn_steered_note" | "turn_cancelled_note";

/** One message stored in the `AgentMessages` AttributeMap under its zero-padded sequence. */
export interface AgentMessage extends FrameworkMessage {
  /** Monotonic session-wide sequence, starting at 1. Wire field: `sequence`. */
  readonly sequence: number;
  /** Turn that produced the message. Wire field: `turn_id`. */
  readonly turnId: string;
  /** RFC 3339 time at which the session stored the message. Wire field: `created_at`. */
  readonly createdAt: string;
  /**
   * Why the session wrote this `user` message itself, usually an {@link AgentMessageOrigin}. It is absent on a
   * message that a user or the start input sent, on `assistant` and `tool` messages, and on every message stored
   * before 0.6.0.
   *
   * Show a message that has an origin as a session note, not as text the user typed. Only the session sets it:
   * `send_user_message` and a runner's messages cannot. The decoder keeps a value it does not know, so a client of
   * an earlier release still tells such a message apart. A Worker before 0.6.0 ignores the field, and drops it when
   * it moves the message into an archive chunk. Wire field: `origin`, `null` when absent; a decoded message omits it
   * then.
   *
   * @example
   * ```ts
   * const page = await client.invokeRPC(flow.listAgentMessages, sessionId, { beforeSequence: null, limit: 50 });
   * for (const message of page.messages) {
   *   if (message.origin === "plan_execution") {
   *     console.log("Running the approved plan");
   *   } else if (message.origin === undefined && message.role === "user") {
   *     console.log(`> ${message.text ?? ""}`);
   *   }
   * }
   * ```
   * @since 0.6.0
   */
  readonly origin?: AgentMessageOrigin | (string & {});
  /**
   * The display name that the sender of this `user` message declared, from {@link AgentUserMessage.senderName}. The
   * sender chose it; it is not an authenticated identity. `text` holds the message without the name, and the model saw
   * it as `"<senderName>: <text>"`. It is absent on every other message. Wire field: `sender_name`, omitted when
   * absent; `null` reads as absent.
   * @since 0.6.2
   */
  readonly senderName?: string;
}

/**
 * Side-effect class of a tool, which decides where and how often the session runs it.
 *
 * - `read`: runs in `CallTool`, up to 3 attempts; no approval by default.
 * - `idempotent_write`: runs in `CallTool`, up to 3 attempts with one idempotency key; when they run
 *   out, the session records `outcome_unknown`.
 * - `non_idempotent_write`: runs once in `CallSingleAttemptTool`; a crash records `outcome_unknown`.
 * - `unclassified`: treated like `non_idempotent_write`; the default for tools without a policy.
 */
export type ToolEffect = "read" | "idempotent_write" | "non_idempotent_write" | "unclassified";

/**
 * Status of one deferred tool call record, as a runner sees it.
 *
 * `awaiting_approval` and `approved` are open. The other statuses are final: the session
 * never runs a call whose record is final, and the runner reports the result to the model.
 * `failed` means the tool threw {@link ToolExecutionError}, a `read` call ended without a result after
 * its attempts ran out, or the tool did not run (its error starts with {@link toolCallNotRunErrorPrefix}).
 * `outcome_unknown` means a write's tool Step ended without a result, through a Worker crash, a timeout,
 * or another error after its attempts ran out.
 *
 * The set of final statuses never grows, so an exhaustive mapping of final statuses stays complete.
 * A stored record can also hold an {@link AgentToolCallWaitingStatus}; runners never see one.
 */
export type AgentToolCallStatus =
  | "awaiting_approval"
  | "approved"
  | "rejected"
  | "succeeded"
  | "failed"
  | "outcome_unknown";

/**
 * Non-final status of a stored record while a session Step waits on the call's behalf.
 *
 * - `awaiting_answer`: `AwaitQuestionAnswer` waits for `answer_question`. The call is an `ask_user`
 *   call, or a tool call whose tool returned {@link ToolInputRequested}.
 * - `waiting_for_timer`: `AwaitTimer` waits until {@link AgentToolCallRecord.waitUntil} for a
 *   `durable_wait` call.
 * - `waiting_for_task`: the tool returned {@link ToolTaskStarted}, and `PollToolTask` polls the task in
 *   {@link AgentToolCallRecord.taskId} every {@link AgentToolCallRecord.taskPollIntervalSeconds}.
 *
 * These statuses appear in {@link AgentSnapshot.toolCalls} and in records read with
 * `Client.getAttributes`. A runner never receives a record with one of them: `RunModel` runs only after
 * every record of the turn is final, and a tool Step runs only an `approved` record.
 */
export type AgentToolCallWaitingStatus = "awaiting_answer" | "waiting_for_timer" | "waiting_for_task";

/** Status of a stored tool call record: an {@link AgentToolCallStatus} or an {@link AgentToolCallWaitingStatus}. */
export type AgentToolCallRecordStatus = AgentToolCallStatus | AgentToolCallWaitingStatus;

/**
 * How a question that a tool or its task asked was resolved.
 *
 * - `answered`: the user answered with `answer_question`.
 * - `declined`: the user declined with `resolve_interrupt` and `approved` `false`.
 * - `deadline_passed`: `interruptDeadlineMs` passed first.
 *
 * A tool's own question is only ever answered: a decline or a passed deadline ends the call with
 * `rejected`. A question that a started task asked through {@link AgentFrameworkRunner.pollToolTask}
 * goes back to the task in every case, so the task, not the session, decides what a decline means.
 */
export type QuestionResolution = "answered" | "declined" | "deadline_passed";

/**
 * How one question that a tool asked by returning {@link ToolInputRequested} was resolved.
 *
 * `AwaitQuestionAnswer` appends one to the call's `inputAnswers` when the user answers. The tool then
 * runs again and receives every answer in {@link DeferredToolExecution.inputAnswers}. For a question that
 * a started task asked, it also appends one when the user declines or the deadline passes, and
 * `PollToolTask` hands it to the task as {@link ToolTaskPoll.pendingAnswer}.
 */
export interface QuestionAnswer {
  /** Interrupt ID of the resolved question, `<toolCallId>-input-<n>`. Wire field: `interrupt_id`. */
  readonly interruptId: string;
  /** Question text the tool asked. Wire field: `question`. */
  readonly question: string;
  /**
   * The user's answer, exactly as sent to `answer_question`. For a declined question, the user's rejection
   * message or {@link defaultQuestionDeclinedToolResult}; for a passed deadline, {@link questionDeadlinePassed}.
   * Wire field: `answer`.
   */
  readonly answer: string;
  /**
   * How the question was resolved; `answered` when absent, the only resolution of a tool's own question.
   * Answers the session reads always carry it; it is optional so that code that builds answers by hand keeps
   * compiling. Wire field: `resolution`.
   */
  readonly resolution?: QuestionResolution;
}

/** Durable record of one deferred tool call, as a runner sees it; stored in `AgentToolCalls` under its tool call ID. */
export interface AgentToolCall {
  /** Framework tool call ID; non-empty and slash-free. Wire field: `tool_call_id`. */
  readonly toolCallId: string;
  /** Turn that deferred the call. Wire field: `turn_id`. */
  readonly turnId: string;
  /** Tool name. Wire field: `tool_name`. */
  readonly toolName: string;
  /** Tool arguments as JSON text. Wire field: `arguments`. */
  readonly arguments: string;
  /** Effect that selected the tool Step. Wire field: `effect`. */
  readonly effect: ToolEffect;
  /** Whether the call waited for `resolve_interrupt`. Wire field: `requires_approval`. */
  readonly requiresApproval: boolean;
  /** Current status. Wire field: `status`. */
  readonly status: AgentToolCallStatus;
  /** Tool output text after `succeeded`, otherwise `null`. Wire field: `output`. */
  readonly output: string | null;
  /**
   * The `ToolExecutionError` message, or the failed Step's recovery detail, after `failed` or
   * `outcome_unknown`; otherwise `null`. Wire field: `error`. A tool Step that failed before the tool
   * ran records `failed` with {@link toolCallNotRunErrorPrefix}, `": "`, and the recovery detail.
   */
  readonly error: string | null;
  /** Rejection text after `rejected`, otherwise `null`. Wire field: `rejection_message`. */
  readonly rejectionMessage: string | null;
  /**
   * Zero-based order in which the turn deferred the call; approved calls run in this order.
   * It extends the planned contract, as in the Python core. Wire field: `deferral_order`.
   */
  readonly deferralOrder: number;
  /**
   * {@link DeferredToolCall.toolSourceReference}: opaque text the tool's source stored with the call,
   * absent when it stored none. Wire field: `tool_source_reference`, `null` when absent.
   */
  readonly toolSourceReference?: string;
  /**
   * W3C `traceparent` of the activation root that the call's `execute_tool` spans join; absent when
   * none recorded. The session sets it when `RunModel` defers the call and again when an approval
   * starts a new activation, so parallel activations never swap tool spans. Wire field:
   * `trace_context`, `null` when absent.
   */
  readonly traceContext?: string;
  /**
   * RFC 3339 time at which a `durable_wait` call's Timer ends, otherwise `null`. Wire field: `wait_until`.
   *
   * Records the session reads always carry this field. It is optional only so that code that builds
   * records by hand, such as a unit test, keeps compiling.
   */
  readonly waitUntil?: string | null;
  /**
   * Opaque text from the tool's last {@link ToolInputRequested}, returned to the tool when it runs
   * again after the answer. For a call waiting for a task, the continuation of the task's last question
   * until the next poll, and then what the last {@link ToolTaskPending} returned. `null` when there is none.
   * Wire field: `input_continuation`. Optional for the same reason as {@link waitUntil}.
   */
  readonly inputContinuation?: string | null;
  /**
   * Answers to the questions the tool asked through {@link ToolInputRequested}, oldest first; empty
   * for other calls. Wire field: `input_answers`. Optional for the same reason as {@link waitUntil}.
   */
  readonly inputAnswers?: readonly QuestionAnswer[];
  /**
   * Question text of the tool's pending {@link ToolInputRequested} while the record is
   * `awaiting_answer`, otherwise `null`. It is `null` for an `ask_user` call, whose question is in
   * {@link arguments}. `AwaitQuestionAnswer` raises the question interrupt from it under the
   * `PendingInterrupts` lock. Wire field: `input_question`. Optional for the same reason as
   * {@link waitUntil}.
   */
  readonly inputQuestion?: string | null;
  /**
   * Choices of that pending {@link ToolInputRequested}; empty for a free-text question or when no tool
   * question is pending. Wire field: `input_choices`. Optional for the same reason as {@link waitUntil}.
   */
  readonly inputChoices?: readonly string[];
  /**
   * Whether that pending {@link ToolInputRequested} accepts free text; `true` when no tool question is
   * pending. Wire field: `input_allows_free_text`. Optional for the same reason as {@link waitUntil}.
   */
  readonly inputAllowsFreeText?: boolean;
  /**
   * Why steering or `cancel_turn` abandoned the call before it started, on a `rejected` record;
   * otherwise `null`. Wire field: `cancellation_reason`. Optional for the same reason as
   * {@link waitUntil}.
   */
  readonly cancellationReason?: ToolCallCancellationReason | null;
  /**
   * The remote task ID from the tool's {@link ToolTaskStarted}, or `null` for a call that started no
   * task. It stays on the record after the task finishes. Wire field: `task_id`. Optional for the same
   * reason as {@link waitUntil}.
   */
  readonly taskId?: string | null;
  /**
   * Whole seconds `PollToolTask` waits before the next poll, at least 1, from {@link ToolTaskStarted} or
   * the last {@link ToolTaskPending}; `null` for a call that started no task. Wire field:
   * `task_poll_interval_seconds`. Optional for the same reason as {@link waitUntil}.
   */
  readonly taskPollIntervalSeconds?: number | null;
  /**
   * Whether the last entry of {@link inputAnswers}, the resolution of the task's last question, has not
   * reached the task yet. `AwaitQuestionAnswer` sets it, `PollToolTask` then polls at once and hands that
   * entry to the runner, and the poll's commit clears it. Wire field: `task_answer_pending`. Optional for
   * the same reason as {@link waitUntil}.
   */
  readonly taskAnswerPending?: boolean;
  /**
   * Whether the call is a write that runs in the model's order after the turn's earlier ordered writes,
   * from {@link DeferredToolCall.ordered}; `false` for every other call. Wire field: `ordered_write`. A
   * missing value means `false`.
   * @since 0.4.0
   */
  readonly orderedWrite?: boolean;
  /**
   * Whether the call waits for an earlier ordered write of its turn. No Step runs it yet, and its approval
   * is not raised yet. `RunModel` starts it once every earlier call is final and every earlier ordered
   * write succeeded; otherwise `RunModel` records it `failed` with {@link skipped} set. `ResumeTurn` does
   * not wait for it. Wire field: `write_queued`. A missing value means `false`.
   * @since 0.4.0
   */
  readonly writeQueued?: boolean;
  /**
   * Whether write ordering skipped the call because an earlier ordered write of the turn failed, was
   * rejected, or ended `outcome_unknown`. The record is `failed`, and its `error` starts with
   * {@link toolCallNotRunErrorPrefix}, so a reader that does not know this field still sees that the tool
   * did not run. Wire field: `skipped`. A missing value means `false`.
   * @since 0.4.0
   */
  readonly skipped?: boolean;
  /**
   * Size in bytes of the full output when {@link output} holds a truncated copy, from
   * {@link ToolExecutionResult.truncatedOutputBytes}; otherwise `null`. Wire field:
   * `truncated_output_bytes`. A missing value means `null`.
   * @since 0.4.0
   */
  readonly truncatedOutputBytes?: number | null;
  /**
   * Images the tool returned with {@link output} after `succeeded`, from `ToolExecutionResult.images`; none for every
   * other call. Wire field: `images`; a decoded record omits it when there are none.
   * @since 0.5.0
   */
  readonly images?: readonly AgentImageReference[];
  /**
   * Opaque text from {@link ToolExecutionResult.runnerToolState} after `succeeded`, which only the runner reads;
   * otherwise `null`. The session never shows it to the model, in the browser snapshot, or in trace attributes. A
   * record written before 0.5.0 has none, and a Worker before 0.5.0 ignores it. Wire field: `runner_tool_state`.
   * A missing value means `null`.
   * @since 0.5.0
   */
  readonly runnerToolState?: string | null;
  /**
   * What the call acts on and does, from {@link DeferredToolCall.approvalDisplay}, for a call that needs approval;
   * otherwise absent. The session copies it into the call's {@link AgentInterrupt.display} when it raises the
   * approval, which for a queued ordered write happens later. Wire field: `approval_display`, `null` when there is
   * none; a decoded record omits it then. A Worker before 0.6.0 ignores it, and drops it when it rewrites the record.
   * @since 0.6.0
   */
  readonly approvalDisplay?: AgentInterruptDisplay | null;
  /**
   * Whether the last attempt of the call's tool Step failed by throwing an error, on an `outcome_unknown` record;
   * `false` for every other record.
   *
   * The tool, its runner, or its tool source threw an error that is neither a `ToolExecutionError` nor a
   * `ToolOutcomeUnknownError`, such as an HTTP client's error for a 400 response. A write records `outcome_unknown`
   * for such an error, and {@link error} holds the message that the Worker reported. Dex ending the attempt without
   * an answer, such as for a lost Worker or a passed time limit, leaves it `false`; {@link error} then holds Dex's
   * text. {@link describeToolCallOutcome} shows the model the thrown message only when it is `true`.
   *
   * Wire field: `tool_step_threw`. Encoding omits it when it is `false`, and a missing value means `false`. A Worker
   * before 0.6.18 ignores it, and drops it when it rewrites the record.
   * @since 0.6.18
   */
  readonly toolStepThrew?: boolean;
  /**
   * The display name that the person who decided the record's outcome declared, from
   * {@link ResolveInterruptInput.resolverName} or {@link AnswerQuestionRequest.resolverName}.
   *
   * It names who approved or rejected the call's approval, answered its `ask_user` question, or declined its
   * question. Answering a tool's own question keeps the approver's name. It is absent when that person declared no
   * name, after a passed deadline, after a cancellation, and for a call that no person resolved. The person chose
   * it: it is not an authenticated identity, so do not base a permission on it.
   *
   * Wire field: `resolver_name`, omitted when absent; `null` reads as absent. A Worker before 0.6.20 ignores it,
   * and drops it when it rewrites the record.
   * @since 0.6.20
   */
  readonly resolverName?: string;
  /**
   * {@link ToolPolicy.autoApprovalTag} of the call's policy, for a call that needs approval; otherwise absent. The
   * session reads it when it decides the call's approval, which for a queued ordered write happens later. Wire field:
   * `auto_approval_tag`, omitted when absent; `null` reads as absent.
   * @since 0.6.20
   */
  readonly autoApprovalTag?: string;
  /**
   * {@link ToolPolicy.approvalRuleArgument} of the call's policy, for a call that needs approval; otherwise absent.
   * Wire field: `approval_rule_argument`, omitted when absent; `null` reads as absent.
   * @since 0.6.20
   */
  readonly approvalRuleArgument?: string;
  /**
   * Which session rule or approval mode approved the call without asking a person, or absent.
   *
   * A call with it keeps {@link requiresApproval} `true`, has status `approved` or later, and never had an
   * interrupt. Wire field: `auto_approval`, omitted when absent; `null` reads as absent. A Worker before 0.6.20
   * ignores it, and drops it when it rewrites the record.
   * @since 0.6.20
   */
  readonly autoApproval?: AgentAutoApproval;
}

/**
 * Why steering or cancellation abandoned a tool call before it started.
 *
 * - `steered`: `steer_user_message` superseded the turn.
 * - `turn_cancelled`: `cancel_turn` stopped the turn.
 *
 * A `rejected` record carries one in {@link AgentToolCall.cancellationReason}; its `rejectionMessage` is
 * {@link toolCallCancelledBySteeringResult} or {@link toolCallCancelledByTurnCancellationResult}.
 */
export type ToolCallCancellationReason = "steered" | "turn_cancelled";

/**
 * A stored tool call record, as `get_agent_snapshot` and `Client.getAttributes` return it.
 *
 * It is an {@link AgentToolCall} whose status may also be an {@link AgentToolCallWaitingStatus}, and
 * whose fields added in 0.2.0 are always present.
 */
export interface AgentToolCallRecord
  extends Omit<
    AgentToolCall,
    | "status"
    | "waitUntil"
    | "inputContinuation"
    | "inputAnswers"
    | "inputQuestion"
    | "inputChoices"
    | "inputAllowsFreeText"
    | "cancellationReason"
    | "taskId"
    | "taskPollIntervalSeconds"
    | "taskAnswerPending"
  > {
  /** Current status. Wire field: `status`. */
  readonly status: AgentToolCallRecordStatus;
  /** See {@link AgentToolCall.waitUntil}. Wire field: `wait_until`. */
  readonly waitUntil: string | null;
  /** See {@link AgentToolCall.inputContinuation}. Wire field: `input_continuation`. */
  readonly inputContinuation: string | null;
  /** See {@link AgentToolCall.inputAnswers}. Wire field: `input_answers`. */
  readonly inputAnswers: readonly QuestionAnswer[];
  /** See {@link AgentToolCall.inputQuestion}. Wire field: `input_question`. */
  readonly inputQuestion: string | null;
  /** See {@link AgentToolCall.inputChoices}. Wire field: `input_choices`. */
  readonly inputChoices: readonly string[];
  /** See {@link AgentToolCall.inputAllowsFreeText}. Wire field: `input_allows_free_text`. */
  readonly inputAllowsFreeText: boolean;
  /**
   * See {@link AgentToolCall.cancellationReason}. Wire field: `cancellation_reason`. Records the session reads
   * always carry it; it is optional so that code that builds records by hand keeps compiling.
   */
  readonly cancellationReason?: ToolCallCancellationReason | null;
  /**
   * See {@link AgentToolCall.taskId}. Wire field: `task_id`. Records the session reads always carry it; it is
   * optional so that code that builds records by hand keeps compiling, and a missing value means `null`.
   */
  readonly taskId?: string | null;
  /**
   * See {@link AgentToolCall.taskPollIntervalSeconds}. Wire field: `task_poll_interval_seconds`. Optional for
   * the same reason as {@link taskId}; a missing value means `null`.
   */
  readonly taskPollIntervalSeconds?: number | null;
  /**
   * See {@link AgentToolCall.taskAnswerPending}. Wire field: `task_answer_pending`. Optional for the same
   * reason as {@link taskId}; a missing value means `false`.
   */
  readonly taskAnswerPending?: boolean;
}

/**
 * Kind of one {@link AgentInterrupt}.
 *
 * - `tool_approval`: a tool call waits for approval. Answer it with `resolve_interrupt`.
 * - `question`: the model, through `ask_user`, or a tool, through {@link ToolInputRequested}, asked the
 *   user a question. Answer it with `answer_question`, or decline it with `resolve_interrupt` and
 *   `approved` `false`.
 */
export type AgentInterruptKind = "tool_approval" | "question";

/**
 * What one tool approval acts on and what the call does, for the person who decides.
 *
 * The tool's source builds it from the call's concrete arguments and returns it in
 * {@link DeferredToolCall.approvalDisplay}; the session stores it in {@link AgentInterrupt.display}. An approval UI
 * shows {@link target} and {@link summary} above the arguments, and {@link preview} when it is set. When an
 * interrupt has no display, show the concrete arguments only and do not guess the call's effect from its name or
 * description.
 *
 * The text describes the request, not its result: it never says how often the call runs or what it achieves,
 * because a retried write may run again and a provider may refuse it. Its text comes from the call's arguments, which
 * the session stores in full as before. As best-effort hygiene, a source shows the value of a credential-like
 * argument, such as `api_key`, `clientSecret`, or `credentials`, as `<redacted>` (see {@link isCredentialLikeName}),
 * and replaces common credential shapes in text it shows (see {@link redactInlineCredentials}). This is not a
 * security boundary: a credential in another form can still appear. The session cuts a target over {@link maxApprovalTargetBytes} and a summary
 * over {@link maxApprovalSummaryBytes}, ending them with `…`, and drops a preview over
 * {@link maxApprovalPreviewBytes}, so a display adds little to the records that hold it.
 *
 * @example
 * ```ts
 * const display: AgentInterruptDisplay = {
 *   target: "docs/notes.md",
 *   summary: "Writes 12 bytes to docs/notes.md.",
 *   preview: "--- docs/notes.md (the file now)\n+++ docs/notes.md (after this write)\n@@ -1 +1 @@\n-old\n+new\n",
 * };
 * const interrupt = snapshot.pendingInterrupts.find((pending) => pending.display != null);
 * console.log(interrupt?.display?.summary);
 * ```
 * @since 0.6.0
 */
export interface AgentInterruptDisplay {
  /**
   * What the call acts on, such as a workspace path, a shell command's working directory, or a connector and its
   * connection (`slack/support-slack`). Wire field: `target`.
   */
  readonly target: string;
  /**
   * One sentence that says what the call does to {@link target}, built from the call's concrete arguments, such as
   * `Runs a shell command in /work/app: npm test`. Wire field: `summary`.
   */
  readonly summary: string;
  /**
   * Longer text to show with the summary, or `null` for none. A local file write sets a unified diff of the file as
   * it was when the call was requested against the new content; its header lines say so. Wire field: `preview`,
   * `null` when there is none.
   */
  readonly preview?: string | null;
}

/** One pending approval or question, stored in the `PendingInterrupts` Attribute. */
export interface AgentInterrupt {
  /**
   * Interrupt ID passed to `resolve_interrupt` or `answer_question`. It equals the tool call ID for a
   * tool approval and an `ask_user` question, and is `<toolCallId>-input-<n>` for the `n`-th question a
   * tool asked through {@link ToolInputRequested}. Wire field: `interrupt_id`.
   */
  readonly interruptId: string;
  /** Interrupt kind. Wire field: `kind`. */
  readonly kind: AgentInterruptKind;
  /** Tool call that waits. Wire field: `tool_call_id`. */
  readonly toolCallId: string;
  /** Tool name; `ask_user` for an `ask_user` question. Wire field: `tool_name`. */
  readonly toolName: string;
  /** Tool arguments as JSON text. Wire field: `arguments`. */
  readonly arguments: string;
  /** RFC 3339 time at which the interrupt was raised. Wire field: `created_at`. */
  readonly createdAt: string;
  /**
   * RFC 3339 deadline, or `null` for no deadline. After it, the session rejects the call with
   * {@link approvalDeadlinePassed} or {@link questionDeadlinePassed}. Wire field: `deadline`.
   */
  readonly deadline: string | null;
  /**
   * Question text of a `question` interrupt, otherwise `null`. Wire field: `question`.
   *
   * Interrupts the session reads always carry this field and the two below. They are optional only so
   * that code written against 0.1.0, which builds interrupts by hand, keeps compiling; treat `undefined`
   * as `null`, an empty list, and `true`.
   */
  readonly question?: string | null;
  /** Answers to offer for a `question` interrupt; empty for a free-text question. Wire field: `choices`. */
  readonly choices?: readonly string[];
  /**
   * Whether `answer_question` accepts an answer that is not one of {@link choices}. Always `true` when
   * `choices` is empty and for a tool approval. Wire field: `allows_free_text`.
   */
  readonly allowsFreeText?: boolean;
  /**
   * What a `tool_approval` call acts on and does, from its tool's source, or `null` when the source gave none and
   * for a `question`. Wire field: `display`, `null` when there is none; a decoded interrupt omits it then. A Worker
   * before 0.6.0 writes none, and drops it when it rewrites `PendingInterrupts`, so treat it as optional.
   * @since 0.6.0
   */
  readonly display?: AgentInterruptDisplay | null;
}

/** Resolution of one interrupt, published to the `InterruptResolutions` ChannelMap. */
export interface AgentInterruptResolution {
  /**
   * Whether the tool call may run, or, for a question, whether the user answered it. Wire field:
   * `approved`.
   */
  readonly approved: boolean;
  /** Text shown to the model when rejected or declined, or `null`. Wire field: `rejection_message`. */
  readonly rejectionMessage: string | null;
  /**
   * The answer to a `question` interrupt, otherwise `null`. Wire field: `answer`. Resolutions the
   * session reads always carry it; it is optional so that 0.1.0 code keeps compiling.
   */
  readonly answer?: string | null;
  /**
   * The display name that the person who resolved the interrupt declared, from the request's resolver name.
   * Wire field: `resolver_name`, omitted when absent; `null` reads as absent.
   * @since 0.6.20
   */
  readonly resolverName?: string;
}

/**
 * Model usage counters, stored cumulatively in the `AgentUsage` Attribute.
 *
 * Runners report the usage of one model call in an {@link AgentTurnOutcome}; the session adds it.
 * Use {@link emptyAgentUsage} and {@link addAgentUsage} to accumulate per-model-call usage.
 */
export interface AgentUsage {
  /** Number of model calls. Wire field: `model_calls`. */
  readonly modelCalls: number;
  /** Input tokens, including cached input tokens. Wire field: `input_tokens`. */
  readonly inputTokens: number;
  /** Output tokens, including reasoning tokens when the provider counts them so. Wire field: `output_tokens`. */
  readonly outputTokens: number;
  /** Input tokens served from a provider cache. Wire field: `cached_input_tokens`. */
  readonly cachedInputTokens: number;
  /** Reasoning tokens reported by the provider. Wire field: `reasoning_tokens`. */
  readonly reasoningTokens: number;
}

/**
 * Notice that one tool call of the current batch reached a final record, published to the internal
 * `ToolCallResults` Channel. `ResumeTurn` waits for one per requested tool call; the result itself is
 * in the call's `AgentToolCalls` record.
 */
export interface ToolCallCompleted {
  /** Tool call whose record is final. Wire field: `tool_call_id`. */
  readonly toolCallId: string;
}

/**
 * One user message, the input of the `send_user_message` RPC and the value of the `QueuedUserMessages` and
 * `SteeredUserMessages` Channels.
 */
export interface AgentUserMessage {
  /** Message text. Blank text is rejected. Wire field: `text`. */
  readonly text: string;
  /**
   * Whether the message starts a `planning` turn, which drafts a plan for review instead of doing the work.
   * `send_user_message` rejects it unless {@link AgentSessionOptions.planModeEnabled} is set. Wire field:
   * `plan_mode`, `false` by default; a decoded message omits it when `false`, and `null` reads as `false`.
   */
  readonly planMode?: boolean;
  /**
   * Images the user attached, uploaded with `MediaStore.putImage` first. At most `maxImagesPerMessage`, each valid for
   * `validateImageReference`. `send_user_message` rejects images when the session's runner does not implement
   * {@link AgentFrameworkRunner.buildUserMessageWithImages}. Send images only after every Worker of the Flow type runs
   * dex-agents 0.5.0: an earlier Worker drops them. Wire field: `images`; a decoded message omits it when there are
   * none.
   * @since 0.5.0
   */
  readonly images?: readonly AgentImageReference[];
  /**
   * A display name the sender declared, such as a person who sends from Dex Web. The model sees the message as
   * `"<senderName>: <text>"`, and UIs show the name next to the message. The sender chooses it: it is not
   * authenticated. A valid name passes {@link isValidSenderName}; the RPCs refuse any other name. A Worker before
   * 0.6.2 ignores it. Wire field: `sender_name`, omitted when absent; `null` reads as absent.
   * @since 0.6.2
   */
  readonly senderName?: string;
}

/**
 * One user message that waits in `QueuedUserMessages` or `SteeredUserMessages`, as `get_agent_snapshot` lists it,
 * so a UI can delete or steer a queued message by its ID.
 */
export interface PendingUserMessage {
  /** Channel message ID that Dex assigned when the message was published. Wire field: `message_id`. */
  readonly messageId: string;
  /** The user message. Wire field: `message`. */
  readonly message: AgentUserMessage;
}

/**
 * Input of the `steer_user_message` RPC. Set exactly one of `messageId` and `text`: `messageId` moves a queued
 * message, and `text` sends a new one.
 *
 * @example
 * ```ts
 * await client.invokeRPC(flow.steerUserMessage, sessionId, { messageId: null, text: "Use staging instead" });
 * const [queued] = (await client.invokeRPC(flow.getAgentSnapshot, sessionId)).queuedMessages ?? [];
 * if (queued !== undefined) {
 *   await client.invokeRPC(flow.steerUserMessage, sessionId, { messageId: queued.messageId, text: null });
 * }
 * ```
 */
export interface SteerUserMessageRequest {
  /** {@link PendingUserMessage.messageId} of a queued message, or `null`. Wire field: `message_id`. */
  readonly messageId: string | null;
  /** Text of a new steered message, or `null`. Wire field: `text`. */
  readonly text: string | null;
  /**
   * The declared display name of the sender of `text`, as {@link AgentUserMessage.senderName} describes it. The RPC
   * refuses it together with `messageId`: a queued message keeps its own name. Wire field: `sender_name`, omitted when
   * absent; `null` reads as absent.
   * @since 0.6.2
   */
  readonly senderName?: string;
}

/** Input of the `delete_queued_message` RPC. */
export interface DeleteQueuedMessageRequest {
  /** {@link PendingUserMessage.messageId} of a queued message. Wire field: `message_id`. */
  readonly messageId: string;
}

/** Input of the `cancel_turn` RPC. */
export interface CancelTurnRequest {
  /**
   * The turn to stop, or `null` for whichever turn is active. A turn ID that is not the active turn makes the
   * RPC return `false`. Wire field: `turn_id`.
   */
  readonly turnId: string | null;
}

/**
 * Input of the `update_session_settings` RPC, which replaces the session's settings from the next turn on.
 *
 * @example
 * ```ts
 * await client.invokeRpc(flow.updateSessionSettings, "session-42", { sessionSettings: { model: "gpt-5" } });
 * ```
 */
export interface UpdateSessionSettingsRequest {
  /**
   * The complete new {@link SessionSettings}. They replace the old settings; nothing is merged, and `{}` clears
   * them. Never put a secret in them. `null`, which a missing field also decodes to, makes the RPC return
   * `false` and change nothing. Wire field: `session_settings`.
   */
  readonly sessionSettings: SessionSettings | null;
}

/**
 * The settings one turn started with, stored in the `TurnSessionSettings` Attribute.
 *
 * The Step that starts a turn writes it in the commit that starts the turn. The session reads it only while
 * {@link turnId} is `AgentState.activeTurnId`, so a copy an earlier turn left, such as when a Worker without
 * session settings started the current turn, reads as no settings.
 */
export interface TurnSessionSettings {
  /** Turn ID of the turn that started with these settings. Wire field: `turn_id`. */
  readonly turnId: string;
  /** The settings, a non-empty JSON object. Wire field: `session_settings`. */
  readonly sessionSettings: SessionSettings;
}

/** Name of the RPC that published one {@link TurnControlRequest}. */
export type TurnControlKind = "steer" | "cancel_turn";

/**
 * Wake-up of a waiting session Step, published to the internal `TurnControlRequests` Channel by
 * `steer_user_message` and `cancel_turn`. The session decides from `SteeredUserMessages` and
 * `TurnCancellationRequest`, not from this message.
 */
export interface TurnControlRequest {
  /** The RPC that published it. Wire field: `kind`. */
  readonly kind: TurnControlKind;
}

/**
 * The latest `cancel_turn` request, stored in the `TurnCancellationRequest` Attribute. A turn is cancelled while
 * `turnId` equals `AgentState.activeTurnId`. Turn IDs never repeat, so a request for an earlier turn never matches.
 */
export interface TurnCancellationRequest {
  /** The turn to stop. Wire field: `turn_id`. */
  readonly turnId: string;
  /** RFC 3339 time of the request. Wire field: `requested_at`. */
  readonly requestedAt: string;
}

/**
 * The terminal that has a session open, stored in the `SessionTerminalLease` Attribute.
 *
 * A CLI command takes the lease before its chat starts, renews it while the chat runs, and releases it when the
 * chat ends, so one session is open in at most one terminal at a time. The lease expires at {@link expiresAt}
 * when its holder stops renewing it, such as after the process was killed. The Attribute is unset while no
 * terminal holds the session.
 *
 * @since 0.6.3
 */
export interface SessionTerminalLease {
  /** The random ID of the process that holds the lease. Wire field: `holder_id`. */
  readonly holderId: string;
  /** The host name of that process, shown to a terminal that waits. Wire field: `host_name`. */
  readonly hostName: string;
  /** The process ID of the command the user ran there. Wire field: `process_id`. */
  readonly processId: number;
  /** RFC 3339 UTC time this holder first took the lease; renewals keep it. Wire field: `opened_at`. */
  readonly openedAt: string;
  /** RFC 3339 UTC time the lease ends unless its holder renews it. Wire field: `expires_at`. */
  readonly expiresAt: string;
}

/**
 * Input of the `acquire_session_terminal_lease` RPC, which takes or renews a session's terminal lease.
 *
 * @example
 * ```ts
 * const result = await client.invokeRPC(flow.acquireSessionTerminalLease, sessionId, {
 *   holderId, hostName: os.hostname(), processId: process.pid, ttlSeconds: 15 });
 * if (!result.isAcquired) {
 *   console.log(`open on ${result.lease?.hostName}`);
 * }
 * ```
 * @since 0.6.3
 */
export interface AcquireSessionTerminalLeaseRequest {
  /** The caller's random holder ID, not blank. Acquiring again with the same ID renews. Wire field: `holder_id`. */
  readonly holderId: string;
  /** The caller's host name, at most 255 code points. Wire field: `host_name`. */
  readonly hostName: string;
  /** The process ID to show to a terminal that waits, 0 or more. Wire field: `process_id`. */
  readonly processId: number;
  /** Seconds the lease lasts from now, 1 to 3600. Wire field: `ttl_seconds`. */
  readonly ttlSeconds: number;
  /**
   * The caller's execution environment as text pairs, such as its host name and workspace, or `null` for none.
   *
   * When the call gives the lease to a holder that did not hold it, the session stores this map in the
   * `SessionLastTerminalEnvironment` Attribute. A renewal and a refused call leave that Attribute unchanged. A
   * session list can then show where each session was last open. The session never reads the keys. Workers before
   * 0.6.8 ignore the field. Wire field: `environment`, left out when `null`.
   *
   * Since 0.6.8.
   */
  readonly environment?: Readonly<Record<string, string>> | null;
}

/**
 * Output of the `acquire_session_terminal_lease` RPC.
 *
 * @since 0.6.3
 */
export interface SessionTerminalLeaseResult {
  /** Whether the caller holds the lease now. Wire field: `is_acquired`. */
  readonly isAcquired: boolean;
  /**
   * The lease after the call: the caller's when acquired, the other holder's when refused, and `null` when the
   * request was invalid. Wire field: `lease`.
   */
  readonly lease: SessionTerminalLease | null;
}

/**
 * Input of the `release_session_terminal_lease` RPC.
 *
 * @since 0.6.3
 */
export interface ReleaseSessionTerminalLeaseRequest {
  /** The holder ID that acquired the lease. Wire field: `holder_id`. */
  readonly holderId: string;
}

/**
 * Wake-up of the Step that waits on one tool call, published by `ResumeTurn` to the internal
 * `ToolCallCancellations` ChannelMap instance named by the tool call ID. The waiting Step decides from the
 * session's flags, not from this message.
 */
export interface ToolCallCancellation {
  /** Why the turn ends. Wire field: `reason`. */
  readonly reason: ToolCallCancellationReason;
}

/**
 * Standard type of one {@link AgentEvent}. Adapters may write other types with an adapter prefix.
 *
 * Payloads are JSON objects with snake_case keys, serialized with sorted keys:
 * - `turn_started`: `{"sequence"}`, the sequence of the user message that started the turn.
 * - `turn_completed`: `{"message_count"}`, the number of messages the turn appended.
 * - `turn_failed`: `{"error"}`.
 * - `turn_steered`: `{"steered_message_count","message_count"}`, when steering ended the turn before its final
 *   answer: the steered messages that start the next turn, and the messages the ended turn appended. Treat it
 *   like `turn_completed`.
 * - `turn_cancelled`: `{"message_count"}`, when `cancel_turn` ended the turn before its final answer. Treat it
 *   like `turn_completed`.
 * - `text_delta` and `reasoning_delta`: `{"text"}`.
 * - `tool_call_started`: `{"tool_call_id","tool_name"}`.
 * - `tool_call_finished`: `{"tool_call_id","tool_name","status"}`, when a record becomes final,
 *   including a rejection. For a call whose tool Step returned `isFinishedByResumedTurn`, the runner
 *   writes it from the resumed turn's `RunModel` instead, when the call really ran.
 * - `tool_call_deferred`: `{"tool_call_id","tool_name","effect","requires_approval"}`, when the model
 *   asks for a call, which then runs in its own Step or, for a built-in tool, waits in the session.
 * - `tool_call_auto_approved`: `{"tool_call_id","source"}`, plus `"rule_id"`, `"mode"`, and `"reason"` when set, as in
 *   {@link AgentAutoApproval}, when a session rule or the session's approval mode approved a call that needs approval,
 *   so no interrupt was raised. Since 0.6.20.
 * - `interrupt_raised`: `{"interrupt_id","kind","tool_call_id","tool_name","deadline","question",
 *   "choices","allows_free_text"}`. For a tool approval, `question` is `null`, `choices` is empty, and
 *   `allows_free_text` is `true`.
 * - `interrupt_resolved`: `{"interrupt_id","kind","approved","answered","rejection_message",
 *   "cancellation_reason"}`. `answered` is `true` only for an answered question. `cancellation_reason`
 *   is `"steered"` or `"turn_cancelled"` when steering or `cancel_turn` abandoned the call, otherwise `null`.
 *   Since 0.6.20, `"resolver_name"` holds the request's resolver name; the payload omits it when there is none.
 * - `timer_started`: `{"tool_call_id","wait_until","reason"}`, when a `durable_wait` call starts its Timer.
 * - `plan_updated`: `{"revision","status","task_count"}`, when `write_todos` replaced the plan or an
 *   approval marked a draft `active`.
 * - `plan_execution_started`: `{"revision"}`, after the `turn_started` of an `executing` turn.
 * - `tool_task_started`: `{"tool_call_id","tool_name","task_id"}`, when a tool starts remote work that
 *   `PollToolTask` polls.
 * - `usage_recorded`: `{"recorded","session"}`: one model call's and the cumulative usage, each with
 *   {@link AgentUsage} wire fields.
 * - `compaction_started`: `{"through_sequence"}`, when `CompactContext` starts summarizing the messages
 *   through that sequence. A retried attempt writes it again.
 * - `compaction_finished`: `{"generation","through_sequence"}`, when `CompactContext` wrote a
 *   {@link ContextSummary}.
 */
export type AgentEventType =
  | "turn_started"
  | "turn_completed"
  | "turn_failed"
  | "turn_steered"
  | "turn_cancelled"
  | "text_delta"
  | "reasoning_delta"
  | "tool_call_started"
  | "tool_call_finished"
  | "tool_call_deferred"
  | "tool_call_auto_approved"
  | "interrupt_raised"
  | "interrupt_resolved"
  | "timer_started"
  | "plan_updated"
  | "plan_execution_started"
  | "tool_task_started"
  | "usage_recorded"
  | "compaction_started"
  | "compaction_finished";

/** One best-effort live event, written to the `AgentEvents` Stream. */
export interface AgentEvent {
  /** An {@link AgentEventType} or an adapter-specific type such as `"vercel_ai.step"`. Wire field: `type`. */
  readonly type: string;
  /** Turn the event belongs to, or `null`. Wire field: `turn_id`. */
  readonly turnId: string | null;
  /** One-based attempt of the Step that wrote the event. Wire field: `attempt`. */
  readonly attempt: number;
  /**
   * Dex Step execution ID of the Step that wrote the event; all attempts of one Step execution share
   * it. Events written before this field existed decode with `""`. Wire field: `step_execution_id`.
   *
   * Group live text by `(turnId, stepExecutionId, attempt)`. Within one `stepExecutionId`, keep only the
   * events of the highest `attempt` seen and drop the partial text of lower attempts. Different
   * `stepExecutionId` values of one turn are its model calls and tool Steps, and each keeps its
   * own events. After `turn_completed`, `turn_failed`, `turn_steered`, or `turn_cancelled`, replace the
   * turn's live text with the stored messages.
   */
  readonly stepExecutionId: string;
  /** Event payload as JSON text. Wire field: `payload`. */
  readonly payload: string;
}

/** Input of the `resolve_interrupt` RPC. */
export interface ResolveInterruptInput {
  /** Pending interrupt to resolve. Wire field: `interrupt_id`. */
  readonly interruptId: string;
  /** Whether the tool call may run. Wire field: `approved`. */
  readonly approved: boolean;
  /** Text shown to the model when rejected, or `null`. Wire field: `rejection_message`. */
  readonly rejectionMessage: string | null;
  /**
   * A display name the person who resolves the interrupt declared, such as a person who approves from Dex Web.
   *
   * The session stores it in {@link AgentToolCall.resolverName}, and UIs show who approved or rejected the call. The
   * person chooses it: it is not an authenticated identity, so do not base a permission on it. A valid name passes
   * {@link isValidSenderName}; the RPC returns `false` for any other name and changes nothing. A Worker before 0.6.20
   * ignores it. Wire field: `resolver_name`, omitted when absent; `null` reads as absent.
   *
   * @example
   * ```ts
   * await client.invokeRPC(flow.resolveInterrupt, sessionId, {
   *   interruptId: interrupt.interruptId, approved: true, rejectionMessage: null, resolverName: "Alice" });
   * ```
   * @since 0.6.20
   */
  readonly resolverName?: string;
  /**
   * With `approved` `true` on a tool approval, also add a session rule that approves later calls like this one:
   * `"tool"` for every call of the tool, or `"exact_argument"` for calls whose {@link ToolPolicy.approvalRuleArgument}
   * argument has this call's value.
   *
   * The approval and the rule commit together, or neither does: when the rule cannot be added, the RPC returns
   * `false` and the call still waits. Absent adds no rule. A Worker before 0.6.20 ignores it and adds no rule. Wire
   * field: `remember_rule_kind`, omitted when absent; `null` reads as absent.
   *
   * @example
   * ```ts
   * await client.invokeRPC(flow.resolveInterrupt, sessionId, {
   *   interruptId: interrupt.interruptId, approved: true, rejectionMessage: null, rememberRuleKind: "exact_argument" });
   * ```
   * @since 0.6.20
   */
  readonly rememberRuleKind?: string;
}

/**
 * Input of the `answer_question` RPC.
 *
 * @example
 * ```ts
 * const question = snapshot.pendingInterrupts.find((interrupt) => interrupt.kind === "question");
 * if (question !== undefined) {
 *   await client.invokeRPC(flow.answerQuestion, sessionId, {
 *     interruptId: question.interruptId, answer: question.choices[0] ?? "yes" });
 * }
 * ```
 */
export interface AnswerQuestionRequest {
  /** {@link AgentInterrupt.interruptId} of a pending `question` interrupt. Wire field: `interrupt_id`. */
  readonly interruptId: string;
  /**
   * The answer. It must not be blank. When the interrupt has `choices` and `allowsFreeText` is `false`,
   * it must equal one of the choices exactly. Wire field: `answer`.
   */
  readonly answer: string;
  /**
   * A display name the person who answers declared, as {@link ResolveInterruptInput.resolverName} describes it. The
   * session stores it in {@link AgentToolCall.resolverName} for an `ask_user` question. The RPC returns `false` for a
   * name that {@link isValidSenderName} refuses. A Worker before 0.6.20 ignores it. Wire field: `resolver_name`,
   * omitted when absent; `null` reads as absent.
   * @since 0.6.20
   */
  readonly resolverName?: string;
}

/**
 * The summary that replaces a session's earlier messages in the model input, stored in the
 * `ContextSummary` Attribute.
 *
 * Only `CompactContext` writes it, in a session with {@link AgentSessionOptions.compaction}. Each new
 * summary folds in the previous one, so it always covers the messages from {@link firstSequence}
 * through {@link lastSequence}. The summarized messages stay stored, and `list_agent_messages` and
 * `get_agent_snapshot` return them, until retention deletes whole archive chunks of them; see
 * `AgentSessionOptions.retainedMessageLimit`. Only the model input changes.
 *
 * @example
 * ```ts
 * const snapshot = await client.invokeRPC(flow.getAgentSnapshot, sessionId);
 * const summarizedThrough = snapshot.contextSummary?.lastSequence ?? 0;
 * ```
 */
export interface ContextSummary {
  /** Count of summaries the session has written, starting at 1. Wire field: `generation`. */
  readonly generation: number;
  /** Sequence of the first summarized message; always 1. Wire field: `first_sequence`. */
  readonly firstSequence: number;
  /**
   * Sequence of the last summarized message. A runner with the compaction capability receives only the
   * messages after it. Wire field: `last_sequence`.
   */
  readonly lastSequence: number;
  /** Summary text from the runner's `summarizeContext`. Wire field: `text`. */
  readonly text: string;
  /** RFC 3339 time at which `CompactContext` wrote the summary. Wire field: `created_at`. */
  readonly createdAt: string;
}

/**
 * One immutable archive chunk of the `AgentMessageChunks` AttributeMap.
 *
 * When the `AgentMessages` window grows past `AgentSessionOptions.messageWindowSize`, its oldest messages
 * move into chunks of at most `messageChunkSize` messages and `messageChunkMaxBytes` bytes, each keyed by
 * `messageSequenceKey` of its first sequence. A chunk is never rewritten. Retention deletes a whole chunk.
 */
export interface AgentMessageChunk {
  /**
   * The chunk's messages with consecutive sequences, oldest first: the range its
   * {@link AgentMessageChunkRange} names. Wire field: `messages`.
   */
  readonly messages: readonly AgentMessage[];
}

/** The sequences one `AgentMessageChunks` instance holds, as {@link AgentMessageIndex.chunks} lists it. */
export interface AgentMessageChunkRange {
  /** Sequence of the chunk's first message; the instance key is `messageSequenceKey` of it. Wire field: `first_sequence`. */
  readonly firstSequence: number;
  /** Sequence of the chunk's last message. Wire field: `last_sequence`. */
  readonly lastSequence: number;
}

/**
 * Where a session's messages are stored, held in the `AgentMessageIndex` Attribute.
 *
 * Messages from {@link windowFirstSequence} on are in the `AgentMessages` window, one instance per message.
 * Earlier ones, from {@link firstSequence}, are in the `AgentMessageChunks` instances that {@link chunks}
 * lists. A chunk holds at most `messageChunkSize` messages and at most `messageChunkMaxBytes` bytes, except
 * that a larger message gets a chunk of its own. A session that a 0.1.0 Worker wrote has no index: every
 * message is in `AgentMessages` until the session's writes on this version move them, a few chunks per
 * commit.
 *
 * @example
 * ```ts
 * const [index] = await client.getAttributes(sessionId, flow.agentMessageIndex);
 * const oldestStored = index?.firstSequence ?? 1;
 * const chunk = index?.chunks.find((range) => range.firstSequence <= 7 && 7 <= range.lastSequence);
 * ```
 */
export interface AgentMessageIndex {
  /**
   * Every kept chunk, oldest first, without overlaps. The archived ones, before `windowFirstSequence`, are
   * contiguous from `firstSequence`. A chunk at or after `windowFirstSequence` holds one message that was too
   * large for the window, stored straight into its own chunk. Wire field: `chunks`.
   */
  readonly chunks: readonly AgentMessageChunkRange[];
  /**
   * Sequence of the oldest stored message: the first archived chunk's first sequence, or `windowFirstSequence`
   * when no archived chunk is kept. Retention deleted every earlier message. Wire field: `first_sequence`.
   */
  readonly firstSequence: number;
  /** Sequence of the first message in the `AgentMessages` window. Wire field: `window_first_sequence`. */
  readonly windowFirstSequence: number;
}

/**
 * Where the replies of a turn start: the value of the `TurnReplySequence` Attribute.
 *
 * The Step that starts a turn writes it, so the turn's `turn_completed`, `turn_steered`, and `turn_cancelled`
 * events count the turn's messages after its user messages without reading them. A value for another turn,
 * such as one a 0.1.0 Worker started, is ignored.
 */
export interface TurnReplySequence {
  /** `"turn-<n>"` of the turn. Wire field: `turn_id`. */
  readonly turnId: string;
  /** First sequence after the user messages that started the turn. Wire field: `sequence`. */
  readonly sequence: number;
}

/**
 * Input of the `CompactContext` Step: the last message to summarize.
 *
 * `RunModel` moves to `CompactContext` with it when the next model input would cross the compaction
 * threshold.
 */
export interface CompactContextInput {
  /** Sequence of the last message to summarize, after the current summary's. Wire field: `through_sequence`. */
  readonly throughSequence: number;
}

/** Output of the `get_agent_snapshot` RPC, enough for a UI to rebuild its view. */
export interface AgentSnapshot {
  /** Current session state, or `null` before `StartAgentSession` committed. Wire field: `state`. */
  readonly state: AgentState | null;
  /** Up to the last 200 messages in ascending sequence order. Wire field: `messages`. */
  readonly messages: readonly AgentMessage[];
  /** Interrupts that `resolve_interrupt` still accepts. Wire field: `pending_interrupts`. */
  readonly pendingInterrupts: readonly AgentInterrupt[];
  /** Deferred tool call records of the active turn, in deferral order. Wire field: `tool_calls`. */
  readonly toolCalls: readonly AgentToolCallRecord[];
  /** Cumulative usage. Wire field: `usage`. */
  readonly usage: AgentUsage;
  /** User messages queued and not yet consumed. Wire field: `queued_message_count`. */
  readonly queuedMessageCount: number;
  /**
   * The {@link AgentPlan}, or absent before `write_todos` first succeeded. Wire field: `plan`, `null` while
   * there is none; a decoded snapshot omits it then, like the other fields plans added.
   */
  readonly plan?: AgentPlan | null;
  /**
   * Those queued messages with their Channel message IDs, oldest first; pass an ID to `delete_queued_message` or
   * `steer_user_message`. Wire field: `queued_messages`. Snapshots the session returns always carry it and the
   * field below; they are optional so that 0.1.0 code that builds snapshots keeps compiling.
   */
  readonly queuedMessages?: readonly PendingUserMessage[];
  /** Steered messages the session has not applied yet, oldest first. Wire field: `steered_messages`. */
  readonly steeredMessages?: readonly PendingUserMessage[];
  /**
   * The current {@link ContextSummary}, or `null` when the session never compacted; {@link messages}
   * still holds the summarized messages. Wire field: `context_summary`. The RPC always sets it; it is
   * optional so that 0.1.0 code that builds a snapshot keeps compiling.
   */
  readonly contextSummary?: ContextSummary | null;
  /**
   * The `SessionSettings` Attribute: the settings the next turn starts with, or `null` when the session has
   * none. The active turn may still run with the settings it started with. Wire field: `session_settings`. The
   * RPC always sets it; it is optional so that 0.1.0 code that builds a snapshot keeps compiling.
   */
  readonly sessionSettings?: SessionSettings | null;
  /**
   * The `ApprovalPolicy` Attribute, or `null` when nobody changed the session's approval mode or rules. Wire field:
   * `approval_policy`. The RPC always sets it; it is optional so that earlier code that builds a snapshot keeps
   * compiling.
   * @since 0.6.20
   */
  readonly approvalPolicy?: AgentApprovalPolicy | null;
}

/** Input of the `list_agent_messages` RPC. */
export interface ListAgentMessagesInput {
  /** Return messages with a smaller sequence, or `null` for the newest. Wire field: `before_sequence`. */
  readonly beforeSequence: number | null;
  /** Page size; the session clamps it to 1..200. A missing wire value means 50. Wire field: `limit`. */
  readonly limit: number;
}

/** Output of the `list_agent_messages` RPC. */
export interface AgentMessagesPage {
  /** Messages in ascending sequence order. Wire field: `messages`. */
  readonly messages: readonly AgentMessage[];
  /**
   * Value to pass as `beforeSequence` for the next older page, or `null` when no older message exists.
   * Wire field: `next_before_sequence`.
   */
  readonly nextBeforeSequence: number | null;
  /**
   * The oldest stored sequence when retention deleted every earlier message, or `null` when none was deleted.
   * A page whose `nextBeforeSequence` is `null` reaches the start of the conversation only when this is
   * `null` too. Absent in a page a 0.1.0 Worker returned. Wire field: `deleted_before_sequence`.
   */
  readonly deletedBeforeSequence?: number | null;
}

/**
 * Returns usage with every counter at zero.
 *
 * @returns A new {@link AgentUsage} whose counters are all `0`.
 */
export function emptyAgentUsage(): AgentUsage {
  return {
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    reasoningTokens: 0,
  };
}

/**
 * Adds two usage values counter by counter.
 *
 * @example
 * ```ts
 * let usage = emptyAgentUsage();
 * usage = addAgentUsage(usage, { ...emptyAgentUsage(), modelCalls: 1, inputTokens: 120, outputTokens: 30 });
 * ```
 * @param left - First usage value.
 * @param right - Second usage value.
 * @returns A new {@link AgentUsage} holding the sums; neither input is changed.
 */
export function addAgentUsage(left: AgentUsage, right: AgentUsage): AgentUsage {
  return {
    modelCalls: left.modelCalls + right.modelCalls,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  };
}

/**
 * Reports whether a tool call status is final.
 *
 * @param status - Status to classify.
 * @returns `true` for `rejected`, `succeeded`, `failed`, and `outcome_unknown`; `false` for
 * `awaiting_approval`, `approved`, and every {@link AgentToolCallWaitingStatus}.
 */
export function isFinalToolCallStatus(status: AgentToolCallRecordStatus): boolean {
  return (
    status === "rejected" || status === "succeeded" || status === "failed" || status === "outcome_unknown"
  );
}

/**
 * Tool result text the model sees for an `outcome_unknown` call; the same text as the Python core.
 *
 * Changed in 0.6.18: a call whose last tool Step attempt threw an error, a record with
 * {@link AgentToolCall.toolStepThrew} set, shows {@link outcomeUnknownThrownErrorToolResult} instead.
 */
export const outcomeUnknownToolResult =
  "The tool call's outcome is unknown: it stopped without returning a result, so it may " +
  "or may not have taken effect. It will not be retried automatically.";

/**
 * Template of the tool result text the model sees for an `outcome_unknown` call whose last tool Step attempt threw
 * an error, a record with {@link AgentToolCall.toolStepThrew} set.
 *
 * `{error}` is the record's `error`, cut to {@link outcomeUnknownErrorMaxBytes}. The model reads the error, such as
 * a service's answer that the charge was already refunded, instead of being told that the call returned nothing.
 * The same text as the Python core's `OUTCOME_UNKNOWN_THROWN_ERROR_TOOL_RESULT`.
 * @since 0.6.18
 */
export const outcomeUnknownThrownErrorToolResult =
  "The tool call's outcome is unknown: it ended with an error, so it may or may not have taken effect. " +
  "It will not be retried automatically. Error: {error}";

/**
 * Most UTF-8 bytes of a thrown error's message that {@link outcomeUnknownThrownErrorToolResult} keeps.
 *
 * {@link describeToolCallOutcome} cuts a longer message at the last whole code point within this budget and
 * appends {@link outcomeUnknownErrorTruncationMarker}; the stored record keeps the whole message. The TypeScript and
 * Python Dex SDKs already report at most this many bytes of a Worker error's message, so the text then shows such a
 * message whole. The text uses a copy of the message with each lone surrogate replaced by U+FFFD, and counts bytes
 * on that copy. The same value as the Python core's `OUTCOME_UNKNOWN_ERROR_MAX_BYTES`.
 * @since 0.6.18
 */
export const outcomeUnknownErrorMaxBytes = 1024;

/**
 * Marker {@link outcomeUnknownThrownErrorToolResult} appends to a cut error message.
 *
 * `{omitted_bytes}` is the UTF-8 size of the cut part and `{total_bytes}` the size of the whole message, both in
 * plain decimal digits. The same text as the Python core's `OUTCOME_UNKNOWN_ERROR_TRUNCATION_MARKER`.
 * @since 0.6.18
 */
export const outcomeUnknownErrorTruncationMarker =
  "\u2026 [error truncated: {omitted_bytes} of {total_bytes} bytes omitted]";

/** First line of the note `RecordTurnFailure` stores after a failed turn ran tools. */
export const turnFailureNoteHeader = "[Dex] The previous turn failed after these tool calls ran:";

/** Last line of that note. */
export const turnFailureNoteFooter = "Do not repeat these tool calls unless the user asks again.";

/**
 * Most UTF-8 bytes of one tool call's outcome that a tool call note keeps.
 *
 * {@link buildToolCallNote} and {@link buildTurnFailureNote} cut a longer outcome at the last whole
 * code point within this budget and append {@link toolCallNoteTruncationMarker}. The stored tool call
 * record keeps the full output. Every later turn resends the note, so the budget bounds that cost.
 * The note uses a copy of each outcome with each lone surrogate replaced by U+FFFD, and counts bytes
 * on that copy.
 * The same value as the Python core's `TOOL_CALL_NOTE_MAX_OUTPUT_BYTES`.
 * @since 0.6.12
 */
export const toolCallNoteMaxOutputBytes = 2000;

/**
 * Marker a tool call note appends to a cut outcome.
 *
 * `{omitted_bytes}` is the UTF-8 size of the cut part and `{total_bytes}` the size of the whole
 * outcome, both in plain decimal digits. The same text as the Python core's
 * `TOOL_CALL_NOTE_TRUNCATION_MARKER`.
 * @since 0.6.12
 */
export const toolCallNoteTruncationMarker = "\u2026 [output truncated: {omitted_bytes} of {total_bytes} bytes omitted]";

/**
 * Outcome a tool call note shows for a `succeeded` call whose model-visible result the runner cannot give.
 *
 * The raw output may hold what the application keeps from the model, such as a field a result conversion drops, so
 * a note never copies it. The text holds no tool output. It tells the model that the call took effect, so the model
 * does not repeat a write. See {@link AgentFrameworkRunner.describeModelVisibleToolOutput}. The same text as the
 * Python core's `OMITTED_OUTPUT_TOOL_RESULT`.
 * @since 0.6.20
 */
export const omittedOutputToolResult =
  "The tool call succeeded. Its output is omitted because the turn ended before the application processed it. " +
  "Do not repeat the call.";

/**
 * Returns the verified model-visible result text of a final record, or `null` or `undefined` when there is none.
 * {@link buildToolCallNote} and {@link buildTurnFailureNote} take it.
 * @since 0.6.20
 */
export type ModelVisibleToolOutputDescriber = (
  toolCall: AgentToolCall | AgentToolCallRecord,
) => string | null | undefined;

/** Tool result text the model sees for a rejection without a message; the same text as the Python core. */
export const defaultRejectionToolResult = "The user rejected this tool call.";

/** Rejection message recorded when an approval deadline passes. */
export const approvalDeadlinePassed = "approval deadline passed";

/** Rejection message recorded when a question's deadline passes. */
export const questionDeadlinePassed = "question deadline passed";

/** Tool result text the model sees when the user declines a question without a message, or with an empty one. */
export const defaultQuestionDeclinedToolResult = "The user declined to answer.";

/** First line of the note `ApplyTurnControl` stores after a steered turn ran tools. */
export const turnSteeredNoteHeader = "[Dex] The user steered the conversation after these tool calls ran:";

/** First line of the note `ApplyTurnControl` stores after a cancelled turn ran tools. */
export const turnCancelledNoteHeader = "[Dex] The user stopped the previous turn after these tool calls ran:";

/** Model-visible result of a tool call that steering abandoned before it started; the same text as the Python core. */
export const toolCallCancelledBySteeringResult =
  '{"status":"cancelled","reason":"superseded_by_steered_user_message"}';

/** Model-visible result of a tool call that `cancel_turn` abandoned before it started. */
export const toolCallCancelledByTurnCancellationResult = '{"status":"cancelled","reason":"turn_cancelled_by_user"}';

/**
 * Error recorded when a tool returns {@link ToolTaskStarted} to a runner without
 * {@link AgentFrameworkRunner.pollToolTask}. The Python core names its method `poll_tool_task`.
 */
export const missingToolTaskPoller = "the tool started a task, but the runner does not implement pollToolTask";

/** Error recorded when a {@link ToolTaskStarted} has a blank `taskId`; the same text as the Python core. */
export const blankToolTaskId = "the tool started a task without a task ID";

/** Error recorded when a task's poll interval is not a number; the same text as the Python core. */
export const invalidToolTaskPollInterval = "the tool task's poll interval is not a number";

/** Error of an `outcome_unknown` record whose task `cancel_turn` abandoned; the same text as the Python core. */
export const toolTaskAbandonedError =
  "the turn was cancelled while the tool's task was running; the task may have taken effect";

/**
 * Start of the `error` of a `failed` record whose tool Step certainly never ran the tool; the same text as the
 * Python core.
 */
export const toolCallNotRunErrorPrefix = "the tool did not run, so it is safe to call again";

/**
 * Detail after {@link toolCallNotRunErrorPrefix} and `": "` on a record that write ordering skipped; the same
 * text as the Python core.
 * @since 0.4.0
 */
export const toolCallSkippedAfterWriteDetail = "an earlier write of this turn did not succeed";

/**
 * Returns the note text that tells the model what a failed turn already did.
 *
 * `RecordTurnFailure` stores this note through {@link AgentFrameworkRunner.buildUserMessage} when a
 * failed turn has final tool call records, as the failed turn's last message, so the next turn's model
 * does not repeat a write. The text matches the Python core's `build_turn_failure_note`. With a describer that
 * returns `charged 5` for the charge record:
 *
 * ```text
 * [Dex] The previous turn failed after these tool calls ran:
 * - charge {"amount": 5} -> succeeded: charged 5
 * Do not repeat these tool calls unless the user asks again.
 * ```
 *
 * Without a describer, or when it returns `null`, the line ends with {@link omittedOutputToolResult} instead of
 * `charged 5`.
 *
 * The note shows only what the model may see. Each record shows the text
 * `describeModelVisibleToolOutput` returns for it, the runner's verified model-visible result.
 * Without that text, a `succeeded` record shows {@link omittedOutputToolResult}, never the raw
 * output, because the output may hold what the application keeps from the model, and every other
 * record shows {@link describeToolCallOutcome}: the failure, the rejection, or the unknown outcome.
 * Unlike that function, the note treats an empty error or rejection message as missing, as the Go
 * and Python cores do, so all three build the same bytes.
 *
 * An outcome longer than {@link toolCallNoteMaxOutputBytes} UTF-8 bytes keeps its longest prefix of
 * whole code points within that budget, followed by {@link toolCallNoteTruncationMarker}. The note
 * shows each outcome with lone surrogates replaced by U+FFFD, and counts bytes on that text. The
 * records themselves are unchanged.
 *
 * @example
 * ```ts
 * const note = buildTurnFailureNote(records, (record) => runner.describeModelVisibleToolOutput?.(record));
 * ```
 *
 * Changed in 0.6.12: long outcomes are cut to {@link toolCallNoteMaxOutputBytes}.
 *
 * Changed in 0.6.20: a `succeeded` record shows its model-visible result from
 * `describeModelVisibleToolOutput`, or {@link omittedOutputToolResult}, instead of its raw output.
 *
 * @param toolCalls - Final records of the failed turn; they are listed in `deferralOrder`.
 * @param describeModelVisibleToolOutput - Returns the verified model-visible result text of a final
 * record, or `null` or `undefined` when there is none, such as
 * {@link AgentFrameworkRunner.describeModelVisibleToolOutput}. Without it, every `succeeded` record
 * shows {@link omittedOutputToolResult} and every other record its outcome text.
 * @returns {@link turnFailureNoteHeader}, one `- <toolName> <arguments> -> <status>: <outcome>` line
 * per record, with the outcome chosen and cut as above, and {@link turnFailureNoteFooter}, joined
 * with newlines.
 * @throws {TypeError} When a record is not final.
 * @throws Whatever `describeModelVisibleToolOutput` throws.
 */
export function buildTurnFailureNote(
  toolCalls: readonly (AgentToolCall | AgentToolCallRecord)[],
  describeModelVisibleToolOutput?: ModelVisibleToolOutputDescriber,
): string {
  return buildToolCallNote(turnFailureNoteHeader, toolCalls, describeModelVisibleToolOutput);
}

/**
 * Returns a note in the turn-failure note's line format with another first line.
 *
 * Changed in 0.6.12: long outcomes are cut to {@link toolCallNoteMaxOutputBytes}, as in
 * {@link buildTurnFailureNote}.
 *
 * Changed in 0.6.20: a `succeeded` record shows its model-visible result or
 * {@link omittedOutputToolResult}, as in {@link buildTurnFailureNote}.
 *
 * @param header - First line, such as {@link turnSteeredNoteHeader}.
 * @param toolCalls - Final records of the ending turn; they are listed in `deferralOrder`.
 * @param describeModelVisibleToolOutput - Returns the model-visible result text of a `succeeded`
 * record, or `null` or `undefined`, as in {@link buildTurnFailureNote}.
 * @returns `header`, one line per record as in {@link buildTurnFailureNote}, with outcomes chosen and
 * cut the same way, and {@link turnFailureNoteFooter}, joined with newlines.
 * @throws {TypeError} When a record is not final.
 * @throws Whatever `describeModelVisibleToolOutput` throws.
 */
export function buildToolCallNote(
  header: string,
  toolCalls: readonly (AgentToolCall | AgentToolCallRecord)[],
  describeModelVisibleToolOutput?: ModelVisibleToolOutputDescriber,
): string {
  const lines = [header];
  for (const toolCall of [...toolCalls].sort((left, right) => left.deferralOrder - right.deferralOrder)) {
    const outcome = truncateNoteOutcome(describeNoteOutcome(toolCall, describeModelVisibleToolOutput));
    lines.push(`- ${toolCall.toolName} ${toolCall.arguments} -> ${toolCall.status}: ${outcome}`);
  }
  lines.push(turnFailureNoteFooter);
  return lines.join("\n");
}

/** The runner's verified model-visible outcome of one final record, or else the note's fallback outcome. */
function describeNoteOutcome(
  toolCall: AgentToolCall | AgentToolCallRecord,
  describeModelVisibleToolOutput: ModelVisibleToolOutputDescriber | undefined,
): string {
  const fallback = describeNoteFallbackOutcome(toolCall);
  const modelVisibleOutput: unknown = describeModelVisibleToolOutput?.(toolCall);
  return typeof modelVisibleOutput === "string" ? modelVisibleOutput : fallback;
}

/** The placeholder for a succeeded record, else its outcome text, alike in every core. */
function describeNoteFallbackOutcome(toolCall: AgentToolCall | AgentToolCallRecord): string {
  switch (toolCall.status) {
    case "succeeded":
      return omittedOutputToolResult;
    // The Go and Python cores treat an empty message as missing.
    case "failed":
      return `The tool call failed: ${toolCall.error || "unknown error"}`;
    case "rejected":
      return toolCall.rejectionMessage || defaultRejectionToolResult;
    default:
      return describeToolCallOutcome(toolCall);
  }
}

/** The well-formed outcome, cut to the note budget with the marker when longer. */
function truncateNoteOutcome(outcome: string): string {
  return truncateWellFormedUtf8Text(outcome, toolCallNoteMaxOutputBytes, toolCallNoteTruncationMarker);
}

/** The well-formed text, cut to `maxBytes` UTF-8 bytes with the filled-in `markerTemplate` when longer. */
function truncateWellFormedUtf8Text(text: string, maxBytes: number, markerTemplate: string): string {
  // Every core cuts the same text: lone surrogates become U+FFFD, 3 bytes each.
  // Only the kept prefix is copied; the rest is only counted.
  let keptText = "";
  let totalBytes = 0;
  let keptBytes = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index) ?? 0;
    const unitCount = codePoint > 0xffff ? 2 : 1;
    const isLoneSurrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
    totalBytes += isLoneSurrogate ? 3 : utf8CodePointSize(codePoint);
    if (totalBytes <= maxBytes) {
      keptText += isLoneSurrogate ? "\ufffd" : text.slice(index, index + unitCount);
      keptBytes = totalBytes;
    }
    index += unitCount;
  }
  if (totalBytes <= maxBytes) {
    return keptText;
  }
  const marker = markerTemplate
    .replace("{omitted_bytes}", String(totalBytes - keptBytes))
    .replace("{total_bytes}", String(totalBytes));
  return keptText + marker;
}

function utf8CodePointSize(codePoint: number): number {
  if (codePoint < 0x80) {
    return 1;
  }
  if (codePoint < 0x800) {
    return 2;
  }
  if (codePoint < 0x10000) {
    return 3;
  }
  return 4;
}

/**
 * Returns the tool result text a runner shows the model for a final tool call record.
 *
 * Use it when resuming a framework whose tool result must be text. A runner whose framework has a
 * native rejection, such as a rejection message argument, may pass `rejectionMessage` there instead.
 * The texts match the Python core's `describe_tool_call_outcome`.
 *
 * @example
 * ```ts
 * const record = turn.recordedToolCall(pendingCallId);
 * if (record !== undefined && isFinalToolCallStatus(record.status)) {
 *   frameworkToolResult = describeToolCallOutcome(record);
 * }
 * ```
 *
 * Changed in 0.6.18: an `outcome_unknown` record whose last tool Step attempt threw an error,
 * {@link AgentToolCall.toolStepThrew}, gets {@link outcomeUnknownThrownErrorToolResult} with the error.
 *
 * @param toolCall - Record whose status is final.
 * @returns The output for `succeeded`; `The tool call failed: <error>` for `failed`; the rejection
 * message, or {@link defaultRejectionToolResult}, for `rejected`. For `outcome_unknown`,
 * {@link outcomeUnknownThrownErrorToolResult} with the record's error cut to {@link outcomeUnknownErrorMaxBytes}
 * when {@link AgentToolCall.toolStepThrew} is `true` and the error is not `null`, otherwise
 * {@link outcomeUnknownToolResult}.
 * @throws {TypeError} When the record status is not final.
 */
export function describeToolCallOutcome(toolCall: AgentToolCall | AgentToolCallRecord): string {
  switch (toolCall.status) {
    case "succeeded":
      return toolCall.output ?? "";
    case "failed":
      return `The tool call failed: ${toolCall.error ?? "unknown error"}`;
    case "rejected":
      return toolCall.rejectionMessage ?? defaultRejectionToolResult;
    case "outcome_unknown":
      return describeOutcomeUnknown(toolCall);
    case "awaiting_approval":
    case "approved":
    case "awaiting_answer":
    case "waiting_for_timer":
    case "waiting_for_task":
      throw new TypeError(`tool call ${toolCall.toolCallId} has no final outcome yet`);
  }
}

function describeOutcomeUnknown(toolCall: AgentToolCall | AgentToolCallRecord): string {
  if (toolCall.toolStepThrew !== true || toolCall.error === null) {
    return outcomeUnknownToolResult;
  }
  const error = truncateWellFormedUtf8Text(
    toolCall.error,
    outcomeUnknownErrorMaxBytes,
    outcomeUnknownErrorTruncationMarker,
  );
  // A function replacement keeps "$" patterns in the error text literal.
  return outcomeUnknownThrownErrorToolResult.replace("{error}", () => error);
}
