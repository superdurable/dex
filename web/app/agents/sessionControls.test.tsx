// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import { SESSION_COPY } from './copy';
import { SessionComposer, type ComposerWorkingAsChoice } from './SessionComposer';
import type { SessionActionInvoker } from './InterruptControls';
import { MAX_SESSION_SETTINGS_BYTES, parseSessionSettings, sessionRouteBlockedReason } from './sessionRequests';
import type { AgentApprovalPolicyRecord, AgentSessionSchema, AgentStateRecord } from './sessionSchema';
import { SessionSettingsPanel, sessionSettingsSummary } from './SessionSettingsPanel';
import { settingsReadOnlyReason } from './SessionView';
import { sessionReadSequence, type LoadedAgentSession } from './useAgentSession';

const operate = (rpcName: string): FlowV2Action => ({
  rpcName, label: rpcName, requiredPermission: 'agent.operate', input: { kind: 'object', fields: [] },
});
const schema = {
  language: 'python',
  hasQuestions: true,
  steerUserMessage: operate('steer_user_message'),
  cancelTurn: operate('cancel_turn'),
  resolveInterrupt: operate('resolve_interrupt'),
  rpcNames: ['send_user_message', 'update_session_settings'],
  definitionRevision: 'sha256:r',
  definitionLoadError: '',
};
const context = { isFlowOpen: true, workQueuePermissions: ['agent.operate'] };
const routeContext = {
  flowType: 'SupportAgent', flowId: 'session-1', workQueuePermissions: ['agent.operate'], definitionRevision: 'sha256:r',
  codec: null,
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ invoked: true, output: true }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) { this.open = true; },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function sessionWith(state: Partial<AgentStateRecord>): LoadedAgentSession {
  return {
    summary: {
      flowId: 'session-1', runId: 'run-1', firstRunId: 'run-1', requestId: 'r', flowType: 'SupportAgent',
      flowStatus: 'Running', flowStatusCode: 1, startTime: null, closeTime: null,
    },
    view: {
      state: {
        status: 'waiting_for_user_message', turnCount: 1, activeTurnId: null, lastTurnError: null, acceptsTurnControl: true,
        ...state,
      },
      usage: null, sessionSettings: null, sessionSettingsAccess: 'absent', messageIndex: null, pendingInterrupts: [], items: [], waitingCalls: [],
      missing: [], encrypted: [], hasCallsFromMessagesOnly: false, chunkKeys: [], latestTurnEndEventId: null,
    },
    activeSteps: [], hasHistory: true, unreadableChunks: 0, readAt: 0, readSequence: 0, taskQueue: '',
  };
}

interface ComposerSetup {
  invoke?: SessionActionInvoker;
  composerSchema?: AgentSessionSchema;
  composerContext?: typeof context;
  workingAsChoice?: ComposerWorkingAsChoice | null;
}

function renderComposer(session: LoadedAgentSession, setup: ComposerSetup = {}) {
  const invoke = setup.invoke ?? vi.fn(async () => ({ kind: 'done' as const }));
  const onActed = vi.fn();
  function Host() {
    let text = 'Look up order 7';
    const setText = (next: string) => { text = next; };
    return (
      <SessionComposer
        context={setup.composerContext ?? context}
        hintShownAbove={null}
        invoke={invoke}
        onActed={onActed}
        routeContext={routeContext}
        schema={setup.composerSchema ?? schema}
        session={session}
        setText={setText}
        text={text}
        textRef={{ current: null }}
        workingAsChoice={setup.workingAsChoice ?? null}
      />
    );
  }
  render(<Host />);
  return { onActed, invoke };
}

function postedBody(callIndex = 0): Record<string, unknown> {
  const [, init] = fetchMock.mock.calls[callIndex] as [string, RequestInit];
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

describe('SessionComposer', () => {
  it('sends a message through send_user_message between turns', async () => {
    const { onActed } = renderComposer(sessionWith({}));
    expect(screen.queryByRole('button', { name: SESSION_COPY.steer })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v2/agent-sessions/messages');
    expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'X-Dex-Flow-Definition-Revision': 'sha256:r' });
    expect(postedBody()).toEqual({
      flowType: 'SupportAgent', flowId: 'session-1', workQueuePermissions: ['agent.operate'], text: 'Look up order 7',
    });
  });

  it('sends the name the reader entered, remembers it, and sends none when it is blank', async () => {
    window.localStorage.clear();
    const first = renderComposer(sessionWith({}));
    const nameInput = screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel });
    fireEvent.change(nameInput, { target: { value: '  Alice ' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    await waitFor(() => expect(first.onActed).toHaveBeenCalled());
    expect(postedBody()).toMatchObject({ text: 'Look up order 7', senderName: 'Alice' });
    expect(window.localStorage.getItem('dex.agents.senderName')).toBe('  Alice ');
    cleanup();

    const second = renderComposer(sessionWith({}));
    expect((screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel }) as HTMLInputElement).value).toBe('  Alice ');
    fireEvent.change(screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel }), { target: { value: ' ' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    await waitFor(() => expect(second.onActed).toHaveBeenCalled());
    expect(postedBody(1)).not.toHaveProperty('senderName');
    expect(window.localStorage.getItem('dex.agents.senderName')).toBeNull();
  });

  it('limits the name by code points, as the agents cores count them', () => {
    window.localStorage.clear();
    renderComposer(sessionWith({}));
    const nameInput = screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel }) as HTMLInputElement;
    expect(nameInput.maxLength).toBe(-1);
    fireEvent.change(nameInput, { target: { value: '\u{1F600}'.repeat(70) } });
    expect([...nameInput.value]).toHaveLength(64);
    expect(nameInput.value).toBe('\u{1F600}'.repeat(64));
    fireEvent.change(nameInput, { target: { value: '\u{1F600}'.repeat(63) } });
    expect([...nameInput.value]).toHaveLength(63);
    window.localStorage.clear();
  });

  it('lets an input method finish its text at the limit, then cuts the committed name', () => {
    window.localStorage.clear();
    renderComposer(sessionWith({}));
    const nameInput = screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel }) as HTMLInputElement;
    const base = 'a'.repeat(63);
    fireEvent.change(nameInput, { target: { value: base } });
    fireEvent.compositionStart(nameInput);
    fireEvent.change(nameInput, { target: { value: `${base}zh` } });
    fireEvent.change(nameInput, { target: { value: `${base}zhong` } });
    expect(nameInput.value).toBe(`${base}zhong`);
    fireEvent.change(nameInput, { target: { value: `${base}\u4e2d` } });
    fireEvent.compositionEnd(nameInput);
    expect(nameInput.value).toBe(`${base}\u4e2d`);
    expect(window.localStorage.getItem('dex.agents.senderName')).toBe(`${base}\u4e2d`);

    fireEvent.compositionStart(nameInput);
    fireEvent.change(nameInput, { target: { value: `${base}\u4e2d\u6587` } });
    fireEvent.compositionEnd(nameInput);
    expect(nameInput.value).toBe(`${base}\u4e2d`);
    // Backspace after the limit shortens the name as usual.
    fireEvent.change(nameInput, { target: { value: base } });
    expect(nameInput.value).toBe(base);
    window.localStorage.clear();
  });

  it('keeps working when the browser refuses storage', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    try {
      const { onActed } = renderComposer(sessionWith({}));
      fireEvent.change(screen.getByRole('textbox', { name: SESSION_COPY.senderNameLabel }), { target: { value: 'Bob' } });
      fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
      await waitFor(() => expect(onActed).toHaveBeenCalled());
      expect(postedBody()).toMatchObject({ senderName: 'Bob' });
    } finally {
      getItem.mockRestore();
      setItem.mockRestore();
    }
  });

  it('steers with the name only when the session graph declares it', async () => {
    window.localStorage.setItem('dex.agents.senderName', 'Alice');
    const running = sessionWith({ status: 'running_model', activeTurnId: 'turn-2' });
    const steerWithName: FlowV2Action = {
      ...operate('steer_user_message'),
      input: { kind: 'object', fields: [{ fieldName: 'sender_name', valueType: 'string', source: 'user', required: false, description: 'Sender name' }] },
    };
    const named = renderComposer(running, { composerSchema: { ...schema, steerUserMessage: steerWithName } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.steer }));
    await waitFor(() => expect(named.invoke).toHaveBeenCalledWith(steerWithName, { text: 'Look up order 7', sender_name: 'Alice' }));
    cleanup();

    const older = renderComposer(running);
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.steer }));
    await waitFor(() => expect(older.invoke).toHaveBeenCalledWith(schema.steerUserMessage, { text: 'Look up order 7' }));
    window.localStorage.clear();
  });

  it('queues or steers while a turn runs', async () => {
    const { invoke, onActed } = renderComposer(sessionWith({ status: 'running_model', activeTurnId: 'turn-2' }));
    expect(screen.getByRole('button', { name: SESSION_COPY.queue })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.steer }));

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(schema.steerUserMessage, { text: 'Look up order 7' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends with Enter, and keeps Shift+Enter and input method Enter in the text', async () => {
    const { onActed } = renderComposer(sessionWith({}));
    const box = screen.getByRole('textbox', { name: SESSION_COPY.steerLabel });
    expect(screen.getByText(SESSION_COPY.composerKeysHint('send'), { exact: false })).toBeTruthy();

    expect(fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: 'Enter', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(box, { key: 'Enter', keyCode: 229 })).toBe(true);
    fireEvent.compositionStart(box);
    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(true);
    fireEvent.compositionEnd(box);
    expect(fetchMock).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v2/agent-sessions/messages');
  });

  it('keeps Enter as a new line on a touch-only device, where the button sends', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)', media: query }));
    const { onActed } = renderComposer(sessionWith({}));
    const box = screen.getByRole('textbox', { name: SESSION_COPY.steerLabel });
    expect(screen.getByText(SESSION_COPY.composerTouchKeysHint('send'), { exact: false })).toBeTruthy();
    expect(screen.queryByText(SESSION_COPY.composerKeysHint('send'), { exact: false })).toBeNull();

    expect(fireEvent.keyDown(box, { key: 'Enter' })).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    await waitFor(() => expect(onActed).toHaveBeenCalled());
  });

  it('sends with Enter on a touch screen that also has a fine pointer, such as a tablet with a keyboard', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query }));
    const { onActed } = renderComposer(sessionWith({}));
    expect(fireEvent.keyDown(screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }), { key: 'Enter' })).toBe(false);
    await waitFor(() => expect(onActed).toHaveBeenCalled());
  });

  it('queues with Enter while a turn runs', async () => {
    const { invoke, onActed } = renderComposer(sessionWith({ status: 'running_model', activeTurnId: 'turn-2' }));
    expect(screen.getByText(SESSION_COPY.composerKeysHint('queue'), { exact: false })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }), { key: 'Enter' });

    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v2/agent-sessions/messages');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('only queues when the running turn does not accept steering', () => {
    renderComposer(sessionWith({ status: 'running_tools', activeTurnId: 'turn-2', acceptsTurnControl: false }));
    expect(screen.getByRole('button', { name: SESSION_COPY.queue })).toBeTruthy();
    expect(screen.queryByRole('button', { name: SESSION_COPY.steer })).toBeNull();
  });

  it('says why a refused message did not go in', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ invoked: true, output: false }), { status: 200 }));
    renderComposer(sessionWith({}));
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    expect(await screen.findByText(SESSION_COPY.sendRefused)).toBeTruthy();
  });

  it('offers Working as in place of Send only when Working as is all that blocks it', () => {
    const workAs = SESSION_COPY.workAs('agent.operate');
    const choice = (): ComposerWorkingAsChoice => ({ permission: 'agent.operate', choose: vi.fn() });
    const notWorkingAs = { ...context, workQueuePermissions: [] };

    renderComposer(sessionWith({}), { composerContext: notWorkingAs, workingAsChoice: choice() });
    expect(screen.getByRole('button', { name: workAs })).toBeTruthy();
    expect(screen.queryByRole('button', { name: SESSION_COPY.send })).toBeNull();
    cleanup();

    renderComposer(sessionWith({}), { composerContext: { ...notWorkingAs, isFlowOpen: false }, workingAsChoice: choice() });
    expect(screen.queryByRole('button', { name: workAs })).toBeNull();
    expect(screen.getByText(SESSION_COPY.closed)).toBeTruthy();
    cleanup();

    renderComposer(sessionWith({}), {
      composerSchema: { ...schema, rpcNames: ['update_session_settings'] },
      composerContext: notWorkingAs,
      workingAsChoice: choice(),
    });
    expect(screen.queryByRole('button', { name: workAs })).toBeNull();
    expect(screen.getByText(SESSION_COPY.noSessionRPC('send_user_message'))).toBeTruthy();
    cleanup();

    renderComposer(sessionWith({}), { workingAsChoice: choice() });
    expect(screen.queryByRole('button', { name: workAs })).toBeNull();
    expect(screen.getByRole('button', { name: SESSION_COPY.send })).toBeTruthy();
  });

  it('focuses nothing when choosing Working as leaves the box blocked', () => {
    const choose = vi.fn();
    renderComposer(sessionWith({}), {
      composerContext: { ...context, workQueuePermissions: [] },
      workingAsChoice: { permission: 'agent.operate', choose },
    });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.workAs('agent.operate') }));
    expect(choose).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }) as HTMLTextAreaElement).disabled).toBe(true);
    expect(document.activeElement).toBe(document.body);
  });

  it('blocks sending without the session permission or for a closed session', () => {
    const send = 'send_user_message';
    expect(sessionRouteBlockedReason(schema, send, { ...context, workQueuePermissions: [] }))
      .toBe(SESSION_COPY.chooseWorkingAs('agent.operate'));
    expect(sessionRouteBlockedReason(schema, send, { ...context, isFlowOpen: false })).toBe(SESSION_COPY.closed);
    expect(sessionRouteBlockedReason({ ...schema, steerUserMessage: undefined, cancelTurn: undefined, resolveInterrupt: undefined }, send, context))
      .toBe(SESSION_COPY.noSessionActions);
  });

  it('blocks sending and settings for a graph that lacks the RPC', () => {
    expect(sessionRouteBlockedReason({ ...schema, rpcNames: ['send_user_message'] }, 'update_session_settings', context))
      .toBe(SESSION_COPY.noSessionRPC('update_session_settings'));
  });
});

describe('ApprovalModeControl in the composer', () => {
  const modes = [
    { mode: 'low_risk', label: 'Accept edits', description: 'Covers: Write, Edit' },
    { mode: 'all', label: 'Auto-approve all', description: 'Covers: every tool not marked never' },
  ];
  const modeSchema: AgentSessionSchema = { ...schema, setApprovalPolicy: operate('set_approval_policy') };
  const withPolicy = (policy: AgentApprovalPolicyRecord | null, offered = modes): LoadedAgentSession => {
    const session = sessionWith({ approvalModes: offered });
    return { ...session, view: { ...session.view, approvalPolicy: policy } };
  };
  const policyOf = (mode: string, rules: AgentApprovalPolicyRecord['rules'] = []): AgentApprovalPolicyRecord => ({ version: 1, mode, rules });
  const toggle = () => screen.getByRole('button', { name: /^Approvals:/ });
  const open = () => fireEvent.click(toggle());

  it('shows no control when the session offers no modes or the graph has no set_approval_policy', () => {
    renderComposer(withPolicy(null, []), { composerSchema: modeSchema });
    expect(screen.queryByRole('button', { name: /^Approvals:/ })).toBeNull();
    cleanup();
    renderComposer(withPolicy(null), { composerSchema: schema });
    expect(screen.queryByRole('button', { name: /^Approvals:/ })).toBeNull();
  });

  it('lists Ask every time and each offered mode with what it covers', () => {
    renderComposer(withPolicy(null), { composerSchema: modeSchema });
    expect(toggle().textContent).toBe(SESSION_COPY.approvalModeButton(SESSION_COPY.askEveryTime));
    open();
    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios.map((radio) => radio.value)).toEqual(['ask', 'low_risk', 'all']);
    expect(radios[0].checked).toBe(true);
    expect(screen.getByText('Covers: Write, Edit')).toBeTruthy();
  });

  it('switches the mode through set_approval_policy and reloads', async () => {
    const { invoke, onActed } = renderComposer(withPolicy(null), { composerSchema: modeSchema });
    open();
    fireEvent.click(screen.getByRole('radio', { name: /Accept edits/ }));
    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(modeSchema.setApprovalPolicy, { mode: 'low_risk' });
  });

  it('asks for confirmation before Auto-approve all, and sends nothing on Cancel', async () => {
    const { invoke, onActed } = renderComposer(withPolicy(policyOf('low_risk')), { composerSchema: modeSchema });
    expect(toggle().textContent).toBe(SESSION_COPY.approvalModeButton('Accept edits'));
    open();
    fireEvent.click(screen.getByRole('radio', { name: /Auto-approve all/ }));
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain(SESSION_COPY.approvalModeAllWarning);
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.cancel }));
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: /Auto-approve all/ }));
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.approvalModeConfirm('Auto-approve all') }));
    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(modeSchema.setApprovalPolicy, { mode: 'all' });
  });

  it('shows Ask every time and says why when the stored mode is no longer offered', () => {
    renderComposer(withPolicy(policyOf('all'), modes.slice(0, 1)), { composerSchema: modeSchema });
    expect(toggle().textContent).toBe(SESSION_COPY.approvalModeButton(SESSION_COPY.askEveryTime));
    open();
    expect(screen.getByText(SESSION_COPY.approvalModeNotOffered('all'))).toBeTruthy();
  });

  it('shows a refusal and keeps the popover open', async () => {
    const invoke = vi.fn(async () => ({ kind: 'refused' as const, message: SESSION_COPY.refused('set_approval_policy') }));
    const { onActed } = renderComposer(withPolicy(null), { composerSchema: modeSchema, invoke });
    open();
    fireEvent.click(screen.getByRole('radio', { name: /Accept edits/ }));
    expect((await screen.findByRole('status')).textContent).toBe(SESSION_COPY.refused('set_approval_policy'));
    expect(onActed).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: SESSION_COPY.approvalModeTitle })).toBeTruthy();
  });

  it('lists the rules with their creator and removes one by its ID, including a rule of an unknown kind', async () => {
    const rules = [
      { ruleId: 'rule-1', kind: 'exact_argument', toolName: 'Bash', argumentValue: 'git status', createdBy: 'Alice', createdAt: null, rawText: '{}' },
      { ruleId: 'rule-2', kind: 'tool', toolName: 'Write', argumentValue: null, createdBy: null, createdAt: null, rawText: '{}' },
      {
        ruleId: 'rule-3', kind: 'prefix', toolName: 'Bash', argumentValue: 'git', createdBy: null, createdAt: null,
        rawText: '{"rule_id":"rule-3","kind":"prefix"}',
      },
    ];
    const { invoke, onActed } = renderComposer(withPolicy(policyOf('ask', rules)), { composerSchema: modeSchema });
    open();
    expect(screen.getByText('git status')).toBeTruthy();
    expect(screen.getByText(SESSION_COPY.approvalRuleCreatedBy('Alice'))).toBeTruthy();
    expect(screen.getByText(SESSION_COPY.approvalRuleUnknownKind)).toBeTruthy();
    expect(screen.getByText('{"rule_id":"rule-3","kind":"prefix"}')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.removeApprovalRuleLabel('rule-3') }));
    await waitFor(() => expect(onActed).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith(modeSchema.setApprovalPolicy, { remove_rule_id: 'rule-3' });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.removeApprovalRuleLabel('git status') }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(modeSchema.setApprovalPolicy, { remove_rule_id: 'rule-1' }));
  });

  it('disables the modes and the rule buttons with the reason when Working as lacks the permission', () => {
    const rules = [{ ruleId: 'rule-1', kind: 'tool', toolName: 'Write', argumentValue: null, createdBy: null, createdAt: null, rawText: '{}' }];
    renderComposer(withPolicy(policyOf('ask', rules)), {
      composerSchema: { ...modeSchema, setApprovalPolicy: { ...operate('set_approval_policy'), requiredPermission: 'agent.admin' } },
    });
    open();
    expect((screen.getByRole('radio', { name: /Accept edits/ }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: SESSION_COPY.removeApprovalRuleLabel('Write') }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(SESSION_COPY.chooseWorkingAs('agent.admin'))).toBeTruthy();
  });
});

describe('SessionSettingsPanel', () => {
  const renderPanel = (settings: Record<string, unknown> | null) => {
    const onSaved = vi.fn();
    render(<SessionSettingsPanel blockedReason={null} routeContext={routeContext} settings={settings} settingsReadSequence={0} onSaved={onSaved} />);
    return { onSaved, textbox: screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement };
  };

  it('shows the stored settings, says they hold no secrets, and saves an edit', async () => {
    const { onSaved, textbox } = renderPanel({ model: 'mock/dex' });
    expect(screen.getByText('model: mock/dex')).toBeTruthy();
    expect(screen.getByText(SESSION_COPY.settingsNoSecrets)).toBeTruthy();
    expect(JSON.parse(textbox.value)).toEqual({ model: 'mock/dex' });

    fireEvent.change(textbox, { target: { value: '{"model": "mock/other", "system_prompt": "Be brief"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v2/agent-sessions/settings');
    expect(postedBody().sessionSettings).toEqual({ model: 'mock/other', system_prompt: 'Be brief' });
    expect(screen.getByText(SESSION_COPY.settingsSaved)).toBeTruthy();
  });

  it('shows locked or unavailable settings read-only and never sends them, even on a direct submit', () => {
    for (const access of ['locked', 'unavailable'] as const) {
      const reason = settingsReadOnlyReason(access) ?? '';
      const { unmount, container } = render(
        <SessionSettingsPanel
          blockedReason={null}
          readOnlyReason={reason}
          routeContext={routeContext}
          settings={null}
          settingsReadSequence={0}
          onSaved={vi.fn()}
        />,
      );
      const textbox = screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement;
      expect(textbox.readOnly).toBe(true);
      expect(screen.getByText(reason)).toBeTruthy();
      expect(screen.queryByRole('button', { name: SESSION_COPY.settingsSave })).toBeNull();
      fireEvent.change(textbox, { target: { value: '{"model": "edited"}' } });
      fireEvent.submit(container.querySelector('form') as HTMLFormElement);
      unmount();
    }
    expect(settingsReadOnlyReason('plaintext')).toBeNull();
    expect(settingsReadOnlyReason('absent')).toBeNull();
    expect(settingsReadOnlyReason('decrypted')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('saves decrypted settings encrypted with the codec endpoint, and refuses to save them without one', async () => {
    const codec = { endpoint: 'http://127.0.0.1:9000', includeCredentials: false, bearerToken: '', source: 'local' as const };
    fetchMock.mockImplementation(async (url: string) => new Response(JSON.stringify(
      url.endsWith('/encode') ? { envelopes: ['c2V0dGluZ3M='] } : { invoked: true, output: true },
    )));
    const onSaved = vi.fn();
    const panel = (codecEndpoint: typeof codec | null) => (
      <SessionSettingsPanel
        blockedReason={null}
        isStoredEncrypted
        readOnlyReason={settingsReadOnlyReason('decrypted')}
        routeContext={{ ...routeContext, codec: codecEndpoint }}
        settings={{ model: 'from-ciphertext' }}
        settingsReadSequence={0}
        onSaved={onSaved}
      />
    );
    const { rerender } = render(panel(null));
    const textbox = screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement;
    expect(textbox.readOnly).toBe(false);
    fireEvent.change(textbox, { target: { value: '{"model": "edited"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    expect(screen.getByText(SESSION_COPY.settingsNeedCodec)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();

    rerender(panel(codec));
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const routeCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/v2/agent-sessions/settings'));
    const body = JSON.parse(String((routeCall?.[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body.encodedInput).toEqual({ objValue: { encoding: 'dex/1', payload: 'c2V0dGluZ3M=' } });
    expect(body).not.toHaveProperty('sessionSettings');
  });

  const sequencedPanel = (onSaved: () => void) => (settings: Record<string, unknown>, readSequence: number) => (
    <SessionSettingsPanel
      blockedReason={null}
      routeContext={routeContext}
      settings={settings}
      settingsReadSequence={readSequence}
      onSaved={onSaved}
    />
  );
  const settingsBox = () => screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement;

  it('keeps the saved settings for reads started before the save, then follows reads started after it', async () => {
    const onSaved = vi.fn();
    const panel = sequencedPanel(onSaved);
    const before = sessionReadSequence();
    const { rerender } = render(panel({ model: 'old' }, before));
    fireEvent.change(settingsBox(), { target: { value: '{"model":"new"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());

    // A read started before the save finished still returns the old settings.
    rerender(panel({ model: 'old' }, before));
    expect(JSON.parse(settingsBox().value)).toEqual({ model: 'new' });
    expect(screen.getByText('model: new')).toBeTruthy();
    expect(screen.queryByText(SESSION_COPY.settingsChangedElsewhere)).toBeNull();

    rerender(panel({ model: 'new' }, before + 1));
    expect(JSON.parse(settingsBox().value)).toEqual({ model: 'new' });
    expect(screen.queryByText(SESSION_COPY.settingsChangedElsewhere)).toBeNull();
  });

  it('shows A again when someone restores A after this page saved B', async () => {
    const onSaved = vi.fn();
    const panel = sequencedPanel(onSaved);
    const before = sessionReadSequence();
    const { rerender } = render(panel({ model: 'A' }, before));
    fireEvent.change(settingsBox(), { target: { value: '{"model":"B"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(screen.getByText('model: B')).toBeTruthy();

    // A read started after the save is authoritative even though it returns the old value.
    rerender(panel({ model: 'A' }, before + 1));
    expect(JSON.parse(settingsBox().value)).toEqual({ model: 'A' });
    expect(screen.getByText('model: A')).toBeTruthy();
  });

  it('keeps an unsaved edit when a newer read arrives and says the stored settings changed', async () => {
    const onSaved = vi.fn();
    const panel = sequencedPanel(onSaved);
    const before = sessionReadSequence();
    const { rerender } = render(panel({ model: 'A' }, before));
    fireEvent.change(settingsBox(), { target: { value: '{"model":"B"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    fireEvent.change(settingsBox(), { target: { value: '{"model":"C"}' } });

    rerender(panel({ model: 'A' }, before + 1));
    expect(settingsBox().value).toBe('{"model":"C"}');
    expect(screen.getByText(SESSION_COPY.settingsChangedElsewhere)).toBeTruthy();
  });

  it('reads a reload of the same settings with other indentation as no change', () => {
    const panel = sequencedPanel(vi.fn());
    const { rerender } = render(panel({ model: 'old' }, 0));
    fireEvent.change(settingsBox(), { target: { value: '{"model":"new"}' } });
    rerender(panel({ model: 'new' }, 1));
    expect(screen.queryByText(SESSION_COPY.settingsChangedElsewhere)).toBeNull();
    expect((screen.getByRole('button', { name: SESSION_COPY.settingsSave }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps the draft and never says saved when the answer cannot be read', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      invoked: true, output: { __dexEnvelope: { encoding: 'dex/1', payload: 'b3V0cHV0' } },
    })));
    const onSaved = vi.fn();
    render(
      <SessionSettingsPanel blockedReason={null} routeContext={routeContext} settings={{ model: 'old' }} settingsReadSequence={0} onSaved={onSaved} />,
    );
    const textbox = screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement;
    fireEvent.change(textbox, { target: { value: '{"model":"new"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    expect(await screen.findByText(SESSION_COPY.resultUnreadable)).toBeTruthy();
    expect(screen.queryByText(SESSION_COPY.settingsSaved)).toBeNull();
    expect(textbox.value).toBe('{"model":"new"}');
    expect(onSaved).toHaveBeenCalled();
  });

  it('drops an unsaved plaintext draft and shows the stored value once the settings become locked', () => {
    const panel = (settings: Record<string, unknown> | null, readOnlyReason: string | null) => (
      <SessionSettingsPanel
        blockedReason={null}
        readOnlyReason={readOnlyReason}
        routeContext={routeContext}
        settings={settings}
        settingsReadSequence={0}
        onSaved={vi.fn()}
      />
    );
    const { rerender } = render(panel({ model: 'plain' }, null));
    const textbox = () => screen.getByRole('textbox', { name: SESSION_COPY.settingsLabel }) as HTMLTextAreaElement;
    fireEvent.change(textbox(), { target: { value: '{"model": "my-unsaved-draft"}' } });

    rerender(panel(null, settingsReadOnlyReason('locked')));
    expect(textbox().value).toBe('');
    expect(textbox().readOnly).toBe(true);
    expect(screen.queryByText(SESSION_COPY.settingsChangedElsewhere)).toBeNull();
  });

  it('refuses text that is not one JSON object before sending', () => {
    const { textbox } = renderPanel(null);
    fireEvent.change(textbox, { target: { value: '["model"]' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    expect(screen.getByText(SESSION_COPY.settingsNotObject)).toBeTruthy();

    fireEvent.change(textbox, { target: { value: '{"model":' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    expect(screen.getByRole('status').textContent).toMatch(/^Settings are not valid JSON/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows the server error when the save fails', async () => {
    fetchMock.mockImplementation(async () => new Response(
      JSON.stringify({ error: 'Flow is not active', grpcCode: 9 }), { status: 409 },
    ));
    const { textbox } = renderPanel({});
    fireEvent.change(textbox, { target: { value: '{"model":"x"}' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.settingsSave }));
    expect(await screen.findByText('Flow is not active')).toBeTruthy();
  });

  it('measures the limit in UTF-8 bytes of compact JSON', () => {
    const atLimit = { p: 'x'.repeat(MAX_SESSION_SETTINGS_BYTES - '{"p":""}'.length) };
    expect(parseSessionSettings(JSON.stringify(atLimit, null, 2), false).ok).toBe(true);
    const overByOneMultibyte = { p: `${'x'.repeat(MAX_SESSION_SETTINGS_BYTES - '{"p":""}'.length - 1)}é` };
    expect(parseSessionSettings(JSON.stringify(overByOneMultibyte), false)).toEqual({
      ok: false, message: SESSION_COPY.settingsTooLarge(MAX_SESSION_SETTINGS_BYTES + 1, MAX_SESSION_SETTINGS_BYTES),
    });
    expect(sessionSettingsSummary(null)).toBe(SESSION_COPY.settingsNone);
  });
});
