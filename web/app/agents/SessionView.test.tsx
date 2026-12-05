// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SESSION_COPY } from './copy';
import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import type { SessionView as SessionReadView, ToolCallView } from './sessionModel';
import type { LoadedAgentSession } from './useAgentSession';
import { messageTextParts, SessionView } from './SessionView';

const reload = vi.fn();
let loaded: LoadedAgentSession;

const codecState = vi.hoisted(() => ({ store: { codec: null } as unknown }));
vi.mock('../payloadCodecContext', () => ({
  usePayloadCodec: () => ({ store: codecState.store }),
  useCodecEndpointNeedsLocalNetworkAccess: () => false,
}));

vi.mock('./useAgentSession', () => ({
  useAgentSession: () => ({
    held: { value: loaded, liveness: 'ok', reason: null },
    reload,
    includeChunks: false,
    loadEarlierMessages: vi.fn(),
  }),
}));
/**
 * The protocol a re-read of the server reports, as the provider does: each read knows whether it is the newest.
 * With isHolding, reads wait in pending until a test answers them, in any order.
 */
const serverProtocol = {
  version: 6,
  isHolding: false,
  pending: [] as ((version: number) => void)[],
  latestRead: 0,
  read() {
    const readNumber = ++serverProtocol.latestRead;
    const answer = (version: number) => ({ version, isLatest: () => readNumber === serverProtocol.latestRead });
    if (!serverProtocol.isHolding) return Promise.resolve(answer(serverProtocol.version));
    return new Promise<ReturnType<typeof answer>>((resolveRead) => {
      serverProtocol.pending.push((version) => resolveRead(answer(version)));
    });
  },
};
vi.mock('../catalog/WebCatalogProvider', () => ({
  useWebCatalog: () => ({ handleDefinitionError: () => true, refreshServerProtocolVersion: () => serverProtocol.read() }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

const pastCall = (toolCallId: string, toolName: string, argumentsText: string): ToolCallView => ({
  toolCallId, toolName, turnId: 'turn-1', argumentsText, effect: null, requiresApproval: null,
  state: 'returned', source: 'messages', output: 'ok',
});

function sessionOf(view: Partial<SessionReadView>): LoadedAgentSession {
  return {
    summary: {
      flowId: 'session-1', runId: 'run-1', firstRunId: 'run-1', requestId: 'request-1', flowType: 'CodingAgent',
      flowStatus: 'Running', flowStatusCode: 1, startTime: null, closeTime: null,
    },
    view: {
      state: { status: 'waiting_for_user_message', turnCount: 1, activeTurnId: null, lastTurnError: null, acceptsTurnControl: true },
      usage: { modelCalls: 4, inputTokens: 18780, outputTokens: 1331, cachedInputTokens: 17065, reasoningTokens: 0 },
      sessionSettings: null,
      sessionSettingsAccess: 'absent',
      messageIndex: null,
      pendingInterrupts: [],
      items: [],
      waitingCalls: [],
      missing: [],
      encrypted: [],
      hasCallsFromMessagesOnly: false,
      chunkKeys: [],
      latestTurnEndEventId: null,
      ...view,
    },
    activeSteps: [],
    hasHistory: false,
    unreadableChunks: 0,
    readAt: 0,
    readSequence: 0,
    taskQueue: '',
  };
}

const schema = {
  language: 'python', hasQuestions: true, rpcNames: ['send_user_message', 'update_session_settings'], definitionRevision: '',
  definitionLoadError: '',
};

describe('SessionView', () => {
  it('reads past calls as compact rows under one retention notice', () => {
    const calls = [
      pastCall('toolu_01glob', 'Glob', '{"pattern":"*.py","path":"/tmp/work/team-3"}'),
      pastCall('toolu_02read', 'Read', '{"file_path":"/tmp/work/team-3/slug.py"}'),
      pastCall('toolu_03write', 'Write', '{"file_path":"/tmp/work/team-3/test_slug.py","content":"def test(): ..."}'),
    ];
    loaded = sessionOf({
      hasCallsFromMessagesOnly: true,
      items: [
        { kind: 'message', key: 'm1', message: {
          sequence: 1, turnId: 'turn-1', role: 'user', text: 'Implement slugify.', toolCallId: null,
          toolName: null, toolArguments: null, toolOutput: null, createdAt: null,
        } },
        ...calls.map((call) => ({ kind: 'tool' as const, key: call.toolCallId, call })),
      ],
    });
    render(<SessionView flowId="session-1" flowType="CodingAgent" reloadKey={0} schema={schema} workQueuePermissions={[]} />);

    expect(screen.getAllByText(SESSION_COPY.pastCallsNote)).toHaveLength(1);
    expect(screen.getByText(SESSION_COPY.sessionStatus.waiting_for_user_message)).toBeTruthy();
    expect(screen.getByRole('button', { name: SESSION_COPY.reload })).toBeTruthy();
    const rows = calls.map((call) => screen.getByTestId(`tool-call-${call.toolCallId}`).querySelector('summary') as HTMLElement);
    expect(rows.map((row) => row.textContent)).toEqual(['Glob*.py', 'Read…/team-3/slug.py', 'Write…/team-3/test_slug.py']);
    for (const call of calls) expect(rows.some((row) => row.textContent?.includes(call.toolCallId))).toBe(false);
  });

  it('shows the name a sender declared on their message', () => {
    loaded = sessionOf({
      items: [
        { kind: 'message', key: 'm1', message: {
          sequence: 1, turnId: 'turn-1', role: 'user', text: 'Hi from my phone.', toolCallId: null,
          toolName: null, toolArguments: null, toolOutput: null, createdAt: null, senderName: 'Alice',
        } },
        { kind: 'message', key: 'm2', message: {
          sequence: 2, turnId: 'turn-1', role: 'user', text: 'And from the terminal.', toolCallId: null,
          toolName: null, toolArguments: null, toolOutput: null, createdAt: null, senderName: null,
        } },
      ],
    });
    render(<SessionView flowId="session-1" flowType="CodingAgent" reloadKey={0} schema={schema} workQueuePermissions={[]} />);

    const named = screen.getByText('Alice', { exact: false, selector: '.ses-who' });
    expect(named.getAttribute('title')).toBeNull();
    expect(named.textContent).toBe('Alice');
    expect(screen.getAllByText(SESSION_COPY.user)).toHaveLength(1);
  });

  it('draws bold and inline code in message text without reading it as HTML', () => {
    const { container } = render(<p>{messageTextParts('- **`slug.py`**: kept <b>as is</b>, see `tests`')}</p>);
    expect(container.querySelector('strong code')?.textContent).toBe('slug.py');
    expect(container.querySelectorAll('code')).toHaveLength(2);
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toBe('- slug.py: kept <b>as is</b>, see tests');
  });

  it('puts a pending approval in a warm status chip', () => {
    const waiting: ToolCallView = {
      ...pastCall('call-1', 'create_refund', '{"amount":24000}'),
      state: 'awaiting_approval', source: 'live', effect: 'non_idempotent_write', requiresApproval: true,
    };
    loaded = sessionOf({
      state: { status: 'running_tools', turnCount: 1, activeTurnId: 'turn-1', lastTurnError: null, acceptsTurnControl: true },
      items: [{ kind: 'tool', key: 'call-1', call: waiting }],
      waitingCalls: [waiting],
    });
    render(<SessionView flowId="session-1" flowType="CodingAgent" reloadKey={0} schema={schema} workQueuePermissions={[]} />);

    const chip = screen.getByText(SESSION_COPY.waitingForApproval(1));
    expect(chip.closest('.ses-status')?.getAttribute('data-tone')).toBe('attention');
    expect(screen.getByTestId('tool-call-call-1').dataset.tone).toBe('attention');
  });

  it('asks for Working as only where it blocks, with no banner at the top', () => {
    const operate = (rpcName: string): FlowV2Action => ({
      rpcName, label: rpcName, requiredPermission: 'coding.operate', input: { kind: 'object', fields: [] },
    });
    const actionSchema = { ...schema, steerUserMessage: operate('steer_user_message'), cancelTurn: operate('cancel_turn') };
    loaded = sessionOf({
      state: { status: 'running_model', turnCount: 1, activeTurnId: 'turn-1', lastTurnError: null, acceptsTurnControl: true },
    });
    render(
      <SessionView
        flowId="session-1"
        flowType="CodingAgent"
        onChooseWorkingAs={vi.fn()}
        reloadKey={0}
        schema={actionSchema}
        workQueuePermissions={[]}
      />,
    );

    expect(document.querySelector('.ses-permission')).toBeNull();
    // Each blocked control offers Work as where it is blocked: the composer in place of Send.
    const workAs = screen.getAllByRole('button', { name: SESSION_COPY.workAs('coding.operate') });
    expect(workAs.filter((button) => button.closest('.ses-controls') !== null)).toHaveLength(1);
    expect(screen.queryByText(SESSION_COPY.chooseWorkingAs('coding.operate'))).toBeNull();
    const composer = screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }) as HTMLTextAreaElement;
    expect(composer.disabled).toBe(true);
    expect(composer.placeholder).toBe(SESSION_COPY.composerWorkingAsPlaceholder('coding.operate'));
  });

  it('offers in the composer the permission that sending checks', () => {
    const action = (rpcName: string, permission: string): FlowV2Action => ({
      rpcName, label: rpcName, requiredPermission: permission, input: { kind: 'object', fields: [] },
    });
    const mixedSchema = {
      ...schema,
      answerQuestion: action('answer_question', 'answers.operate'),
      steerUserMessage: action('steer_user_message', 'steering.operate'),
    };
    loaded = sessionOf({});
    const onChooseWorkingAs = vi.fn();
    render(
      <SessionView
        flowId="session-1"
        flowType="CodingAgent"
        onChooseWorkingAs={onChooseWorkingAs}
        reloadKey={0}
        schema={mixedSchema}
        workQueuePermissions={[]}
      />,
    );

    const composerWorkAs = screen.getAllByRole('button', { name: SESSION_COPY.workAs('steering.operate') })
      .find((button) => button.closest('.ses-controls') !== null)!;
    expect(composerWorkAs).toBeTruthy();
    fireEvent.click(composerWorkAs);
    expect(onChooseWorkingAs).toHaveBeenCalledWith('steering.operate');
  });

  it('lets a reader choose Working as from the composer, then send to a session they did not start', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ invoked: true, output: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const operate = (rpcName: string): FlowV2Action => ({
      rpcName, label: rpcName, requiredPermission: 'dex-agents-cli.operate', input: { kind: 'object', fields: [] },
    });
    const cliSchema = {
      ...schema,
      resolveInterrupt: operate('resolve_interrupt'),
      answerQuestion: operate('answer_question'),
      steerUserMessage: operate('steer_user_message'),
      cancelTurn: operate('cancel_turn'),
    };
    loaded = sessionOf({});
    function RunPage() {
      const [permissions, setPermissions] = useState<string[]>([]);
      return (
        <SessionView
          flowId="session-1"
          flowType="DexAgentsClaudeSdkCliSession-abc123"
          onChooseWorkingAs={(permission) => setPermissions([permission])}
          reloadKey={0}
          schema={cliSchema}
          workQueuePermissions={permissions}
        />
      );
    }
    render(<RunPage />);

    expect(screen.queryByRole('button', { name: SESSION_COPY.send })).toBeNull();
    const composerWorkAs = screen.getAllByRole('button', { name: SESSION_COPY.workAs('dex-agents-cli.operate') })
      .find((button) => button.closest('.ses-controls') !== null);
    fireEvent.click(composerWorkAs as HTMLElement);

    const composer = screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }) as HTMLTextAreaElement;
    expect(composer.disabled).toBe(false);
    await waitFor(() => expect(document.activeElement).toBe(composer));
    expect(screen.queryByText(SESSION_COPY.chooseWorkingAs('dex-agents-cli.operate'))).toBeNull();
    fireEvent.change(composer, { target: { value: 'Please also check the tests' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v2/agent-sessions/messages');
    expect(JSON.parse(init.body as string)).toEqual({
      flowType: 'DexAgentsClaudeSdkCliSession-abc123',
      flowId: 'session-1',
      workQueuePermissions: ['dex-agents-cli.operate'],
      text: 'Please also check the tests',
    });
    expect(await screen.findByText(SESSION_COPY.steered)).toBeTruthy();
  });

  it('names Working as by the composer once it is set, and Change offers every choice', () => {
    const operate = (rpcName: string): FlowV2Action => ({
      rpcName, label: rpcName, requiredPermission: 'coding.operate', input: { kind: 'object', fields: [] },
    });
    const actionSchema = { ...schema, steerUserMessage: operate('steer_user_message'), cancelTurn: operate('cancel_turn') };
    loaded = sessionOf({});
    const onChooseWorkingAs = vi.fn();
    render(
      <SessionView
        flowId="session-1"
        flowType="CodingAgent"
        onChooseWorkingAs={onChooseWorkingAs}
        reloadKey={0}
        schema={actionSchema}
        workingAsOptions={['coding.operate', 'coding.review']}
        workingAsPermission="coding.operate"
        workQueuePermissions={['coding.operate']}
      />,
    );
    const line = screen.getByText(SESSION_COPY.actingAs('coding.operate')).closest('p')!;
    expect(line.closest('.ses-controls')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.changeWorkingAs }));
    const select = screen.getByRole('combobox', { name: SESSION_COPY.workingAsLabel }) as HTMLSelectElement;
    expect([...select.options].map((option) => option.textContent)).toEqual(['Anyone', 'coding.operate', 'coding.review']);
    fireEvent.change(select, { target: { value: '' } });
    expect(onChooseWorkingAs).toHaveBeenCalledWith('');
  });
});

const userMessage = (sequence: number, text: string, origin?: string | null) => ({
  kind: 'message' as const, key: `m${sequence}`, message: {
    sequence, turnId: 'turn-1', role: 'user', text, toolCallId: null, toolName: null,
    toolArguments: null, toolOutput: null, createdAt: null, origin,
  },
});

const waitingCall = (toolCallId: string): ToolCallView => ({
  ...pastCall(toolCallId, 'create_refund', '{"amount":24000}'),
  state: 'awaiting_approval', source: 'live', effect: 'non_idempotent_write', requiresApproval: true,
  interrupt: {
    interruptId: `interrupt-${toolCallId}`, kind: 'tool_approval', toolCallId, toolName: 'create_refund',
    arguments: '{"amount":24000}', createdAt: null, deadline: null, question: null, choices: [], allowsFreeText: true,
  },
});

function renderSession(reloadKey = 0) {
  return <SessionView flowId="session-1" flowType="CodingAgent" reloadKey={reloadKey} schema={schema} workQueuePermissions={[]} />;
}

describe('SessionView codec switches', () => {
  const unknownOutcome: ToolCallView = { ...pastCall('call-7', 'issue_refund', '{}'), state: 'outcome_unknown', source: 'live' };
  const steerBox = () => screen.getByRole('textbox', { name: SESSION_COPY.steerLabel }) as HTMLTextAreaElement;
  const steerSchema = {
    ...schema,
    steerUserMessage: {
      rpcName: 'steer_user_message', label: 'steer_user_message', requiredPermission: 'coding.operate',
      input: { kind: 'object', fields: [] },
    },
  } as unknown as typeof schema;
  const renderSession = () => (
    <SessionView flowId="session-1" flowType="CodingAgent" reloadKey={0} schema={steerSchema} workQueuePermissions={[]} />
  );

  it('drops the Tell the agent text filled from a decrypted card when the codec store changes', () => {
    loaded = sessionOf({ items: [{ kind: 'tool', key: 'tool:call-7', call: unknownOutcome }] });
    const { rerender } = render(renderSession());
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.tellAgent }));
    expect(steerBox().value).toBe(SESSION_COPY.tellAgentPrefix('issue_refund', 'call-7'));

    codecState.store = { codec: null };
    rerender(renderSession());
    expect(steerBox().value).toBe('');
  });

  const otherOutcome: ToolCallView = { ...pastCall('call-8', 'lookup_order', '{}'), state: 'outcome_unknown', source: 'live' };
  const firstPrefill = SESSION_COPY.tellAgentPrefix('issue_refund', 'call-7');
  /** Ways an operator can keep the decrypted text in a draft without a send. */
  const draftEdits: { name: string; edit: () => void }[] = [
    { name: 'a punctuation edit', edit: () => fireEvent.change(steerBox(), { target: { value: `${firstPrefill.replace(':', ';')}go` } }) },
    { name: 'a duplicate paste', edit: () => fireEvent.change(steerBox(), { target: { value: `${firstPrefill}${firstPrefill}go` } }) },
    {
      name: 'clearing and then restoring the text',
      edit: () => {
        fireEvent.change(steerBox(), { target: { value: '' } });
        fireEvent.change(steerBox(), { target: { value: `${firstPrefill}go` } });
      },
    },
    {
      name: 'filling a second call and restoring the first',
      edit: () => {
        fireEvent.click(screen.getAllByRole('button', { name: SESSION_COPY.tellAgent })[1]);
        fireEvent.change(steerBox(), { target: { value: `${firstPrefill}go` } });
      },
    },
  ];
  const exits = [
    { name: 'Send', button: SESSION_COPY.send, path: '/api/v2/agent-sessions/messages', activeTurnId: null },
    { name: 'steer', button: SESSION_COPY.steer, path: '/api/v2/actions', activeTurnId: 'turn-2' },
  ];
  const fetchBodies = () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ invoked: true, output: true })));
    vi.stubGlobal('fetch', fetcher);
    return () => fetcher.mock.calls.map((call) => String((call as unknown as [string, RequestInit])[1]?.body ?? ''));
  };
  const renderOperable = () => (
    <SessionView flowId="session-1" flowType="CodingAgent" reloadKey={0} schema={steerSchema} workQueuePermissions={['coding.operate']} />
  );

  for (const exit of exits) {
    for (const { name, edit } of draftEdits) {
      it(`clears a draft that held decrypted text after ${name}, so ${exit.name} never sends it in plaintext`, async () => {
        const bodies = fetchBodies();
        loaded = sessionOf({
          state: { status: 'running_model', turnCount: 1, activeTurnId: exit.activeTurnId, lastTurnError: null, acceptsTurnControl: true },
          items: [
            { kind: 'tool', key: 'tool:call-7', call: unknownOutcome },
            { kind: 'tool', key: 'tool:call-8', call: otherOutcome },
          ],
        });
        const { rerender } = render(renderOperable());
        fireEvent.click(screen.getAllByRole('button', { name: SESSION_COPY.tellAgent })[0]);
        edit();

        codecState.store = { codec: null };
        rerender(renderOperable());
        expect(steerBox().value).toBe('');
        expect(screen.getByText(SESSION_COPY.steerDraftDropped)).toBeTruthy();

        fireEvent.change(steerBox(), { target: { value: 'Check the refund first.' } });
        fireEvent.click(screen.getByRole('button', { name: exit.button }));
        await waitFor(() => expect(bodies().length).toBe(1));
        expect(bodies()[0]).toContain('Check the refund first.');
        for (const secret of ['issue_refund', 'call-7', 'lookup_order', 'call-8']) expect(bodies()[0]).not.toContain(secret);
      });
    }
  }

  it('keeps the text box after a send of a draft that never held decrypted text', async () => {
    fetchBodies();
    loaded = sessionOf({ items: [] });
    render(renderOperable());
    const box = steerBox();
    fireEvent.change(box, { target: { value: 'Plain question.' } });
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    await waitFor(() => expect(steerBox().value).toBe(''));
    expect(steerBox()).toBe(box);
  });

  it('mounts a new text box when a codec switch clears a filled draft', () => {
    loaded = sessionOf({ items: [{ kind: 'tool', key: 'tool:call-7', call: unknownOutcome }] });
    const { rerender } = render(renderOperable());
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.tellAgent }));
    const filledBox = steerBox();
    codecState.store = { codec: null };
    rerender(renderOperable());
    expect(steerBox()).not.toBe(filledBox);
  });

  it('keeps a new draft after a send took the decrypted text', async () => {
    fetchBodies();
    loaded = sessionOf({ items: [{ kind: 'tool', key: 'tool:call-7', call: unknownOutcome }] });
    const { rerender } = render(renderOperable());
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.tellAgent }));
    const filledBox = steerBox();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.send }));
    await waitFor(() => expect(steerBox().value).toBe(''));
    // A new text box has no undo history that could bring the decrypted text back.
    expect(steerBox()).not.toBe(filledBox);
    fireEvent.change(steerBox(), { target: { value: 'A new question.' } });

    codecState.store = { codec: null };
    rerender(renderOperable());
    expect(steerBox().value).toBe('A new question.');
  });
});

describe('SessionView notes and long text', () => {
  it('shows a note the session wrote as a closed Dex note row, not as a user message', () => {
    const note = '[Dex] The user stopped the previous turn after these tool calls ran:\n- fetch {"url":"x"} -> succeeded: <html>…</html>\nDo not repeat these tool calls unless the user asks again.';
    loaded = sessionOf({ items: [userMessage(1, 'Fetch x.'), userMessage(2, note, 'turn_cancelled_note')] });
    render(renderSession());

    expect(screen.getAllByText(SESSION_COPY.user)).toHaveLength(1);
    const row = screen.getByText(SESSION_COPY.dexNoteSummary('turn_cancelled_note')).closest('details') as HTMLDetailsElement;
    expect(row.className).toBe('ses-dexnote');
    expect(row.open).toBe(false);
    expect(row.querySelector('summary')?.textContent).toContain(SESSION_COPY.dexNote);
    expect(row.querySelector('.ses-dexnote-text')?.textContent).toBe(note);
  });

  it('shows a note with an origin from a later release as a Dex note too', () => {
    loaded = sessionOf({ items: [userMessage(1, 'Something the session said.', 'origin_from_a_later_release')] });
    render(renderSession());

    expect(screen.queryByText(SESSION_COPY.user)).toBeNull();
    expect(screen.getByText(SESSION_COPY.dexNoteSummary('origin_from_a_later_release'))).toBeTruthy();
    expect(SESSION_COPY.dexNoteSummary('turn_steered_note')).toContain('steered');
  });

  it('shows the first lines of a long message until the reader asks for more', () => {
    const long = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
    loaded = sessionOf({ items: [userMessage(1, long), userMessage(2, 'short')] });
    render(renderSession());

    const texts = [...document.querySelectorAll('.ses-text')];
    expect(texts.map((text) => text.getAttribute('data-collapsed'))).toEqual(['true', null]);
    expect(screen.getAllByRole('button', { name: SESSION_COPY.showMore })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.showMore }));
    expect(texts[0].getAttribute('data-collapsed')).toBeNull();
    expect(screen.getByRole('button', { name: SESSION_COPY.showLess }).getAttribute('aria-expanded')).toBe('true');
  });
});

describe('SessionView scrolling', () => {
  function stubScrollIntoView() {
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = vi.fn(function scrollIntoView(this: Element) { scrolled.push(this); });
    return scrolled;
  }

  function placeLatestBelowTheView() {
    const below = { top: 5000, bottom: 5000, left: 0, right: 0, width: 0, height: 0, x: 0, y: 5000, toJSON: () => ({}) };
    const original = Element.prototype.getBoundingClientRect;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
      return this.classList.contains('ses-latest') ? below as DOMRect : original.call(this);
    });
  }

  it('follows a new item while the reader is at the newest one, but not on the first read', () => {
    const scrolled = stubScrollIntoView();
    loaded = sessionOf({ items: [userMessage(1, 'First.')] });
    const { rerender } = render(renderSession());
    expect(scrolled).toHaveLength(0);

    loaded = sessionOf({ items: [userMessage(1, 'First.'), userMessage(2, 'Second.')] });
    rerender(renderSession(1));
    expect(scrolled.map((element) => element.className)).toEqual(['ses-latest']);
    expect(screen.queryByRole('button', { name: SESSION_COPY.jumpToLatest })).toBeNull();
  });

  it('offers Jump to latest instead of following when the reader scrolled up', () => {
    const scrolled = stubScrollIntoView();
    placeLatestBelowTheView();
    loaded = sessionOf({ items: [userMessage(1, 'First.')] });
    const { rerender } = render(renderSession());
    loaded = sessionOf({ items: [userMessage(1, 'First.'), userMessage(2, 'Second.')] });
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.jumpToLatest }));
    expect(scrolled.map((element) => element.className)).toEqual(['ses-latest']);
  });

  const running = { status: 'running_tools', turnCount: 1, activeTurnId: 'turn-1', lastTurnError: null, acceptsTurnControl: true };
  const resolveInterrupt: FlowV2Action = {
    rpcName: 'resolve_interrupt', label: 'resolve_interrupt', requiredPermission: 'coding.operate',
    input: { kind: 'object', fields: [] },
  };
  const operableSession = (reloadKey = 0) => (
    <SessionView
      flowId="session-1"
      flowType="CodingAgent"
      reloadKey={reloadKey}
      schema={{ ...schema, resolveInterrupt }}
      workQueuePermissions={['coding.operate']}
    />
  );
  const withWaitingCalls = (...calls: ToolCallView[]) => sessionOf({
    state: running,
    items: [userMessage(1, 'Refund orders.'), ...calls.map((call) => ({ kind: 'tool' as const, key: call.toolCallId, call }))],
    waitingCalls: calls,
  });

  it('brings the controls of a call that starts waiting into view for a reader at the end', () => {
    const scrolled = stubScrollIntoView();
    loaded = sessionOf({ items: [userMessage(1, 'Refund orders.')] });
    const { rerender } = render(renderSession());

    loaded = withWaitingCalls(waitingCall('call-1'));
    rerender(renderSession(1));
    expect(scrolled).toEqual([document.querySelector('.ses-latest'), screen.getByTestId('approval-interrupt-call-1')]);

    // A later read of the same waiting call does not scroll again.
    rerender(renderSession(2));
    expect(scrolled).toHaveLength(2);
  });

  it('leaves a reader who scrolled up where they are when a call starts waiting', () => {
    const scrolled = stubScrollIntoView();
    placeLatestBelowTheView();
    loaded = sessionOf({ items: [userMessage(1, 'Refund orders.')] });
    const { rerender } = render(renderSession());

    loaded = withWaitingCalls(waitingCall('call-1'));
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);
    expect(screen.getByRole('button', { name: SESSION_COPY.waitingForApproval(1) })).toBeTruthy();
  });

  it('does not move the view while the reader works in another waiting call', () => {
    const scrolled = stubScrollIntoView();
    loaded = withWaitingCalls(waitingCall('call-1'));
    const { rerender } = render(operableSession());
    screen.getByRole('button', { name: SESSION_COPY.approve }).focus();

    loaded = withWaitingCalls(waitingCall('call-1'), waitingCall('call-2'));
    rerender(operableSession(1));
    expect(scrolled).toHaveLength(0);
  });

  it('stops following once the reader opens a long message that pushes the end down', () => {
    const scrolled = stubScrollIntoView();
    const observers: ResizeObserverCallback[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { observers.push(callback); }
      observe() {}
      disconnect() {}
    });
    const runFrames = queueAnimationFrames();
    const long = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
    loaded = sessionOf({ items: [userMessage(1, long)] });
    const { rerender } = render(renderSession());
    expect(screen.queryByRole('button', { name: SESSION_COPY.jumpToLatest })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.showMore }));
    placeLatestBelowTheView();
    act(() => observers.forEach((callback) => callback([], {} as ResizeObserver)));
    runFrames();
    expect(screen.getByRole('button', { name: SESSION_COPY.jumpToLatest })).toBeTruthy();

    loaded = sessionOf({ items: [userMessage(1, long), userMessage(2, 'New message.')] });
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);
    expect(screen.getByRole('button', { name: SESSION_COPY.jumpToLatest })).toBeTruthy();
  });

  /** Queues animation frames without running them, as a browser does until its next frame. */
  function queueAnimationFrames() {
    const frames = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(nextId, callback);
      return nextId++;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
    return () => act(() => {
      const due = [...frames.values()];
      frames.clear();
      due.forEach((callback) => callback(0));
    });
  }

  it('does not follow a reader who scrolled up just before a new message, within the same frame', () => {
    const scrolled = stubScrollIntoView();
    queueAnimationFrames();
    let scrollTop = 900;
    const container = document.scrollingElement ?? document.documentElement;
    Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => scrollTop });
    try {
      loaded = sessionOf({ items: [userMessage(1, 'First.')] });
      const { rerender } = render(renderSession());

      scrollTop = 600;
      fireEvent.scroll(document);
      loaded = sessionOf({ items: [userMessage(1, 'First.'), userMessage(2, 'Second.')] });
      rerender(renderSession(1));
      expect(scrolled).toHaveLength(0);
    } finally {
      delete (container as Partial<Element> & { scrollTop?: number }).scrollTop;
    }
  });

  it('keeps following a reader whose view only scrolled down', () => {
    const scrolled = stubScrollIntoView();
    queueAnimationFrames();
    let scrollTop = 600;
    const container = document.scrollingElement ?? document.documentElement;
    Object.defineProperty(container, 'scrollTop', { configurable: true, get: () => scrollTop });
    try {
      loaded = sessionOf({ items: [userMessage(1, 'First.')] });
      const { rerender } = render(renderSession());

      scrollTop = 900;
      fireEvent.scroll(document);
      loaded = sessionOf({ items: [userMessage(1, 'First.'), userMessage(2, 'Second.')] });
      rerender(renderSession(1));
      expect(scrolled.map((element) => element.className)).toEqual(['ses-latest']);
    } finally {
      delete (container as Partial<Element> & { scrollTop?: number }).scrollTop;
    }
  });

  it('does not follow a reader who opened a long message just before a new message, within the same frame', () => {
    const scrolled = stubScrollIntoView();
    const runFrames = queueAnimationFrames();
    const long = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n');
    loaded = sessionOf({ items: [userMessage(1, long)] });
    const { rerender } = render(renderSession());

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.showMore }));
    loaded = sessionOf({ items: [userMessage(1, long), userMessage(2, 'New message.')] });
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);

    // The frame's full measure then decides; here the end still fits, so following resumes.
    runFrames();
    expect(screen.queryByRole('button', { name: SESSION_COPY.jumpToLatest })).toBeNull();
  });

  it('does not follow a reader who clicked a Dex note open, before its toggle event or a measure', () => {
    const scrolled = stubScrollIntoView();
    queueAnimationFrames();
    loaded = sessionOf({ items: [userMessage(1, 'A note.', 'turn_steered_note')] });
    const { rerender } = render(renderSession());

    const note = document.querySelector('details.ses-dexnote') as HTMLDetailsElement;
    fireEvent.click(note.querySelector('summary') as HTMLElement);
    expect(note.open).toBe(true);
    loaded = sessionOf({ items: [userMessage(1, 'A note.', 'turn_steered_note'), userMessage(2, 'New message.')] });
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);
  });

  it('does not follow a reader who clicked a tool call open, before its toggle event or a measure', () => {
    const scrolled = stubScrollIntoView();
    queueAnimationFrames();
    const call = pastCall('call-1', 'Read', '{"file_path":"/tmp/a.py"}');
    const items = [{ kind: 'tool' as const, key: 'call-1', call }];
    loaded = sessionOf({ items });
    const { rerender } = render(renderSession());

    const card = document.querySelector('details.atc-disclosure') as HTMLDetailsElement;
    expect(card.open).toBe(false);
    fireEvent.click(card.querySelector('summary') as HTMLElement);
    expect(card.open).toBe(true);
    loaded = sessionOf({ items: [...items, userMessage(2, 'New message.')] });
    rerender(renderSession(1));
    expect(scrolled).toHaveLength(0);
  });

  it('keeps following after a tool card opens by itself and fires its toggle event', async () => {
    const scrolled = stubScrollIntoView();
    const runFrames = queueAnimationFrames();
    loaded = sessionOf({ items: [userMessage(1, 'Refund orders.')] });
    const { rerender } = render(renderSession());
    loaded = withWaitingCalls(waitingCall('call-1'));
    rerender(renderSession(1));
    expect((document.querySelector('details.atc-disclosure') as HTMLDetailsElement).open).toBe(true);
    // Let the asynchronous toggle event fire, then the measure it queued.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    runFrames();

    scrolled.length = 0;
    loaded = { ...loaded, view: { ...loaded.view, items: [...loaded.view.items, userMessage(2, 'New message.')] } };
    rerender(renderSession(2));
    expect(scrolled.map((element) => element.className)).toEqual(['ses-latest']);
  });

  it('keeps following after a click that opens nothing', () => {
    const scrolled = stubScrollIntoView();
    queueAnimationFrames();
    loaded = sessionOf({ items: [userMessage(1, 'First.')] });
    const { rerender } = render(renderSession());
    fireEvent.click(document.querySelector('.ses-text') as HTMLElement);

    loaded = sessionOf({ items: [userMessage(1, 'First.'), userMessage(2, 'Second.')] });
    rerender(renderSession(1));
    expect(scrolled.map((element) => element.className)).toEqual(['ses-latest']);
  });

  it('keeps measuring the composer after StrictMode sets the effects up twice', () => {
    const runFrames = queueAnimationFrames();
    loaded = sessionOf({ items: [userMessage(1, 'First.')] });
    render(<StrictMode>{renderSession()}</StrictMode>);
    runFrames();
    const section = document.querySelector('section.ses') as HTMLElement;
    expect(section.style.getPropertyValue('--ses-composer-height')).toBe('0px');
  });

  it('jumps from the waiting chip to the call and focuses its first control', () => {
    const scrolled = stubScrollIntoView();
    loaded = withWaitingCalls(waitingCall('call-1'));
    render(operableSession());
    expect(scrolled).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.waitingForApproval(1) }));
    const controls = screen.getByTestId('approval-interrupt-call-1');
    expect(scrolled).toEqual([controls]);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: SESSION_COPY.approve }));
  });
});

describe('SessionView fork', () => {
  const agentMessage = (sequence: number, turnId: string, turnEndEventId?: string) => ({
    kind: 'message' as const, key: `m${sequence}`, turnEndEventId, message: {
      sequence, turnId, role: 'assistant', text: `Answer ${sequence}.`, toolCallId: null, toolName: null,
      toolArguments: null, toolOutput: null, createdAt: null,
    },
  });
  const runningTurn = { status: 'running_model', turnCount: 2, activeTurnId: 'turn-2', lastTurnError: null, acceptsTurnControl: true };

  function renderForkable(onSessionForked = vi.fn()) {
    render(
      <SessionView
        flowId="builtin-20261113-203123-3efeb4"
        flowType="CodingAgent"
        reloadKey={0}
        schema={schema}
        workQueuePermissions={[]}
        onSessionForked={onSessionForked}
      />,
    );
    return onSessionForked;
  }

  const fetchFork = () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ flowId: 'x', runId: 'run-9' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    return () => JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)) as Record<string, unknown>;
  };

  it('offers both forks between turns, only on a turn-ending message', () => {
    loaded = sessionOf({
      latestTurnEndEventId: '14',
      items: [userMessage(1, 'Hi.'), agentMessage(2, 'turn-1'), agentMessage(3, 'turn-1', '14')],
    });
    renderForkable();
    expect(screen.getByRole('button', { name: SESSION_COPY.forkSession })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: SESSION_COPY.forkFromMessage })).toHaveLength(1);
  });

  it('hides the current fork and the running turn message fork while a turn runs', () => {
    loaded = sessionOf({
      state: runningTurn,
      latestTurnEndEventId: '14',
      items: [agentMessage(3, 'turn-1', '14'), userMessage(4, 'More.'), agentMessage(5, 'turn-2', '20')],
    });
    renderForkable();
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkSession })).toBeNull();
    expect(screen.getAllByRole('button', { name: SESSION_COPY.forkFromMessage })).toHaveLength(1);
  });

  it('hides Fork session while an interrupt waits, even one without a matching tool call', () => {
    const interrupt = { interruptId: 'i1', toolCallId: 'gone', kind: 'approval' } as unknown as NonNullable<SessionReadView['pendingInterrupts']>[number];
    loaded = sessionOf({ latestTurnEndEventId: '14', pendingInterrupts: [interrupt], items: [agentMessage(3, 'turn-1', '14')] });
    renderForkable();
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkSession })).toBeNull();
  });

  it('hides Fork session when the latest turn end is outside the loaded history', () => {
    loaded = sessionOf({ items: [agentMessage(3, 'turn-1')] });
    renderForkable();
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkSession })).toBeNull();
  });

  it('forks a session with no turn yet from its beginning', async () => {
    const requestBody = fetchFork();
    loaded = sessionOf({
      state: { status: 'waiting_for_user_message', turnCount: 0, activeTurnId: null, lastTurnError: null, acceptsTurnControl: false },
    });
    const onSessionForked = renderForkable();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));
    await waitFor(() => expect(screen.getByText(/inherits the default task queue/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    await waitFor(() => expect(onSessionForked).toHaveBeenCalled());
    expect(requestBody()).toMatchObject({ pointType: 2 });
    expect(requestBody()).not.toHaveProperty('eventId');
  });

  it('keeps the pinned turn end when a turn starts after the dialog opens', async () => {
    const requestBody = fetchFork();
    loaded = sessionOf({ latestTurnEndEventId: '9007199254740993', items: [agentMessage(3, 'turn-1', '9007199254740993')] });
    const onSessionForked = vi.fn();
    const view = (reloadKey: number) => (
      <SessionView
        flowId="builtin-20261113-203123-3efeb4"
        flowType="CodingAgent"
        reloadKey={reloadKey}
        schema={schema}
        workQueuePermissions={[]}
        onSessionForked={onSessionForked}
      />
    );
    const { rerender } = render(view(0));
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));

    loaded = sessionOf({
      state: runningTurn,
      latestTurnEndEventId: '9007199254740999',
      items: [agentMessage(3, 'turn-1', '9007199254740993'), userMessage(4, 'More.')],
    });
    rerender(view(1));
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkSession })).toBeNull();
    await waitFor(() => expect(screen.getByText(/inherits the default task queue/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));

    await waitFor(() => expect(onSessionForked).toHaveBeenCalled());
    expect(requestBody()).toMatchObject({ pointType: 6, eventId: '9007199254740993' });
  });

  it('opens no fork dialog when the server reports protocol 5 at the click', async () => {
    loaded = sessionOf({ latestTurnEndEventId: '14', items: [agentMessage(3, 'turn-1', '14')] });
    renderForkable();
    serverProtocol.version = 5;
    try {
      fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));
      // One macrotask settles the re-read; at protocol 6 the dialog is open by then.
      await act(async () => { await new Promise((settled) => setTimeout(settled, 0)); });
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      serverProtocol.version = 6;
    }
  });

  it('opens no fork dialog when an older read of 6 answers after a newer read of 5', async () => {
    loaded = sessionOf({ latestTurnEndEventId: '14', items: [agentMessage(3, 'turn-1', '14')] });
    renderForkable();
    serverProtocol.isHolding = true;
    try {
      fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));
      fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));
      const [olderRead, newerRead] = serverProtocol.pending;
      newerRead(5);
      olderRead(6);
      await act(async () => { await new Promise((settled) => setTimeout(settled, 0)); });
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      serverProtocol.isHolding = false;
      serverProtocol.pending = [];
    }
  });

  it('offers no fork without a place to open the new session', () => {
    loaded = sessionOf({ latestTurnEndEventId: '14', items: [agentMessage(3, 'turn-1', '14')] });
    render(renderSession());
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkSession })).toBeNull();
    expect(screen.queryByRole('button', { name: SESSION_COPY.forkFromMessage })).toBeNull();
  });

  it('forks from a message onto the new session task queue and opens the new session', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ flowId: 'x', runId: 'run-9' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    // The source runs on its own session task queue, as the Agents CLI starts it.
    loaded = { ...sessionOf({ items: [agentMessage(3, 'turn-1', '14')] }), taskQueue: 's-d62aab3ae1bd8c5cf84f' };
    const onSessionForked = renderForkable();

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkFromMessage }));
    const sessionIdInput = await screen.findByLabelText(/^New session ID/) as HTMLInputElement;
    expect(sessionIdInput.value).toMatch(/^builtin-\d{8}-\d{6}-[0-9a-f]{6}$/);
    fireEvent.change(sessionIdInput, { target: { value: 'x' } });
    await waitFor(() => expect(screen.getByText('s-2d711642b726b0440162')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));

    await waitFor(() => expect(onSessionForked).toHaveBeenCalledWith('x', 'run-9'));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/flows/clone-fork');
    expect(JSON.parse(String(init.body))).toMatchObject({
      sourceFlowId: 'builtin-20261113-203123-3efeb4',
      sourceRunId: 'run-1',
      flowId: 'x',
      pointType: 6,
      eventId: '14',
      taskQueue: 's-2d711642b726b0440162',
      deleteAttributeKeys: ['SessionTerminalLease', 'SessionLastTerminalEnvironment'],
      idReusePolicy: 3,
      reason: 'Fork session builtin-20261113-203123-3efeb4 after event 14',
    });
  });

  it('lets the fork of a session on the default task queue inherit it', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ flowId: 'x', runId: 'run-9' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    loaded = sessionOf({ latestTurnEndEventId: '14', items: [agentMessage(3, 'turn-1', '14')] });
    const onSessionForked = renderForkable();

    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.forkSession }));
    await waitFor(() => expect(screen.getByText(/inherits the default task queue/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));

    await waitFor(() => expect(onSessionForked).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      pointType: 6,
      eventId: '14',
      deleteAttributeKeys: ['SessionTerminalLease', 'SessionLastTerminalEnvironment'],
    });
    expect(body).not.toHaveProperty('taskQueue');
  });
});

describe('SessionView approval rules', () => {
  const rememberingResolve: FlowV2Action = {
    rpcName: 'resolve_interrupt', label: 'resolve_interrupt', requiredPermission: 'coding.operate',
    input: {
      kind: 'object',
      fields: ['interrupt_id', 'approved', 'rejection_message', 'remember_rule_kind'].map((fieldName) => ({
        fieldName, valueType: fieldName === 'approved' ? 'bool' : 'string', source: 'user', required: false, description: '',
      })) as NonNullable<FlowV2Action['input']['fields']>,
    },
  };
  const bashCall: ToolCallView = {
    ...waitingCall('call-1'),
    toolName: 'Bash',
    argumentsText: '{"command":"git status"}',
    approvalRuleArgument: 'command',
  };
  const sessionWithModes = (approvalModes: { mode: string; label: string; description: string }[]) => sessionOf({
    state: {
      status: 'running_tools', turnCount: 1, activeTurnId: 'turn-1', lastTurnError: null, acceptsTurnControl: true, approvalModes,
    },
    items: [{ kind: 'tool', key: 'call-1', call: bashCall }],
    waitingCalls: [bashCall],
  });
  const renderOperable = () => (
    <SessionView
      flowId="session-1"
      flowType="CodingAgent"
      reloadKey={0}
      schema={{ ...schema, resolveInterrupt: rememberingResolve }}
      workQueuePermissions={['coding.operate']}
    />
  );

  it('approves and adds an exact-argument rule from the approval card', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ invoked: true, output: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    loaded = sessionWithModes([{ mode: 'low_risk', label: 'Accept edits', description: '' }]);
    render(renderOperable());
    fireEvent.click(screen.getByRole('button', { name: 'Approve, and don’t ask again for git status in this session' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).input).toEqual({
      interrupt_id: 'interrupt-call-1', approved: true, remember_rule_kind: 'exact_argument',
    });
  });

  it('offers no rule when the session offers no modes', () => {
    loaded = sessionWithModes([]);
    render(renderOperable());
    expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /don’t ask again/ })).toBeNull();
  });
});
