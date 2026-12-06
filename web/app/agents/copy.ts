// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { DEFINITION_CHANGED_RECONFIRM_OPERATION } from '../catalog/definitionContract';
import type { ToolCallState } from './sessionModel';

/** Every string the session view and its cards can say, in one table. */
export const SESSION_COPY = {
  tabCanvas: 'Canvas',
  tabSession: 'Session',
  tabsLabel: 'Run views',
  loading: 'Reading the session…',
  reload: 'Reload',
  forkSession: 'Fork session',
  forkSessionTitle: 'Start a new session from a copy of this one as it is now',
  forkFromMessage: 'Fork from this message',
  forkFromMessageTitle: 'Start a new session from a copy of this one at the end of this turn',
  user: 'User',
  assistant: 'Agent',
  noMessages: 'The session has no messages yet.',
  readFailed(reason: string): string {
    return `The session could not be read: ${reason}. The conversation is not shown, because it would look empty.`;
  },
  missingHeading: 'Some of this session could not be read',
  encryptedHeading(count: number): string {
    return count === 1
      ? '1 session value is encrypted and shown locked'
      : `${count} session values are encrypted and shown locked`;
  },
  settingsEncrypted:
    'The session settings are encrypted and could not be decrypted in this browser, so they cannot be edited here.',
  settingsNeedCodec: 'These settings are encrypted. Set a codec endpoint in Settings to save them encrypted.',
  plaintextWrites: 'Without a codec endpoint, what this page sends, such as messages and approvals, is stored in plaintext.',
  encryptedWrites: 'Messages, approvals, answers, and settings are encrypted in your browser with the codec endpoint.',
  noInputAction(rpcName: string): string {
    return `This Flow's definition declares the ${rpcName} Action with no input, so Dex Web cannot send it what it needs.`;
  },
  steerDraftDropped:
    'The message draft held text decrypted with the previous codec endpoint, so it was cleared. Write it again.',
  resultUnreadable:
    'The request reached the session, but this browser could not read its encrypted answer. Check the session after it reloads before you try again.',
  emptyMessage: 'Type a message first.',
  invalidSenderName: 'The sender name must have at most 64 characters, with no control, format, or line break characters.',
  settingsUnavailable: 'The session settings could not be loaded, so they cannot be edited here.',
  stale: 'Showing the last answer. The latest read failed:',
  pastCallsNote:
    'A session deletes its tool call records when a turn ends. Past calls inside the loaded Flow history show their record. Older calls show only what the message text keeps: no effect class, approval decision, or outcome unknown.',
  earlierMessages(count: number): string {
    return count === 1 ? 'Show earlier messages (1 stored chunk)' : `Show earlier messages (${count} stored chunks)`;
  },
  deletedBefore(sequence: number): string {
    return `Messages before ${sequence} were deleted by the session's retention.`;
  },
  chunkUnreadable(count: number): string {
    return count === 1 ? '1 stored chunk of earlier messages could not be read.' : `${count} stored chunks of earlier messages could not be read.`;
  },
  usageHeading: 'Usage',
  usage(input: number, output: number, cached: number, reasoning: number, calls: number): string {
    const reasoningPart = reasoning > 0 ? ` · ${reasoning.toLocaleString()} reasoning` : '';
    return `${calls} model ${calls === 1 ? 'call' : 'calls'} · ${input.toLocaleString()} input · ${output.toLocaleString()} output · ${cached.toLocaleString()} cached${reasoningPart} tokens`;
  },
  sessionStatus: {
    waiting_for_user_message: 'Waiting for a message',
    running_model: 'Model running',
    running_tools: 'Running tools',
    compacting_context: 'Compacting context',
    failed: 'Failed',
  } as Record<string, string>,
  waitingForApproval(count: number): string {
    return count === 1 ? 'Waiting for approval' : `${count} calls waiting for approval`;
  },
  waitingForAnswer(count: number): string {
    return count === 1 ? 'Waiting for an answer' : `${count} questions waiting for an answer`;
  },
  turn(turnId: string): string {
    return turnId.replace(/^turn-/, 'Turn ');
  },
  lastTurnError: 'Last turn error',
  writtenBy: 'Written by',
  steerLabel: 'Message to the agent',
  senderNameLabel: 'Your name',
  senderNamePlaceholder: 'Optional',
  senderNameTitle: 'Shown with your messages to the agent and to everyone in the session, and with your approvals and answers.',
  dexNote: 'Dex note',
  dexNoteTitle: 'The session wrote this message for the model. No user typed it.',
  dexNoteSummary(origin: string): string {
    switch (origin) {
      case 'turn_steered_note': return 'The turn was steered after these tool calls ran';
      case 'turn_cancelled_note': return 'The turn was stopped after these tool calls ran';
      case 'turn_failure_note': return 'The turn failed after these tool calls ran';
      case 'plan_execution': return 'Running the approved plan';
      default: return `The session wrote this message (${origin})`;
    }
  },
  showMore: 'Show more',
  showLess: 'Show less',
  jumpToLatest: 'Jump to latest',
  showWaitingCall: 'Show the waiting call',
  steerPlaceholder: 'Tell the agent what to do instead',
  composerIdlePlaceholder: 'Message the agent',
  composerRunningPlaceholder: 'Queue a message for the next turn, or steer this one',
  composerWorkingAsPlaceholder(permission: string): string {
    return `Work as ${permission} to message the agent`;
  },
  steer: 'Steer',
  send: 'Send',
  queue: 'Queue',
  steerIdleNote: 'No turn is running, so this message starts the next turn.',
  composerKeysHint(action: 'send' | 'queue' | 'steer'): string {
    const verb = action === 'send' ? 'sends' : action === 'queue' ? 'queues' : 'steers';
    return `Enter ${verb}; Shift+Enter adds a line.`;
  },
  composerTouchKeysHint(action: 'send' | 'queue' | 'steer'): string {
    const button = action === 'send' ? 'Send' : action === 'queue' ? 'Queue' : 'Steer';
    return `Enter adds a line; tap ${button} to send.`;
  },
  runningNote: 'Queue keeps the message for the next turn. Steer ends this turn at its next safe point and starts a new one with it.',
  queued: 'Message queued. It starts the next turn after this one ends.',
  sendRefused: 'The session did not take the message (send_user_message returned false). Reload to see why.',
  noSessionRPC(rpcName: string): string {
    return `This Flow's definition is not a Dex Agents session graph with the ${rpcName} RPC.`;
  },
  noSessionActions: "This Flow's definition declares no session Actions, so Dex Web cannot tell which permission sends messages.",

  // Session settings.
  settingsHeading: 'Session settings',
  settingsNone: 'None',
  settingsLabel: 'Session settings JSON',
  settingsNoSecrets: 'Settings are stored in the session and shown to everyone who can read it. Never put a secret in them; name a credential the Worker resolves instead.',
  settingsReplace: 'Saving replaces every setting. {} clears them.',
  settingsNextTurn: 'A running turn keeps the settings it started with. The change applies from the next turn.',
  settingsSave: 'Save settings',
  settingsSaving: 'Saving…',
  settingsReset: 'Discard changes',
  settingsSaved: 'Settings saved. They apply from the next turn.',
  settingsRefused: 'The session did not take the settings (update_session_settings returned false): it has not initialized yet. Try again in a moment.',
  settingsChangedElsewhere: 'The stored settings changed while you were editing. Discard changes to see them.',
  settingsNotObject: 'Settings must be one JSON object, such as {"model": "gpt-5-mini"}.',
  settingsNotJSON(reason: string): string {
    return `Settings are not valid JSON: ${reason}`;
  },
  settingsTooLarge(size: number, limit: number): string {
    return `Settings are ${size.toLocaleString()} bytes of compact JSON. The limit is ${limit.toLocaleString()} bytes.`;
  },

  stop: 'Stop turn',
  stopping: 'Stopping…',
  sending: 'Sending…',
  noActiveTurn: 'No turn is running.',
  noTurnControl: 'This turn does not accept steering or stopping.',
  tellAgentPrefix(toolName: string, toolCallId: string): string {
    return `About ${toolName} (${toolCallId}): `;
  },
  steered: 'Message sent.',
  stopped: 'Stop requested. The turn ends after any tool call that has started.',
  refused(rpcName: string): string {
    return `The session did not take this request (${rpcName} returned false). Reload to see why.`;
  },
  noAction(rpcName: string): string {
    return `This Flow's definition declares no ${rpcName} Action.`;
  },
  closed: 'The session is closed.',
  chooseWorkingAs(permission: string): string {
    return `Choose Working as ${permission} to act.`;
  },
  workAs(permission: string): string {
    return `Work as ${permission}`;
  },
  workAsToAct: 'to act here.',
  workingAsLabel: 'Working as',
  workingAsAnyone: 'Anyone',
  actingAs(permission: string): string {
    return `Acting as ${permission}`;
  },
  changeWorkingAs: 'Change Working as',
  busy: 'The session is busy. Try again.',
  definitionChanged: DEFINITION_CHANGED_RECONFIRM_OPERATION,
  definitionUnavailable: 'The Flow definition is loading or could not be loaded, so nothing was sent. Try again once it loads.',
  definitionLoading: 'The Flow definition is loading.',
  noWorker: 'No Worker is connected to run this. Try again when Workers are back.',
  goReduced:
    'This session runs on Go Workers, which have no questions, steering, or stopping. The view shows messages, tool calls, approvals, and usage.',

  // Tool call cards.
  arguments: 'Arguments',
  output: 'Output',
  error: 'Error',
  effect: {
    read: 'read',
    idempotent_write: 'idempotent write',
    non_idempotent_write: 'non-idempotent write',
    unclassified: 'unclassified',
  } as Record<string, string>,
  toolCallId: 'Tool call ID',
  state: {
    awaiting_approval: 'waiting for approval',
    awaiting_answer: 'waiting for an answer',
    deciding: 'decision recorded',
    queued: 'queued for a Worker',
    write_queued: 'waiting for an earlier write',
    recording: 'recording the result',
    running: 'running',
    retrying: 'retrying',
    waiting: 'waiting',
    done: 'done',
    failed: 'failed',
    outcome_unknown: 'outcome unknown',
    skipped: 'skipped',
    rejected: 'rejected',
    cancelled: 'not run',
    returned: 'returned',
    no_result: 'no result kept',
  } satisfies Record<ToolCallState, string>,
  attempt(attempt: number | undefined, maxAttempts: number | undefined): string {
    if (attempt === undefined) return '';
    return maxAttempts === undefined ? `Attempt ${attempt}.` : `Attempt ${attempt} of ${maxAttempts}.`;
  },
  queuedDetail(reason: string | undefined, waited: string, attempt: number | undefined): string {
    const ranBefore = attempt !== undefined && attempt > 1;
    const notRun = ranBefore ? 'An earlier attempt failed.' : 'It has not run.';
    const wait = waited ? ` for ${waited}` : '';
    if (reason === 'locks') return `Waiting for locks${wait}. ${notRun}`;
    if (reason === 'supporting_worker') return `Waiting for a Worker that supports this Step type${wait}. ${notRun}`;
    return `Waiting for a Worker${wait}. ${notRun}`;
  },
  startingDetail: 'No Step is active for it right now.',
  recordingDetail(stepType: string): string {
    return `Its attempts ended without a result, so it may have run. ${stepType} will record the outcome.`;
  },
  runningDetail: 'A Worker is running it.',
  retryingDetail(at: string): string {
    return at ? `The previous attempt failed. The next starts at ${at}.` : 'The previous attempt failed. The next starts after a backoff.';
  },
  decidingDetail: 'The decision is recorded. The turn picks it up next.',
  outcomeUnknownDetail:
    'It may have run. Check the system it writes to, then tell the agent what happened.',
  tellAgent: 'Tell the agent',
  skippedDetail: 'It did not run.',
  skippedAfterWriteDetail: 'It did not run, because an earlier write of this turn did not succeed.',
  writeQueuedDetail: 'It runs after the earlier writes of this turn succeed.',
  cancelledDetail(reason: string | null | undefined): string {
    if (reason === 'steered') return 'It did not run: a steered message replaced the turn.';
    if (reason === 'turn_cancelled') return 'It did not run: the turn was stopped.';
    return 'It did not run.';
  },
  rejectedDetail(message: string | null | undefined, resolverName?: string | null): string {
    const rejected = resolverName ? `Rejected by ${resolverName}.` : 'Rejected.';
    return message ? `${rejected} The agent was told: “${message}”` : `${rejected} It did not run.`;
  },
  waitingDetail: 'It waits for a Timer or a remote task.',
  approvedNote(resolverName?: string | null): string {
    return resolverName ? `Approved by ${resolverName}.` : 'Approved.';
  },
  autoApprovedNote(label: string): string {
    return label ? `Auto-approved · ${label}.` : 'Auto-approved.';
  },
  answeredNote(resolverName: string): string {
    return `Answered by ${resolverName}.`;
  },
  noResultDetail: 'The message text keeps no result for this call.',

  // Approval and question cards.
  approve: 'Approve',
  reject: 'Reject',
  rejectHeading: 'Reject this call',
  rejectReasonLabel: 'Tell the agent why (optional)',
  confirmReject: 'Reject',
  cancel: 'Cancel',
  working: 'Working…',
  answer: 'Answer',
  answerLabel: 'Your answer',
  decline: 'Decline',
  deadline(at: string, remaining: string): string {
    return remaining ? `Rejected automatically at ${at} (in ${remaining}).` : `Rejected automatically at ${at}.`;
  },
  deadlinePassed: 'Its deadline has passed. The session rejects it.',
  alreadyHandled: 'Already handled. Someone else answered this, or its deadline passed. Showing the latest state.',
  rememberApprovePrefix: 'Approve, and don’t ask again for',
  rememberApproveSuffix: 'in this session',
  rememberRefused:
    'The session did not add this rule, or someone else answered first. If the call still waits, approve it once instead.',

  // Approval mode control and rules in the composer.
  approvalModeTitle: 'Approval mode',
  approvalModeButton(label: string): string {
    return `Approvals: ${label}`;
  },
  askEveryTime: 'Ask every time',
  askEveryTimeDescription: 'Every call that needs approval waits for a person.',
  approvalModeNotOffered(mode: string): string {
    return `The stored mode “${mode}” is no longer offered, so every call asks a person.`;
  },
  approvalModeAllWarning:
    'With this mode, tools run without a person approving them, on the machine where the agent runs.',
  approvalModeConfirm(label: string): string {
    return `Switch to ${label}`;
  },
  approvalModeChanging: 'Changing…',
  approvalRulesHeading: 'Don’t ask again in this session',
  approvalRulesEmpty: 'No rules yet. Add one when you approve a call.',
  approvalRuleCreatedBy(name: string): string {
    return `Added by ${name}`;
  },
  approvalRuleEveryCall: 'every call',
  approvalRuleUnknownKind: 'A rule of a kind this page does not know',
  removeApprovalRule: 'Remove',
  removeApprovalRuleLabel(rule: string): string {
    return `Remove the rule for ${rule}`;
  },
  close: 'Close',
} as const;
