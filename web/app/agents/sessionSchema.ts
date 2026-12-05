// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import type { V2CatalogEntry } from '@/lib/types';
import { SESSION_COPY } from './copy';

/** Names Dex Web reads by name; the Dex Web reference states the compatibility rule. */
export const SESSION_ATTRIBUTE = {
  state: 'AgentState',
  messages: 'AgentMessages',
  messageChunks: 'AgentMessageChunks',
  messageIndex: 'AgentMessageIndex',
  toolCalls: 'AgentToolCalls',
  pendingInterrupts: 'PendingInterrupts',
  usage: 'AgentUsage',
  sessionSettings: 'SessionSettings',
  /** Optional: a session graph from before approval modes does not declare it. */
  approvalPolicy: 'ApprovalPolicy',
} as const;

/** A Flow shows the Session tab only when its graph declares all of these. */
export const REQUIRED_SESSION_ATTRIBUTES = [
  SESSION_ATTRIBUTE.state,
  SESSION_ATTRIBUTE.messages,
  SESSION_ATTRIBUTE.toolCalls,
  SESSION_ATTRIBUTE.pendingInterrupts,
] as const;

export const SESSION_RPC = {
  resolveInterrupt: 'resolve_interrupt',
  answerQuestion: 'answer_question',
  steerUserMessage: 'steer_user_message',
  cancelTurn: 'cancel_turn',
  sendUserMessage: 'send_user_message',
  updateSessionSettings: 'update_session_settings',
  setApprovalPolicy: 'set_approval_policy',
} as const;

/** The approval mode every session offers; a stored mode that is not offered counts as it. */
export const ASK_APPROVAL_MODE = 'ask';
/** The mode that approves every call above the floor, so choosing it asks for confirmation first. */
export const ALL_APPROVAL_MODE = 'all';
/** The ApprovalPolicy layout this view reads; a Worker treats any other version as ask. */
export const APPROVAL_POLICY_VERSION = 1;
/** The resolve_interrupt input that approves and adds a rule at once. */
export const REMEMBER_RULE_KIND_INPUT = 'remember_rule_kind';
export type ApprovalRuleKind = 'tool' | 'exact_argument';

/** Step types whose input is one tool call ID. */
export const TOOL_CALL_STEP_TYPES: readonly string[] = ['CallTool', 'CallSingleAttemptTool', 'PollToolTask'];
/** Step types that record a tool call's failure; their input is the tool call ID too. */
export const TOOL_CALL_RECOVERY_STEP_TYPES: readonly string[] = ['RecordToolFailure', 'RecordToolOutcomeUnknown'];
export const APPROVAL_STEP_TYPE = 'AwaitToolApproval';
/** The Step a session waits in between turns. */
export const AWAIT_USER_MESSAGE_STEP_TYPE = 'AwaitUserMessage';
export const QUESTION_STEP_TYPE = 'AwaitQuestionAnswer';

/**
 * Start of the error of a failed call whose tool never ran. Records from before the skipped marker,
 * and calls whose tool Step failed before the tool ran, are read as skipped by this prefix.
 */
export const TOOL_CALL_NOT_RUN_PREFIX = 'the tool did not run, so it is safe to call again';

export interface AgentSessionSchema {
  language: string;
  resolveInterrupt?: FlowV2Action;
  answerQuestion?: FlowV2Action;
  steerUserMessage?: FlowV2Action;
  cancelTurn?: FlowV2Action;
  /** Absent in a session graph from before approval modes. */
  setApprovalPolicy?: FlowV2Action;
  /** False for a session Flow without the question Step, such as a Go session. */
  hasQuestions: boolean;
  /** The RPCs the graph declares; sending and settings need theirs. */
  rpcNames: readonly string[];
  /** The definition revision these Actions came from; every session request names it. */
  definitionRevision: string;
  /** Set while a newer read of the definition runs or failed; session requests send nothing until it loads. */
  definitionLoadError: string;
}

/**
 * The session schema of a v2 catalog entry, or null when the Flow is not a Dex Agents session.
 *
 * Dex Web's server reads the session parts from the graph with loadAgentSession in
 * web/flow_rendering_agent_session.go, which also guards the session routes, so both use one rule.
 */
export function agentSessionSchema(
  entry: (V2CatalogEntry & { definitionLoadError?: string; isDefinitionLoading?: boolean }) | null | undefined,
): AgentSessionSchema | null {
  const session = entry?.agentSession;
  if (!entry || !session) return null;
  const action = (rpcName: string) => entry.definition.actions.find((candidate) => candidate.rpcName === rpcName);
  return {
    language: session.language,
    resolveInterrupt: action(SESSION_RPC.resolveInterrupt),
    answerQuestion: action(SESSION_RPC.answerQuestion),
    steerUserMessage: action(SESSION_RPC.steerUserMessage),
    cancelTurn: action(SESSION_RPC.cancelTurn),
    setApprovalPolicy: action(SESSION_RPC.setApprovalPolicy),
    hasQuestions: session.hasQuestions,
    rpcNames: session.rpcNames,
    definitionRevision: entry.definitionRevision ?? '',
    definitionLoadError: entry.definitionLoadError || (entry.isDefinitionLoading ? SESSION_COPY.definitionLoading : ''),
  };
}

/** The session Actions the Session tab sends; the generic Actions list leaves them out. */
export const SESSION_TAB_ACTION_RPCS: readonly string[] = [
  SESSION_RPC.resolveInterrupt,
  SESSION_RPC.answerQuestion,
  SESSION_RPC.steerUserMessage,
  SESSION_RPC.cancelTurn,
  SESSION_RPC.setApprovalPolicy,
];

/** A session's Actions for the generic list: every Action its Flow declares except those the Session tab sends. */
export function sessionActionsForGenericList(actions: readonly FlowV2Action[]): FlowV2Action[] {
  return actions.filter((action) => !SESSION_TAB_ACTION_RPCS.includes(action.rpcName));
}

export interface AgentStateRecord {
  status: string;
  turnCount: number;
  activeTurnId: string | null;
  lastTurnError: string | null;
  acceptsTurnControl: boolean;
  /** The modes the Worker offers besides ask; empty when the session offers none. */
  approvalModes?: ApprovalModeDescriptor[];
}

export interface ApprovalModeDescriptor {
  mode: string;
  label: string;
  /** What the mode covers, such as "Covers: Write, Edit". */
  description: string;
}

export interface AgentApprovalRuleRecord {
  ruleId: string;
  /** `tool` or `exact_argument`; any other kind shows as raw text. */
  kind: string;
  toolName: string;
  argumentValue: string | null;
  createdBy: string | null;
  createdAt: string | null;
  /** The rule as stored, shown for a kind this view does not know. */
  rawText: string;
}

export interface AgentApprovalPolicyRecord {
  version: number;
  mode: string;
  rules: AgentApprovalRuleRecord[];
}

/** How the session approved a call without a person. */
export interface AgentAutoApprovalRecord {
  source: string;
  ruleId: string | null;
  mode: string | null;
  reason: string | null;
}

export interface AgentMessageRecord {
  sequence: number;
  turnId: string;
  role: string;
  text: string | null;
  toolCallId: string | null;
  toolName: string | null;
  toolArguments: string | null;
  toolOutput: string | null;
  createdAt: string | null;
  /** The name the sender declared, not verified; null when none. */
  senderName?: string | null;
  /** Why the session wrote this message itself, such as `turn_steered_note`; null for typed text. */
  origin?: string | null;
  /** The framework made this assistant message up, not a model; the view hides it. */
  isFrameworkSynthetic?: boolean;
}

export interface AgentToolCallRecord {
  toolCallId: string;
  turnId: string;
  toolName: string;
  arguments: string;
  effect: string;
  requiresApproval: boolean;
  status: string;
  output: string | null;
  error: string | null;
  rejectionMessage: string | null;
  /** The name the person who decided the call declared; null when none. */
  resolverName?: string | null;
  deferralOrder: number;
  cancellationReason: string | null;
  inputQuestion: string | null;
  waitUntil: string | null;
  taskId: string | null;
  /** Write ordering skipped the call because an earlier write of its turn did not succeed. */
  skipped: boolean;
  /** The call waits for an earlier write of its turn; no Step runs it yet. */
  writeQueued: boolean;
  /** The argument an exact-argument rule matches, such as `command`; null when the tool has none. */
  approvalRuleArgument?: string | null;
  /** Set when a rule or a mode approved the call without a person. */
  autoApproval?: AgentAutoApprovalRecord | null;
}

export interface AgentInterruptRecord {
  interruptId: string;
  kind: string;
  toolCallId: string;
  toolName: string;
  arguments: string;
  createdAt: string | null;
  deadline: string | null;
  question: string | null;
  choices: string[];
  allowsFreeText: boolean;
}

export interface AgentUsageRecord {
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
}

export interface AgentMessageIndexRecord {
  firstSequence: number;
  windowFirstSequence: number;
  chunkCount: number;
}

type Data = Record<string, unknown>;

function isData(value: unknown): value is Data {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return Number(value);
  return null;
}

export function decodeAgentState(value: unknown): AgentStateRecord | null {
  if (!isData(value) || typeof value.status !== 'string') return null;
  return {
    status: value.status,
    turnCount: integer(value.turn_count) ?? 0,
    activeTurnId: text(value.active_turn_id),
    lastTurnError: text(value.last_turn_error),
    acceptsTurnControl: value.accepts_turn_control === true,
    approvalModes: decodeApprovalModes(value.approval_modes),
  };
}

function decodeApprovalModes(value: unknown): ApprovalModeDescriptor[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isData(item)) return [];
    const mode = text(item.mode);
    if (!mode || mode === ASK_APPROVAL_MODE) return [];
    return [{ mode, label: text(item.label) || mode, description: text(item.description) ?? '' }];
  });
}

/** Decodes the ApprovalPolicy Attribute; a rule without an ID is dropped, since it cannot be removed. */
export function decodeApprovalPolicy(value: unknown): AgentApprovalPolicyRecord | null {
  if (!isData(value)) return null;
  const rules = Array.isArray(value.rules) ? value.rules : [];
  return {
    version: integer(value.version) ?? 0,
    mode: text(value.mode) ?? ASK_APPROVAL_MODE,
    rules: rules.flatMap((rule) => {
      if (!isData(rule)) return [];
      const ruleId = text(rule.rule_id);
      if (!ruleId) return [];
      return [{
        ruleId,
        kind: text(rule.kind) ?? '',
        toolName: text(rule.tool_name) ?? '',
        argumentValue: text(rule.argument_value),
        createdBy: text(rule.created_by),
        createdAt: text(rule.created_at),
        rawText: JSON.stringify(rule),
      }];
    }),
  };
}

function decodeAutoApproval(value: unknown): AgentAutoApprovalRecord | null {
  if (!isData(value)) return null;
  const source = text(value.source);
  if (!source) return null;
  return { source, ruleId: text(value.rule_id), mode: text(value.mode), reason: text(value.reason) };
}

export function decodeAgentMessage(value: unknown): AgentMessageRecord | null {
  if (!isData(value)) return null;
  const sequence = integer(value.sequence);
  if (sequence === null || typeof value.role !== 'string') return null;
  return {
    sequence,
    turnId: text(value.turn_id) ?? '',
    role: value.role,
    text: text(value.text),
    toolCallId: text(value.tool_call_id),
    toolName: text(value.tool_name),
    toolArguments: text(value.tool_arguments),
    toolOutput: text(value.tool_output),
    createdAt: text(value.created_at),
    senderName: text(value.sender_name),
    origin: text(value.origin),
    isFrameworkSynthetic: value.role === 'assistant' && isSyntheticClaudeTranscriptItem(value.framework_item),
  };
}

/** Claude Code marks an entry it wrote itself, such as "No response requested.", with this model. */
const CLAUDE_SYNTHETIC_MODEL = '<synthetic>';

/** True when a Claude transcript item holds assistant entries and Claude Code wrote every one itself. */
function isSyntheticClaudeTranscriptItem(frameworkItem: unknown): boolean {
  // The cheap check skips parsing the many items without the marker.
  if (typeof frameworkItem !== 'string' || !frameworkItem.includes(CLAUDE_SYNTHETIC_MODEL)) return false;
  let item: unknown;
  try {
    item = JSON.parse(frameworkItem);
  } catch {
    return false;
  }
  if (!isData(item) || item.kind !== 'claude_transcript' || !Array.isArray(item.entries)) return false;
  const assistantEntries = item.entries.filter((entry) => isData(entry) && entry.type === 'assistant') as Data[];
  return assistantEntries.length > 0
    && assistantEntries.every((entry) => isData(entry.message) && entry.message.model === CLAUDE_SYNTHETIC_MODEL);
}

export function decodeAgentMessageChunk(value: unknown): AgentMessageRecord[] | null {
  if (!isData(value) || !Array.isArray(value.messages)) return null;
  const messages = value.messages.map(decodeAgentMessage);
  return messages.every((message) => message !== null) ? messages as AgentMessageRecord[] : null;
}

export function decodeAgentToolCall(value: unknown): AgentToolCallRecord | null {
  if (!isData(value)) return null;
  const toolCallId = text(value.tool_call_id);
  const toolName = text(value.tool_name);
  const status = text(value.status);
  if (!toolCallId || toolName === null || status === null) return null;
  return {
    toolCallId,
    turnId: text(value.turn_id) ?? '',
    toolName,
    arguments: text(value.arguments) ?? '',
    effect: text(value.effect) ?? '',
    requiresApproval: value.requires_approval === true,
    status,
    output: text(value.output),
    error: text(value.error),
    rejectionMessage: text(value.rejection_message),
    resolverName: text(value.resolver_name),
    deferralOrder: integer(value.deferral_order) ?? 0,
    cancellationReason: text(value.cancellation_reason),
    inputQuestion: text(value.input_question),
    waitUntil: text(value.wait_until),
    taskId: text(value.task_id),
    skipped: value.skipped === true,
    writeQueued: value.write_queued === true,
    approvalRuleArgument: text(value.approval_rule_argument),
    autoApproval: decodeAutoApproval(value.auto_approval),
  };
}

export function decodePendingInterrupts(value: unknown): AgentInterruptRecord[] | null {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const interrupts: AgentInterruptRecord[] = [];
  for (const item of value) {
    if (!isData(item)) return null;
    const interruptId = text(item.interrupt_id);
    const kind = text(item.kind);
    if (!interruptId || !kind) return null;
    interrupts.push({
      interruptId,
      kind,
      toolCallId: text(item.tool_call_id) ?? '',
      toolName: text(item.tool_name) ?? '',
      arguments: text(item.arguments) ?? '',
      createdAt: text(item.created_at),
      deadline: text(item.deadline),
      question: text(item.question),
      choices: Array.isArray(item.choices) ? item.choices.filter((choice): choice is string => typeof choice === 'string') : [],
      allowsFreeText: item.allows_free_text !== false,
    });
  }
  return interrupts;
}

/** Decodes the SessionSettings Attribute: one JSON object. */
export function decodeSessionSettings(value: unknown): Record<string, unknown> | null {
  return isData(value) ? value : null;
}

export function decodeAgentUsage(value: unknown): AgentUsageRecord | null {
  if (!isData(value)) return null;
  return {
    modelCalls: integer(value.model_calls) ?? 0,
    inputTokens: integer(value.input_tokens) ?? 0,
    outputTokens: integer(value.output_tokens) ?? 0,
    cachedInputTokens: integer(value.cached_input_tokens) ?? 0,
    reasoningTokens: integer(value.reasoning_tokens) ?? 0,
  };
}

export function decodeAgentMessageIndex(value: unknown): AgentMessageIndexRecord | null {
  if (!isData(value)) return null;
  const firstSequence = integer(value.first_sequence);
  const windowFirstSequence = integer(value.window_first_sequence);
  if (firstSequence === null || windowFirstSequence === null) return null;
  return {
    firstSequence,
    windowFirstSequence,
    chunkCount: Array.isArray(value.chunks) ? value.chunks.length : 0,
  };
}

/** Splits an AttributeMap key such as "AgentToolCalls/RunModel-2-0" into name and instance. */
export function attributeMapInstance(key: string, attributeName: string): string | null {
  const prefix = `${attributeName}/`;
  return key.startsWith(prefix) ? key.slice(prefix.length) : null;
}
