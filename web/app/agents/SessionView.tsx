// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  Bot,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Gauge,
  GitFork,
  History,
  Info,
  Layers,
  Lock,
  MessageSquare,
  NotebookText,
  RotateCw,
  ShieldAlert,
  Sparkles,
  UserRound,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { supportsRunHistoryForks } from '@/lib/serverInfo';
import { useWebCatalog } from '../catalog/WebCatalogProvider';
import { isOpenFlowStatusCode } from '../work-queue/liveness';
import type { SettledOutcome } from './ApprovalCard';
import { SESSION_COPY } from './copy';
import { InterruptControls, useSessionActionInvoker } from './InterruptControls';
import type { SessionControlContext } from './sessionActions';
import { SessionComposer } from './SessionComposer';
import { SessionForkDialog } from './SessionForkDialog';
import { forkEventIdOf, latestSessionForkPoint, type SessionForkPoint } from './sessionFork';
import { EncryptedSessionNotice } from './EncryptedSessionNotice';
import type { ConversationItem, SessionSettingsAccess, ToolCallView } from './sessionModel';
import { lockedSessionValueReason } from './sessionPayloads';
import { sessionActionPermission, sessionRouteBlockedReason, type SessionRouteContext } from './sessionRequests';
import { SESSION_RPC, type AgentSessionSchema } from './sessionSchema';
import { SessionSettingsPanel } from './SessionSettingsPanel';
import { ToolCallCard } from './ToolCallCard';
import { useAgentSession, type LoadedAgentSession } from './useAgentSession';
import type { PayloadDecodeStore } from '@/lib/payloadCodec';
import { useCodecEndpointNeedsLocalNetworkAccess, usePayloadCodec } from '../payloadCodecContext';
import { useSessionStreamScroll } from './useSessionStreamScroll';
import { WorkingAsChoiceProvider, type WorkingAsChoice } from './WorkingAsChoice';
import './session.css';

/** The Session tab: one conversation with each tool call inline, and Steer and Stop below. */
export function SessionView({
  flowType,
  flowId,
  schema,
  reloadKey,
  workQueuePermissions,
  onChooseWorkingAs,
  workingAsPermission = '',
  workingAsOptions = [],
  onSessionForked,
}: {
  flowType: string;
  flowId: string;
  schema: AgentSessionSchema;
  reloadKey: number | bigint;
  workQueuePermissions: readonly string[];
  /** Sets Working as from the controls it blocks, so a phone, which hides the run list, can still act. */
  onChooseWorkingAs?: (permission: string) => void;
  /** The permission Working as holds, or '' for Anyone; Acting as names it beside the composer. */
  workingAsPermission?: string;
  /** Every permission the Flow type declares, which Acting as offers under Change. */
  workingAsOptions?: readonly string[];
  /** Opens a session that a fork created; without it, the view offers no fork. */
  onSessionForked?: (sessionId: string, runId: string) => void;
}) {
  const invoke = useSessionActionInvoker(
    flowType, flowId, workQueuePermissions, schema.definitionRevision, schema.definitionLoadError,
  );
  /** The point is pinned when a fork action is clicked; later reads never move it. */
  const [fork, setFork] = useState<PinnedSessionFork | null>(null);
  const { handleDefinitionError, refreshServerProtocolVersion } = useWebCatalog();
  /** Opens the fork dialog when the newest read of the server protocol still supports clone fork. */
  const openFork = (pinnedFork: PinnedSessionFork) => {
    void refreshServerProtocolVersion().then((read) => {
      if (read.isLatest() && supportsRunHistoryForks(read.version)) setFork(pinnedFork);
    });
  };
  const { held, reload, includeChunks, loadEarlierMessages } = useAgentSession(flowId, reloadKey);
  const [steerText, setSteerText] = useState('');
  const { store: payloadStore, codec } = usePayloadCodec();
  /**
   * The decrypted text "Tell the agent" put into the draft: its codec store and fill number; null when none.
   * Only a successful send clears it, since edits cannot prove the text is gone.
   */
  const steerDecryptedFill = useRef<{ store: PayloadDecodeStore; fillNumber: number } | null>(null);
  const latestFillNumber = useRef(0);
  /** Changing it mounts a new text box, so the browser's undo history cannot bring the text back. */
  const [steerBoxKey, setSteerBoxKey] = useState(0);
  const [isSteerDraftDropped, setIsSteerDraftDropped] = useState(false);
  useEffect(() => {
    const fill = steerDecryptedFill.current;
    if (!fill || fill.store === payloadStore) return;
    // Another codec store may not show that plaintext, so the whole draft and its undo history go.
    steerDecryptedFill.current = null;
    setSteerText('');
    setSteerBoxKey((key) => key + 1);
    setIsSteerDraftDropped(true);
  }, [payloadStore]);
  const changeSteerText = (text: string) => {
    setIsSteerDraftDropped(false);
    setSteerText(text);
  };
  const steerDraftSendToken = () => steerDecryptedFill.current?.fillNumber ?? null;
  const forgetSentSteerDraft = (fillNumber: number | null) => {
    if (fillNumber === null) return;
    setSteerBoxKey((key) => key + 1);
    // A fill made while the send ran is not the one sent.
    if (steerDecryptedFill.current?.fillNumber === fillNumber) steerDecryptedFill.current = null;
  };
  /** Kept outside the card: the reload that follows removes the card's own controls. */
  const [handledElsewhere, setHandledElsewhere] = useState<ReadonlySet<string>>(new Set());
  const steerRef = useRef<HTMLTextAreaElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const streamRef = useRef<HTMLDivElement>(null);
  const latestRef = useRef<HTMLDivElement>(null);

  const session = held.value;
  const { isAtLatest, jumpToLatest, showWaitingCall } = useSessionStreamScroll({
    sectionRef,
    streamRef,
    latestRef,
    isLoaded: session !== null,
    followSignature: session ? streamFollowSignature(session) : '',
    waitingCallIds: session ? session.view.waitingCalls.map((call) => call.toolCallId) : [],
  });
  if (!session) {
    return (
      <section className="ses" aria-label={SESSION_COPY.tabSession}>
        {held.liveness === 'unreachable'
          ? (
            <p className="ses-error" role="alert">
              <CircleAlert aria-hidden="true" size={16} />
              <span>{SESSION_COPY.readFailed(held.reason ?? '')}</span>
            </p>
          )
          : <p className="ses-state">{SESSION_COPY.loading}</p>}
        {held.liveness === 'unreachable' && <ReloadButton onReload={reload} />}
      </section>
    );
  }

  const now = Date.now();
  const controlContext: SessionControlContext = {
    isFlowOpen: isOpenFlowStatusCode(session.summary.flowStatusCode),
    workQueuePermissions,
  };
  const routeContext: SessionRouteContext = {
    flowType,
    flowId,
    workQueuePermissions,
    definitionRevision: schema.definitionRevision,
    definitionLoadError: schema.definitionLoadError,
    codec,
    onDefinitionChanged: (error) => { handleDefinitionError(error, [flowType]); },
  };
  const tellAgent = (call: ToolCallView) => {
    latestFillNumber.current += 1;
    steerDecryptedFill.current = { store: payloadStore, fillNumber: latestFillNumber.current };
    setIsSteerDraftDropped(false);
    setSteerText(SESSION_COPY.tellAgentPrefix(call.toolName, call.toolCallId));
    steerRef.current?.focus();
  };

  const settle = (toolCallId: string) => (outcome: SettledOutcome) => {
    if (outcome === 'already_handled') setHandledElsewhere((current) => new Set(current).add(toolCallId));
    reload();
  };
  const renderControls = (call: ToolCallView) => (
    <InterruptControls
      call={call}
      controlContext={controlContext}
      flowId={flowId}
      flowType={flowType}
      isHandledElsewhere={handledElsewhere.has(call.toolCallId)}
      now={now}
      offersApprovalModes={(session.view.state?.approvalModes?.length ?? 0) > 0}
      schema={schema}
      onSettled={settle(call.toolCallId)}
    />
  );

  const { view } = session;
  const settingsBlocked = sessionRouteBlockedReason(schema, SESSION_RPC.updateSessionSettings, controlContext);
  const settingsReadOnly = settingsReadOnlyReason(view.sessionSettingsAccess);
  const sessionForkPoint = latestSessionForkPoint(session);
  // Sending checks this permission, which can differ from the first one Working as lacks.
  const sendPermission = sessionActionPermission(schema);
  // Working as is set where it blocks a control; the tab has no banner or selector of its own.
  const workingAsChoice: WorkingAsChoice | null = onChooseWorkingAs
    ? { permission: workingAsPermission, options: workingAsChoiceOptions(schema, workingAsOptions), choose: onChooseWorkingAs }
    : null;
  return (
    <WorkingAsChoiceProvider value={workingAsChoice}>
    <section className="ses" aria-label={SESSION_COPY.tabSession} ref={sectionRef}>
      <SessionHeader
        session={session}
        onForkCurrent={onSessionForked && sessionForkPoint
          ? () => openFork({ point: sessionForkPoint, isFromMessage: false, runId: session.summary.runId, taskQueue: session.taskQueue })
          : undefined}
        onReload={reload}
        onShowWaitingCall={showWaitingCall}
      />
      {fork && onSessionForked && (
        <SessionForkDialog
          isFromMessage={fork.isFromMessage}
          point={fork.point}
          sourceRunId={fork.runId}
          sourceTaskQueue={fork.taskQueue}
          sourceSessionId={flowId}
          sourceFlowType={flowType}
          onClose={() => setFork(null)}
          onForked={(sessionId, runId) => {
            setFork(null);
            onSessionForked(sessionId, runId);
          }}
        />
      )}
      {held.liveness === 'stale' && (
        <p className="ses-note" data-kind="stale" role="status">
          <Info aria-hidden="true" size={13} />
          <span>{SESSION_COPY.stale} {held.reason}</span>
        </p>
      )}
      {view.missing.length > 0 && (
        <div className="ses-missing" role="alert">
          <b><CircleAlert aria-hidden="true" size={16} />{SESSION_COPY.missingHeading}</b>
          <ul>{view.missing.map((entry) => <li key={entry}>{entry}</li>)}</ul>
        </div>
      )}
      <EncryptedSessionNotice isWritingPlaintext={codec === null} values={view.encrypted} />
      {codec && <SessionNote icon={Lock} kind="encrypted-writes">{SESSION_COPY.encryptedWrites}</SessionNote>}
      {schema.language === 'go' && <SessionNote>{SESSION_COPY.goReduced}</SessionNote>}
      <SessionSettingsPanel
        blockedReason={settingsBlocked}
        isStoredEncrypted={view.sessionSettingsAccess === 'decrypted'}
        readOnlyReason={settingsReadOnly}
        routeContext={routeContext}
        settings={view.sessionSettings}
        settingsReadSequence={session.readSequence}
        onSaved={reload}
      />
      <div className="ses-stream" ref={streamRef}>
        {view.messageIndex && view.messageIndex.firstSequence > 1 && (
          <SessionNote icon={History}>{SESSION_COPY.deletedBefore(view.messageIndex.firstSequence)}</SessionNote>
        )}
        {view.chunkKeys.length > 0 && !includeChunks && (
          <button className="ses-earlier" onClick={loadEarlierMessages} type="button">
            <History aria-hidden="true" size={14} />
            {SESSION_COPY.earlierMessages(view.chunkKeys.length)}
          </button>
        )}
        {session.unreadableChunks > 0 && <SessionNote>{SESSION_COPY.chunkUnreadable(session.unreadableChunks)}</SessionNote>}
        {view.hasCallsFromMessagesOnly && (
          <SessionNote icon={History} kind="history">{SESSION_COPY.pastCallsNote}</SessionNote>
        )}
        {view.items.length === 0 && view.missing.length === 0 && <p className="ses-state">{SESSION_COPY.noMessages}</p>}
        {view.items.map((item, index) => (
          <StreamItem
            item={item}
            key={item.key}
            now={now}
            previousTurnId={turnOf(view.items[index - 1])}
            renderControls={renderControls}
            onTellAgent={sessionActionPermission(schema) !== null ? tellAgent : undefined}
            onForkAfter={onSessionForked
              ? (eventId) => openFork({
                point: { kind: 'event', eventId }, isFromMessage: true, runId: session.summary.runId, taskQueue: session.taskQueue,
              })
              : undefined}
            activeTurnId={view.state?.activeTurnId}
          />
        ))}
        {view.state?.lastTurnError && (
          <p className="ses-error" role="alert">
            <CircleAlert aria-hidden="true" size={16} />
            <span><b>{SESSION_COPY.lastTurnError}</b> {view.state.lastTurnError}</span>
          </p>
        )}
        {!isAtLatest && view.items.length > 0 && (
          <div className="ses-jump">
            <button className="ses-jump-button" onClick={jumpToLatest} type="button">
              <ArrowDown aria-hidden="true" size={14} strokeWidth={2.2} />
              {SESSION_COPY.jumpToLatest}
            </button>
          </div>
        )}
        <div aria-hidden="true" className="ses-latest" ref={latestRef} />
      </div>
      {isSteerDraftDropped && <SessionNote icon={Lock} kind="draft-dropped">{SESSION_COPY.steerDraftDropped}</SessionNote>}
      <SessionComposer
        context={controlContext}
        hintShownAbove={null}
        invoke={invoke}
        workingAsChoice={sendPermission && onChooseWorkingAs
          ? { permission: sendPermission, choose: () => onChooseWorkingAs(sendPermission) }
          : null}
        onActed={reload}
        routeContext={routeContext}
        schema={schema}
        session={session}
        setText={changeSteerText}
        textBoxKey={steerBoxKey}
        onDraftSendStart={steerDraftSendToken}
        onDraftSent={forgetSentSteerDraft}
        text={steerText}
        textRef={steerRef}
      />
    </section>
    </WorkingAsChoiceProvider>
  );
}

/** A fork's source run, task queue, and point, as they were read when its action was clicked. */
interface PinnedSessionFork {
  point: SessionForkPoint;
  isFromMessage: boolean;
  runId: string;
  taskQueue: string;
}

/** The Flow type's permissions, with every permission the session's controls check. */
function workingAsChoiceOptions(schema: AgentSessionSchema, declared: readonly string[]): string[] {
  const checked = [schema.resolveInterrupt, schema.answerQuestion, schema.steerUserMessage, schema.cancelTurn, schema.setApprovalPolicy]
    .map((action) => action?.requiredPermission);
  return [...new Set([...declared, ...checked, sessionActionPermission(schema)])]
    .filter((permission): permission is string => typeof permission === 'string' && permission !== '');
}

/** Changes when the newest item or the turn error changes; earlier messages loading above it keep it. */
function streamFollowSignature(session: LoadedAgentSession): string {
  const { items, state } = session.view;
  const last = items[items.length - 1];
  const lastPart = !last ? ''
    : last.kind === 'message' ? `${last.key}:${last.message.text?.length ?? 0}`
    : last.kind === 'tool' ? `${last.key}:${last.call.state}`
    : last.key;
  return `${lastPart}|${state?.lastTurnError ?? ''}`;
}

function turnOf(item: ConversationItem | undefined): string | undefined {
  if (!item || item.kind === 'missing') return undefined;
  return item.kind === 'message' ? item.message.turnId : item.call.turnId;
}

/** Each session status as an icon and a tone; running states pulse. */
const SESSION_STATUS_LOOK: Record<string, { icon: LucideIcon; tone: 'idle' | 'active' | 'danger' }> = {
  waiting_for_user_message: { icon: MessageSquare, tone: 'idle' },
  running_model: { icon: Sparkles, tone: 'active' },
  running_tools: { icon: Wrench, tone: 'active' },
  compacting_context: { icon: Layers, tone: 'active' },
  failed: { icon: CircleAlert, tone: 'danger' },
};

function SessionHeader({
  session,
  onForkCurrent,
  onReload,
  onShowWaitingCall,
}: {
  session: LoadedAgentSession;
  /** Absent unless the session is between turns with a known turn boundary to copy. */
  onForkCurrent?: () => void;
  onReload: () => void;
  onShowWaitingCall: (toolCallId: string) => void;
}) {
  const { state, usage, waitingCalls } = session.view;
  const look = state ? SESSION_STATUS_LOOK[state.status] ?? { icon: CircleDashed, tone: 'idle' as const } : null;
  const isEveryWaitAQuestion = waitingCalls.length > 0 && waitingCalls.every((call) => call.state === 'awaiting_answer');
  const WaitIcon = isEveryWaitAQuestion ? MessageSquare : ShieldAlert;
  return (
    <header className="ses-head">
      <div className="ses-headline">
        {state && look && (
          <span className="ses-status" data-status={state.status} data-tone={look.tone}>
            <look.icon aria-hidden="true" size={15} strokeWidth={2.2} />
            {SESSION_COPY.sessionStatus[state.status] ?? state.status}
          </span>
        )}
        {waitingCalls.length > 0 && (
          <button
            className="ses-status"
            data-tone="attention"
            onClick={() => onShowWaitingCall(waitingCalls[0].toolCallId)}
            title={SESSION_COPY.showWaitingCall}
            type="button"
          >
            <WaitIcon aria-hidden="true" size={15} strokeWidth={2.2} />
            {isEveryWaitAQuestion
              ? SESSION_COPY.waitingForAnswer(waitingCalls.length)
              : SESSION_COPY.waitingForApproval(waitingCalls.length)}
          </button>
        )}
        {state?.activeTurnId && <span className="ses-turn">{SESSION_COPY.turn(state.activeTurnId)}</span>}
        <ReloadButton onReload={onReload} />
        {onForkCurrent && (
          <button className="ses-reload ses-fork" onClick={onForkCurrent} title={SESSION_COPY.forkSessionTitle} type="button">
            <GitFork aria-hidden="true" size={13} strokeWidth={2.2} />
            {SESSION_COPY.forkSession}
          </button>
        )}
      </div>
      {usage && (
        <p className="ses-usage" title={SESSION_COPY.usageHeading}>
          <Gauge aria-hidden="true" size={13} />
          <span>
            {SESSION_COPY.usage(usage.inputTokens, usage.outputTokens, usage.cachedInputTokens, usage.reasoningTokens, usage.modelCalls)}
          </span>
        </p>
      )}
    </header>
  );
}

function ReloadButton({ onReload }: { onReload: () => void }) {
  return (
    <button className="ses-reload" onClick={onReload} type="button">
      <RotateCw aria-hidden="true" size={13} strokeWidth={2.2} />
      {SESSION_COPY.reload}
    </button>
  );
}

/** Why the settings editor is read-only; settings this browser could not read stay read-only. */
export function settingsReadOnlyReason(access: SessionSettingsAccess): string | null {
  switch (access) {
    case 'locked': return SESSION_COPY.settingsEncrypted;
    case 'unavailable': return SESSION_COPY.settingsUnavailable;
    default: return null;
  }
}

/** A quiet one-line note: secondary to the conversation, never framed. */
function SessionNote({ children, icon: Icon = Info, kind }: { children: ReactNode; icon?: LucideIcon; kind?: string }) {
  return (
    <p className="ses-note" data-kind={kind}>
      <Icon aria-hidden="true" size={13} />
      <span>{children}</span>
    </p>
  );
}

function StreamItem({
  item,
  previousTurnId,
  now,
  renderControls,
  onTellAgent,
  onForkAfter,
  activeTurnId,
}: {
  item: ConversationItem;
  previousTurnId: string | undefined;
  now: number;
  renderControls: (call: ToolCallView) => ReactNode;
  onTellAgent?: (call: ToolCallView) => void;
  onForkAfter?: (eventId: string) => void;
  activeTurnId?: string | null;
}) {
  const needsLocalNetworkAccess = useCodecEndpointNeedsLocalNetworkAccess();
  if (item.kind === 'missing') {
    const Icon = item.locked ? Lock : CircleAlert;
    return (
      <p
        className="ses-gap"
        data-locked={item.locked ? 'true' : undefined}
        role="note"
        title={item.locked ? lockedSessionValueReason(item.locked, needsLocalNetworkAccess) : undefined}
      >
        <Icon aria-hidden="true" size={14} />
        <span>{item.label}</span>
      </p>
    );
  }
  const turnId = item.kind === 'message' ? item.message.turnId : item.call.turnId;
  const divider = turnId && turnId !== previousTurnId
    ? <div className="ses-turnmark" role="separator"><span>{SESSION_COPY.turn(turnId)}</span></div>
    : null;
  if (item.kind === 'tool') {
    return (
      <>
        {divider}
        <ToolCallCard call={item.call} now={now} onTellAgent={onTellAgent}>
          {renderControls(item.call)}
        </ToolCallCard>
      </>
    );
  }
  const { message } = item;
  if (message.origin) {
    return (
      <>
        {divider}
        <DexNote origin={message.origin} text={message.text ?? ''} />
      </>
    );
  }
  const isUser = message.role === 'user';
  const forkEventId = onForkAfter ? forkEventIdOf(item, activeTurnId) : null;
  return (
    <>
      {divider}
      <div className="ses-msg" data-role={message.role}>
        <span className="ses-avatar" aria-hidden="true">
          {isUser ? <UserRound size={15} strokeWidth={2} /> : <Bot size={15} strokeWidth={2} />}
        </span>
        <div className="ses-bubble">
          <span
            className="ses-who"
            title={item.stepExecutionId ? `${SESSION_COPY.writtenBy} ${item.stepExecutionId}` : undefined}
          >
            {isUser ? message.senderName ?? SESSION_COPY.user : SESSION_COPY.assistant}
          </span>
          {message.text === null ? <p className="ses-text" /> : <MessageText text={message.text} />}
          {forkEventId !== null && onForkAfter && (
            <button className="ses-more ses-fork-after" onClick={() => onForkAfter(forkEventId)} title={SESSION_COPY.forkFromMessageTitle} type="button">
              <GitFork aria-hidden="true" size={12} strokeWidth={2.2} />
              {SESSION_COPY.forkFromMessage}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

/** A message the session wrote for the model, such as the note after a steered turn: one closed row. */
function DexNote({ origin, text }: { origin: string; text: string }) {
  return (
    <details className="ses-dexnote" data-origin={origin} title={SESSION_COPY.dexNoteTitle}>
      <summary>
        <NotebookText aria-hidden="true" size={14} strokeWidth={2} />
        <span className="ses-dexnote-label">{SESSION_COPY.dexNote}</span>
        <span className="ses-dexnote-summary">{SESSION_COPY.dexNoteSummary(origin)}</span>
        <ChevronRight aria-hidden="true" className="ses-dexnote-chevron" size={14} strokeWidth={2} />
      </summary>
      <div className="ses-dexnote-text">{text}</div>
    </details>
  );
}

const LONG_MESSAGE_LINES = 30;
const LONG_MESSAGE_CHARACTERS = 2500;

/** Message text; a long one shows its first lines until the reader asks for more. */
function MessageText({ text }: { text: string }) {
  const [isExpanded, setExpanded] = useState(false);
  const isLong = text.length > LONG_MESSAGE_CHARACTERS || text.split('\n').length > LONG_MESSAGE_LINES;
  return (
    <>
      <p className="ses-text" data-collapsed={isLong && !isExpanded ? 'true' : undefined}>{messageTextParts(text)}</p>
      {isLong && (
        <button aria-expanded={isExpanded} className="ses-more" onClick={() => setExpanded(!isExpanded)} type="button">
          {isExpanded ? SESSION_COPY.showLess : SESSION_COPY.showMore}
        </button>
      )}
    </>
  );
}

const INLINE_MARK = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/;

/** Message text with its bold and inline code marks drawn, as React text so nothing is parsed as HTML. */
export function messageTextParts(text: string): ReactNode[] {
  return text.split(INLINE_MARK).map((part, index) => {
    if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{messageTextParts(part.slice(2, -2))}</strong>;
    }
    if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
      return <code className="ses-code" key={index}>{part.slice(1, -1)}</code>;
    }
    return part;
  });
}

