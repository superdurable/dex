// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreferencesProvider } from '../providers';
import { useWebCatalog, WebCatalogProvider } from '../catalog/WebCatalogProvider';
import { clearFlowTypeDefinitionCache } from '../catalog/flowTypeDefinitionCache';
import { SESSION_COPY } from '../agents/copy';
import { AGENT_INBOX_COPY } from './agentCopy';
import { WorkQueueWorkspace } from './WorkQueueWorkspace';

/** The graph Dex Agents publishes, with the Flow type and permission filled in as the renderer does. */
function sessionGraph(flowType: string, permission: string) {
  // jsdom gives import.meta.url an http scheme, so the path starts at the web module.
  const path = `${process.cwd()}/../agents/conformance/session_graph.json`;
  const graph = JSON.parse(readFileSync(path, 'utf8').replaceAll('<action-permission>', permission));
  graph.flow.name = flowType;
  return graph;
}

/** A v2 catalog entry for a session graph, with the session parts Dex Web's server reads from it. */
function sessionCatalogEntry(flowType: string, permission: string) {
  const graph = sessionGraph(flowType, permission);
  const nodes = graph.nodes as { kind: string; name: string }[];
  return {
    flowType,
    definition: graph.v2,
    definitionRevision: `r-${flowType}`,
    agentSession: {
      language: graph.source.language,
      hasQuestions: nodes.some((node) => node.kind === 'step' && node.name === 'AwaitQuestionAnswer'),
      rpcNames: nodes.filter((node) => node.kind === 'rpc').map((node) => node.name),
    },
  };
}

const view = { rpcName: 'GetDexSummary', fields: [] };
const soon = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

interface Session {
  flowType: string;
  interrupts: Record<string, unknown>[];
  calls: Record<string, unknown>[];
}

function approval(id: string, message: string, deadline: string | null) {
  return {
    interrupt_id: id, kind: 'tool_approval', tool_call_id: id, tool_name: 'publish_note',
    arguments: JSON.stringify({ message }), created_at: soon(-5), deadline, question: null, choices: [], allows_free_text: true,
  };
}

const contracts: Record<string, unknown> = {
  FinanceAgent: sessionCatalogEntry('FinanceAgent', 'finance.operate'),
  OrderFlow: {
    flowType: 'OrderFlow', definition: { indexedAttributes: [], summary: view, display: view, actions: [] }, definitionRevision: 'r-OrderFlow',
  },
  SupportAgent: sessionCatalogEntry('SupportAgent', 'support.operate'),
};

/** A suffix the test adds to a Flow type's storage and definition revisions, as when a newer one is uploaded. */
let revisionSuffixes: Record<string, string> = {};
/** How many of the next list reads answer HTTP 503. */
let failingListReads = 0;
/** While set, definition reads of these Flow types wait for their promise. */
let heldDefinitionReads = new Map<string, Promise<void>>();

function stubServer(sessions: Record<string, Session>, actionReply: (body: Record<string, unknown>) => Response) {
  const searches: Record<string, unknown>[] = [];
  const searchedRevisions: string[] = [];
  const actions: Record<string, unknown>[] = [];
  /** The definition revision header of every Action request, including those Dex Server refused. */
  const actionRevisions: string[] = [];
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  vi.stubGlobal('fetch', vi.fn(handle));
  async function handle(url: string, init?: RequestInit) {
    const path = new URL(url, 'http://dex.test');
    const flowId = path.searchParams.get('flowId') ?? '';
    if (url === '/api/flow-definition-types') {
      if (failingListReads > 0) {
        failingListReads -= 1;
        return json({ error: 'catalog unavailable' }, 503);
      }
      return json({
        configured: true, operatorAPI: true,
        flowTypes: Object.keys(contracts).map((flowType) => ({
          flowType, source: 'uploaded', revision: `s-${flowType}${revisionSuffixes[flowType] ?? ''}`,
        })),
      });
    }
    if (path.pathname === '/api/flow-definitions/by-type') {
      const flowType = path.searchParams.get('flowType') ?? '';
      await heldDefinitionReads.get(flowType);
      const suffix = revisionSuffixes[flowType] ?? '';
      const definitionRevision = `r-${flowType}${suffix}`;
      return json({
        flowType, definitionRevision, definitions: [], revision: `s-${flowType}${suffix}`,
        v2: { ...(contracts[flowType] as Record<string, unknown>), definitionRevision },
      });
    }
    if (url === '/api/v2/search') {
      searches.push(JSON.parse(String(init?.body)));
      searchedRevisions.push(new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '');
      return json({
        flows: Object.entries(sessions).filter(([, session]) => session.interrupts.length > 0).map(([id, session]) => ({
          flowId: id, flowType: session.flowType, flowStatus: 'Running', flowStatusCode: 1,
          startTime: soon(-10), closeTime: null, indexedAttributes: {},
        })),
        nextPageToken: '',
      });
    }
    if (path.pathname === '/api/flows/summary') return json({ flowId, runId: `run-${flowId}`, flowType: sessions[flowId].flowType, flowStatus: 'Running', flowStatusCode: 1, runAttempt: 1 });
    if (path.pathname === '/api/flows/state') {
      return json({
        activeStepExecutions: [],
        attributes: [
          { key: 'AgentState', value: { status: 'running_tools', turn_count: 0, active_turn_id: 'turn-1', accepts_turn_control: true } },
          { key: 'PendingInterrupts', value: sessions[flowId].interrupts },
          { key: 'AgentMessages/000000000001', value: { sequence: 1, turn_id: 'turn-1', role: 'user', text: `Please help with ${flowId}`, created_at: soon(-6) } },
          ...sessions[flowId].calls.map((call) => ({
            key: `AgentToolCalls/${String(call.tool_call_id)}`,
            value: { turn_id: 'turn-1', effect: 'non_idempotent_write', requires_approval: true, ...call },
          })),
        ],
      });
    }
    // Without history the panel shows message text only, which these tests do not need.
    if (path.pathname === '/api/flows/history' || path.pathname === '/api/flows/wait') {
      return json({ error: 'history unavailable' }, 503);
    }
    if (url === '/api/v2/actions') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const revision = new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '';
      actionRevisions.push(revision);
      // As Dex Server does, an out-of-date definition revision runs nothing.
      if (revision !== `r-${String(body.flowType)}${revisionSuffixes[String(body.flowType)] ?? ''}`) {
        return json({ error: 'changed', code: 'FLOW_DEFINITION_CHANGED' }, 409);
      }
      actions.push(body);
      return actionReply(body);
    }
    return new Response('{}', { status: 404 });
  }
  return { searches, searchedRevisions, actions, actionRevisions };
}

function LocationProbe() {
  const location = useLocation();
  const { refreshFlowTypes } = useWebCatalog();
  return (
    <>
      <p aria-label="location">{`${location.pathname}${location.search}`}</p>
      <button onClick={() => void refreshFlowTypes()} type="button">Reread the list</button>
    </>
  );
}

function renderInbox(entry = '/v1/work-queue?view=agents') {
  render(
    <PreferencesProvider>
      <MemoryRouter initialEntries={[entry]}>
        <WebCatalogProvider>
          <Routes>
            <Route path="/v1/work-queue" element={<WorkQueueWorkspace />} />
            <Route path="/v1/work-queue/:flowType" element={<WorkQueueWorkspace />} />
            <Route path="/v1/work-queue/:flowType/:flowId" element={<WorkQueueWorkspace />} />
          </Routes>
          <LocationProbe />
        </WebCatalogProvider>
      </MemoryRouter>
    </PreferencesProvider>,
  );
}

function call(id: string, toolName: string, args: string, status: string) {
  return { tool_call_id: id, tool_name: toolName, arguments: args, status };
}

function threeSessions(): Record<string, Session> {
  const late = approval('call-a', 'Close ticket 77', soon(40));
  const early = approval('call-b', 'Refund order 5521', soon(10));
  return {
    'ses-late': { flowType: 'SupportAgent', interrupts: [late], calls: [call('call-a', 'publish_note', late.arguments, 'awaiting_approval')] },
    'ses-soon': { flowType: 'SupportAgent', interrupts: [early], calls: [call('call-b', 'publish_note', early.arguments, 'awaiting_approval')] },
    'ses-question': {
      flowType: 'FinanceAgent',
      interrupts: [{
        interrupt_id: 'call-q', kind: 'question', tool_call_id: 'call-q', tool_name: 'ask_user', arguments: '{}',
        created_at: soon(-180), deadline: null, question: 'Which account should I use?', choices: ['checking', 'savings'], allows_free_text: true,
      }],
      calls: [call('call-q', 'ask_user', '{}', 'awaiting_answer')],
    },
  };
}

/** The session's state after an answer committed, whoever sent it. */
function answer(session: Session) {
  session.interrupts = [];
  session.calls = session.calls.map((entry) => ({ ...entry, status: 'approved' }));
}

const ok = (output: unknown) => new Response(JSON.stringify({ invoked: true, output }), { status: 200 });
const failure = (grpcCode: number) => new Response(JSON.stringify({ error: 'resolve_interrupt failed', grpcCode }), { status: 502 });

afterEach(() => {
  cleanup();
  revisionSuffixes = {};
  failingListReads = 0;
  heldDefinitionReads = new Map();
  clearFlowTypeDefinitionCache();
  // Working as is remembered in localStorage; each test starts at Anyone.
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe('Work Queue agent mode', () => {
  it('searches again with every agent Flow type when only one gets a new definition revision', async () => {
    const { searchedRevisions } = stubServer(threeSessions(), () => ok(true));
    renderInbox();
    await waitFor(() => expect(searchedRevisions).toEqual(['r-FinanceAgent,r-SupportAgent']));
    revisionSuffixes = { SupportAgent: '-2' };
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(searchedRevisions).toHaveLength(2));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(searchedRevisions).toEqual(['r-FinanceAgent,r-SupportAgent', 'r-FinanceAgent,r-SupportAgent-2']);
  });

  it('keeps the page and a typed answer while another agent Flow type reloads, and searches once it is in place', async () => {
    const { searchedRevisions } = stubServer(threeSessions(), () => ok(true));
    renderInbox('/v1/work-queue/FinanceAgent/ses-question?view=agents');
    await waitFor(() => expect(searchedRevisions).toEqual(['r-FinanceAgent,r-SupportAgent']));
    const card = await screen.findByTestId('question-call-q');
    fireEvent.change(within(card).getByLabelText(SESSION_COPY.answerLabel), { target: { value: 'Use the savings account' } });

    let releaseSupportAgent = () => {};
    heldDefinitionReads.set('SupportAgent', new Promise((resolve) => { releaseSupportAgent = resolve; }));
    revisionSuffixes = { SupportAgent: '-2' };
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('flowType=SupportAgent')
      && String(input).includes('revision=s-SupportAgent-2'))).toBe(true));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(screen.queryByText('Loading Dex Web…')).toBeNull();
    const heldCard = screen.getByTestId('question-call-q');
    expect((within(heldCard).getByLabelText(SESSION_COPY.answerLabel) as HTMLTextAreaElement).value).toBe('Use the savings account');
    expect(searchedRevisions).toHaveLength(1);

    await act(async () => { releaseSupportAgent(); });
    await waitFor(() => expect(searchedRevisions).toEqual([
      'r-FinanceAgent,r-SupportAgent', 'r-FinanceAgent,r-SupportAgent-2',
    ]));
    const settledCard = screen.getByTestId('question-call-q');
    expect((within(settledCard).getByLabelText(SESSION_COPY.answerLabel) as HTMLTextAreaElement).value).toBe('Use the savings account');
  });

  it('keeps a typed answer through FLOW_DEFINITION_CHANGED while its own Flow type reloads, then sends it again', async () => {
    const sessions = threeSessions();
    const { actions, actionRevisions, searchedRevisions } = stubServer(sessions, () => {
      answer(sessions['ses-question']);
      return ok(true);
    });
    renderInbox('/v1/work-queue/FinanceAgent/ses-question?view=agents');
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'finance.operate' } });
    const card = await screen.findByTestId('question-call-q');
    const typed = 'Use the savings account';
    fireEvent.change(within(card).getByLabelText(SESSION_COPY.answerLabel), { target: { value: typed } });

    let releaseFinanceAgent = () => {};
    heldDefinitionReads.set('FinanceAgent', new Promise((resolve) => { releaseFinanceAgent = resolve; }));
    revisionSuffixes = { FinanceAgent: '-2' };
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).includes('flowType=FinanceAgent')
      && String(input).includes('revision=s-FinanceAgent-2'))).toBe(true));

    // The card still shows the older schema, so the answer names its revision and Dex Server runs nothing.
    fireEvent.click(within(card).getByRole('button', { name: SESSION_COPY.answer }));
    const reconfirmOperationNotice = /confirm the operation again/;
    expect(await within(card).findByText(reconfirmOperationNotice)).toBeTruthy();
    expect(actionRevisions).toEqual(['r-FinanceAgent']);
    expect(actions).toEqual([]);
    expect((within(card).getByLabelText(SESSION_COPY.answerLabel) as HTMLTextAreaElement).value).toBe(typed);

    await act(async () => { releaseFinanceAgent(); });
    // The inbox searches again once the newer schema is in place.
    await waitFor(() => expect(searchedRevisions[searchedRevisions.length - 1]).toBe('r-FinanceAgent-2,r-SupportAgent'));
    const reloadedCard = screen.getByTestId('question-call-q');
    expect(within(reloadedCard).getByText(reconfirmOperationNotice)).toBeTruthy();
    expect((within(reloadedCard).getByLabelText(SESSION_COPY.answerLabel) as HTMLTextAreaElement).value).toBe(typed);
    fireEvent.click(within(reloadedCard).getByRole('button', { name: SESSION_COPY.answer }));
    await waitFor(() => expect(actions).toHaveLength(1));
    expect(actionRevisions).toEqual(['r-FinanceAgent', 'r-FinanceAgent-2']);
    expect(actions[0]).toMatchObject({ rpcName: 'answer_question', input: { interrupt_id: 'call-q', answer: typed } });
    expect(screen.queryByText(reconfirmOperationNotice)).toBeNull();
  });

  it('stays on agent mode and offers a retry when the first list read fails', async () => {
    failingListReads = 1;
    stubServer(threeSessions(), () => ok(true));
    renderInbox();
    expect((await screen.findByRole('alert')).textContent).toContain('catalog unavailable');
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue?view=agents');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('SupportAgent', { selector: '.ai-grouphead span' })).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue?view=agents');
  });

  it('searches every agent Flow type at its waiting Steps and groups the sessions by agent', async () => {
    const { searches } = stubServer(threeSessions(), () => ok(true));
    renderInbox();

    const support = await screen.findByText('SupportAgent', { selector: '.ai-grouphead span' });
    const supportGroup = support.closest('section') as HTMLElement;
    await waitFor(() => expect(within(supportGroup).getAllByRole('button').map((button) => button.textContent)).toEqual([
      expect.stringContaining('Refund order 5521'),
      expect.stringContaining('Close ticket 77'),
    ]));
    expect(within(supportGroup).getByLabelText(AGENT_INBOX_COPY.waiting(2))).toBeTruthy();
    const financeGroup = screen.getByText('FinanceAgent', { selector: '.ai-grouphead span' }).closest('section') as HTMLElement;
    expect(within(financeGroup).getByRole('button').textContent).toContain('Which account should I use?');
    expect(within(financeGroup).getByRole('button').textContent).toContain('waiting 3 h');
    expect(screen.getByText(AGENT_INBOX_COPY.waiting(3))).toBeTruthy();

    expect(searches[0]).toMatchObject({
      flowTypes: ['FinanceAgent', 'SupportAgent'],
      workQueuePermissions: [],
      filters: [
        { field: 'activeStepTypes', operator: 'in', values: ['AwaitToolApproval', 'AwaitQuestionAnswer'] },
        { field: 'executionStatus', operator: 'eq', values: ['Running'] },
      ],
    });
    const paths = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input), 'http://dex.test').pathname);
    expect(paths.filter((path) => path === '/api/v2/catalog' || path === '/api/flow-definitions')).toEqual([]);
  });

  it('asks for Working as before it offers an answer', async () => {
    stubServer(threeSessions(), () => ok(true));
    renderInbox('/v1/work-queue/SupportAgent/ses-soon?view=agents');

    const card = await screen.findByTestId('approval-call-b');
    expect(within(card).getByText(SESSION_COPY.chooseWorkingAs('support.operate'))).toBeTruthy();
    expect((within(card).getByRole('button', { name: SESSION_COPY.approve }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: AGENT_INBOX_COPY.openSession }).getAttribute('href'))
      .toBe('/v1/flows/ses-soon?view=session');
  });

  it('approves from the side panel, and the row leaves the list', async () => {
    const sessions = threeSessions();
    const { actions, searches } = stubServer(sessions, () => {
      answer(sessions['ses-soon']);
      return ok(true);
    });
    renderInbox();
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'support.operate' } });
    await waitFor(() => expect(searches[searches.length - 1].workQueuePermissions).toEqual(['support.operate']));
    fireEvent.click(await screen.findByRole('button', { name: /Refund order 5521/ }));

    const card = await screen.findByTestId('approval-call-b');
    expect(screen.getByText('Please help with ses-soon')).toBeTruthy();
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/SupportAgent/ses-soon?view=agents');
    fireEvent.click(within(card).getByRole('button', { name: SESSION_COPY.approve }));

    await waitFor(() => expect(screen.queryByRole('button', { name: /Refund order 5521/ })).toBeNull());
    expect(actions).toEqual([expect.objectContaining({
      flowType: 'SupportAgent', flowId: 'ses-soon', rpcName: 'resolve_interrupt', workQueuePermissions: ['support.operate'],
      input: { interrupt_id: 'call-b', approved: true },
    })]);
    expect(await screen.findByText(AGENT_INBOX_COPY.nothingPending)).toBeTruthy();
  });

  it('says already handled when another operator answered first', async () => {
    const sessions = threeSessions();
    stubServer(sessions, () => {
      // Another operator's answer committed just before this one.
      answer(sessions['ses-late']);
      return ok(false);
    });
    renderInbox('/v1/work-queue/SupportAgent/ses-late?view=agents');
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'support.operate' } });
    const card = await screen.findByTestId('approval-call-a');
    fireEvent.click(within(card).getByRole('button', { name: SESSION_COPY.reject }));
    fireEvent.change(within(card).getByLabelText(SESSION_COPY.rejectReasonLabel), { target: { value: 'Not this one' } });
    fireEvent.click(within(card).getByRole('button', { name: SESSION_COPY.confirmReject }));

    expect(await screen.findByText(SESSION_COPY.alreadyHandled)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('button', { name: /Close ticket 77/ })).toBeNull());
  });

  it('retries a lock conflict, then says the session is busy and keeps the call answerable', async () => {
    const sessions = threeSessions();
    const { actions } = stubServer(sessions, () => failure(10));
    renderInbox('/v1/work-queue/SupportAgent/ses-late?view=agents');
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'support.operate' } });
    fireEvent.click(within(await screen.findByTestId('approval-call-a')).getByRole('button', { name: SESSION_COPY.approve }));

    expect(await screen.findByText(SESSION_COPY.busy, undefined, { timeout: 4000 })).toBeTruthy();
    expect(actions).toHaveLength(4);
    expect(screen.queryByText(SESSION_COPY.alreadyHandled)).toBeNull();
    const approve = within(screen.getByTestId('approval-call-a')).getByRole('button', { name: SESSION_COPY.approve }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    expect(screen.getByRole('button', { name: /Close ticket 77/ })).toBeTruthy();
  });

  it('says no Worker is connected when the RPC finds none', async () => {
    stubServer(threeSessions(), () => failure(14));
    renderInbox('/v1/work-queue/SupportAgent/ses-late?view=agents');
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'support.operate' } });
    fireEvent.click(within(await screen.findByTestId('approval-call-a')).getByRole('button', { name: SESSION_COPY.approve }));
    expect(await screen.findByText(SESSION_COPY.noWorker)).toBeTruthy();
  });

  it('answers a question with one of its choices', async () => {
    const sessions = threeSessions();
    const { actions } = stubServer(sessions, () => {
      answer(sessions['ses-question']);
      return ok(true);
    });
    renderInbox('/v1/work-queue/FinanceAgent/ses-question?view=agents');
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'finance.operate' } });
    const card = await screen.findByTestId('question-call-q');
    await waitFor(() => expect((within(card).getByRole('button', { name: 'savings' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(card).getByRole('button', { name: 'savings' }));

    await waitFor(() => expect(actions[0]).toMatchObject({
      rpcName: 'answer_question', input: { interrupt_id: 'call-q', answer: 'savings' },
    }));
  });

  it('offers the mode switch only when a Flow type is an agent session', async () => {
    stubServer(threeSessions(), () => ok(true));
    renderInbox('/v1/work-queue/OrderFlow');

    const modes = await screen.findByRole('navigation', { name: AGENT_INBOX_COPY.modeLabel });
    fireEvent.click(within(modes).getByRole('link', { name: AGENT_INBOX_COPY.agentsMode }));
    await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue?view=agents'));
  });
});
