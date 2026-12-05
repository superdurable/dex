// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreferencesProvider } from '../providers';
import { useWebCatalog, WebCatalogProvider } from '../catalog/WebCatalogProvider';
import { clearFlowTypeDefinitionCache } from '../catalog/flowTypeDefinitionCache';
import { useAppSections } from '../components/frame/appSections';
import { RUN_COPY } from '../workspace/runCopy';
import { SEARCH_COPY } from '../workspace/searchCopy';
import { AGENT_INBOX_COPY } from './agentCopy';
import { WORK_QUEUE_COPY } from './copy';
import { WorkQueueWorkspace } from './WorkQueueWorkspace';

const view = (rpcName: string) => ({ rpcName, fields: [] });

function contract(uiSlotAttribute: string, requiredPermission: string) {
  return {
    indexedAttributes: [{
      attributeKey: uiSlotAttribute,
      indexKey: 'keyword1',
      indexType: 'keyword',
      valueType: 'string',
      description: uiSlotAttribute,
    }],
    summary: view('GetDexSummary'),
    display: {
      rpcName: 'GetDexDisplay',
      fields: [{ attributeKey: uiSlotAttribute, valueType: 'string', description: uiSlotAttribute, uiSlot: 'title' }],
    },
    actions: [{ rpcName: 'Approve', label: 'Approve', requiredPermission, input: { fields: [] } }],
  };
}

function graphEntry(flowName: string, steps: string[]) {
  return {
    id: flowName,
    file: `${flowName}.json`,
    schemaVersion: '2.0',
    flowName,
    sourceLanguage: 'go',
    sourcePath: `${flowName}.go`,
    valid: true,
    source: 'directory',
    graph: { nodes: steps.map((name) => ({ id: `step:${name}`, kind: 'step', name })), edges: [], diagnostics: [] },
  };
}

const run = (flowId: string, flowType: string, indexedAttributes: Record<string, unknown>) => ({
  flowId,
  flowType,
  flowStatus: 'Running',
  flowStatusCode: 1,
  startTime: '2026-11-06T10:00:00Z',
  closeTime: null,
  indexedAttributes,
});

interface SearchBody {
  flowTypes: string[];
  workQueuePermissions: string[];
  filters: { field: string; operator: string; values: unknown[] }[];
}

const graphs: Record<string, ReturnType<typeof graphEntry>> = {
  OrderFlow: graphEntry('OrderFlow', ['AwaitPacking']),
  PayFlow: graphEntry('PayFlow', ['AwaitPayment']),
  RefundFlow: graphEntry('RefundFlow', ['AwaitApproval']),
};

const contracts: Record<string, ReturnType<typeof contract>> = {
  OrderFlow: contract('warehouse', 'order.manage'),
  PayFlow: contract('payment', 'pay.manage'),
  RefundFlow: contract('case-title', 'refund.manage'),
};

/** The Flow types whose graphs the page read, one entry per read. */
let definitionReads: string[] = [];
let actionPosts: Record<string, unknown>[] = [];
/** The Flow types whose definitions fail to load; a test changes it between list reads. */
let failingFlowTypes = new Set<string>();
/** What the next list reads answer; a test changes it between list reads. */
let listAnswer: { flowTypes: string[]; sourceErrors: string[] } = { flowTypes: [], sourceErrors: [] };
/** How many of the next list reads answer HTTP 503. */
let failingListReads = 0;
/** Flow types the list names with a storage revision, mapped to the suffix of their current one. */
let revisionSuffixes: Record<string, string> = {};
/** While set, definition reads of these Flow types wait for their promise. */
let heldDefinitionReads = new Map<string, Promise<void>>();
/** The definition revision header of each search, in order. */
let searchedRevisions: string[] = [];
/** While set, list reads wait for it, as a list read over a slow store does. */
let heldListReads: Promise<void> | null = null;
/** Contracts that replace contracts[flowType] at a revision suffix, such as RefundFlow at '-2'. */
let contractsAtRevision: Record<string, ReturnType<typeof contract>> = {};
/** The definition revision header of each Action or Start request, with whether Dex Server ran it. */
let writes: { path: string; revision: string; ran: boolean; body: Record<string, unknown> }[] = [];
/** False makes Start run when its revision is current; true answers FLOW_DEFINITION_CHANGED always. */
let isStartAlwaysChanged = true;

const currentDefinitionRevision = (flowType: string) => `r-${flowType}${revisionSuffixes[flowType] ?? ''}`;
const contractOf = (flowType: string) => contractsAtRevision[`${flowType}${revisionSuffixes[flowType] ?? ''}`]
  ?? contracts[flowType];

/** Answers as Dex Server does: a write that names an out-of-date definition revision runs nothing. */
function writeAnswer(path: string, init: RequestInit | undefined, isChanged: boolean, ranAnswer: unknown) {
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  const revision = new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '';
  const ran = !isChanged && revision === currentDefinitionRevision(String(body.flowType));
  writes.push({ path, revision, ran, body });
  return ran
    ? new Response(JSON.stringify(ranAnswer), { status: 200 })
    : new Response(JSON.stringify({ error: 'changed', code: 'FLOW_DEFINITION_CHANGED' }), { status: 409 });
}

function stubServer(flowsFor: (body: SearchBody) => unknown[], nextPageToken = '') {
  const searches: SearchBody[] = [];
  definitionReads = [];
  actionPosts = [];
  writes = [];
  searchedRevisions = [];
  failingFlowTypes = new Set();
  listAnswer = { flowTypes: Object.keys(graphs), sourceErrors: [] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (url === '/api/flow-definition-types') {
      await heldListReads;
      if (failingListReads > 0) {
        failingListReads -= 1;
        return new Response(JSON.stringify({ error: 'catalog unavailable' }), { status: 503 });
      }
      return json({
        configured: true,
        operatorAPI: true,
        flowTypes: listAnswer.flowTypes.map((flowType) => (flowType in revisionSuffixes
          ? { flowType, source: 'uploaded', revision: `s-${flowType}${revisionSuffixes[flowType]}` }
          : { flowType, source: 'directory' })),
        sourceErrors: listAnswer.sourceErrors,
      });
    }
    if (url.startsWith('/api/flow-definitions/by-type?')) {
      const flowType = new URL(url, 'http://dex.test').searchParams.get('flowType') ?? '';
      definitionReads.push(flowType);
      await heldDefinitionReads.get(flowType);
      if (failingFlowTypes.has(flowType)) {
        return new Response(JSON.stringify({ error: 'storage unavailable' }), { status: 503 });
      }
      const suffix = revisionSuffixes[flowType];
      const definitionRevision = currentDefinitionRevision(flowType);
      return json({
        flowType,
        definitionRevision,
        ...(suffix === undefined ? {} : { revision: `s-${flowType}${suffix}` }),
        definitions: [graphs[flowType]],
        v2: { flowType, definition: contractOf(flowType), definitionRevision },
      });
    }
    if (url.startsWith('/api/v2/display?')) {
      const params = new URL(url, 'http://dex.test').searchParams;
      return json({
        flowId: params.get('flowId'),
        flowType: params.get('flowType'),
        flowStatus: 'Running',
        flowStatusCode: 1,
        isActive: true,
        display: {},
        attributeSnapshot: {},
        eligibleActions: ['Approve'],
      });
    }
    if (url === '/api/v2/start') return writeAnswer(url, init, isStartAlwaysChanged, { flowId: 'refund-new' });
    if (url === '/api/v2/actions') {
      const answer = writeAnswer(url, init, false, {});
      if (answer.ok) actionPosts.push(writes[writes.length - 1].body);
      return answer;
    }
    if (url === '/api/v2/search') {
      const body = JSON.parse(String(init?.body)) as SearchBody;
      searches.push(body);
      searchedRevisions.push(new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '');
      return json({ flows: flowsFor(body), nextPageToken });
    }
    return new Response('{}', { status: 404 });
  }));
  return searches;
}

function LocationProbe() {
  const navigate = useNavigate();
  const { refreshFlowTypes } = useWebCatalog();
  return (
    <>
      <output aria-label="location">{useLocation().pathname}</output>
      <button onClick={() => navigate(-1)} type="button">Back</button>
      <button onClick={() => void refreshFlowTypes(true)} type="button">Reread the list</button>
    </>
  );
}

function renderQueue() {
  render(
    <PreferencesProvider>
      <MemoryRouter initialEntries={['/v1/work-queue/RefundFlow']}>
        <WebCatalogProvider>
          <Routes>
            <Route path="/v1/work-queue/:flowType" element={<WorkQueueWorkspace />} />
            <Route path="/v1/work-queue/:flowType/:flowId" element={<WorkQueueWorkspace />} />
          </Routes>
          <LocationProbe />
        </WebCatalogProvider>
      </MemoryRouter>
    </PreferencesProvider>,
  );
}

/** The app frame in small: the rail rereads the list on each navigation, as the real one does. */
function Rail() {
  const { pathname, search } = useLocation();
  useAppSections(pathname, search);
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="location">{pathname}</output>
      <button onClick={() => navigate('/v1/flows')} type="button">Go to Flows</button>
      <button onClick={() => navigate('/v1/work-queue?view=agents')} type="button">Go to Agent Inbox</button>
      <button onClick={() => navigate('/v1/work-queue/RefundFlow')} type="button">Go to Work Queue</button>
      <button onClick={() => navigate('/v1/work-queue')} type="button">Go to the Work Queue section</button>
      <button onClick={() => navigate('/v1/flows', { replace: true })} type="button">Redirect to Flows</button>
    </>
  );
}

function renderQueueWithRail() {
  render(
    <PreferencesProvider>
      <MemoryRouter initialEntries={['/v1/work-queue/RefundFlow']}>
        <WebCatalogProvider>
          <Routes>
            <Route path="/v1/flows" element={<p>Flows page</p>} />
            <Route path="/v1/work-queue" element={<WorkQueueWorkspace />} />
            <Route path="/v1/work-queue/:flowType" element={<WorkQueueWorkspace />} />
            <Route path="/v1/work-queue/:flowType/:flowId" element={<WorkQueueWorkspace />} />
          </Routes>
          <Rail />
        </WebCatalogProvider>
      </MemoryRouter>
    </PreferencesProvider>,
  );
}

async function openAdvanced() {
  const heading = await screen.findByText(SEARCH_COPY.advanced);
  const details = heading.closest('details');
  if (details === null) throw new Error('Advanced search has no disclosure');
  details.open = true;
  return details;
}

const submit = async () => fireEvent.click(await screen.findByRole('button', { name: SEARCH_COPY.search }));
const lastSearch = (searches: SearchBody[]) => searches[searches.length - 1];

afterEach(() => {
  cleanup();
  failingListReads = 0;
  revisionSuffixes = {};
  heldDefinitionReads = new Map();
  heldListReads = null;
  contractsAtRevision = {};
  isStartAlwaysChanged = true;
  clearFlowTypeDefinitionCache();
  // Working as is remembered in localStorage; each test starts at Anyone.
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe('Work Queue search', () => {
  it('filters by a Step type and says why the list can be empty', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();

    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'AwaitApproval' }));
    await submit();

    await waitFor(() => expect(lastSearch(searches).filters).toContainEqual({
      field: 'activeStepTypes', operator: 'in', values: ['AwaitApproval'],
    }));
    expect(lastSearch(searches).flowTypes).toEqual(['RefundFlow']);
    expect(await screen.findByText(SEARCH_COPY.noActiveStepMatch)).toBeTruthy();
    expect(screen.queryByText('Nothing open on this page.')).toBeNull();
  });

  it('keeps its own empty text when no Step filter ran', async () => {
    stubServer(() => []);
    renderQueue();

    expect(await screen.findByText('Nothing open on this page.')).toBeTruthy();
    expect(screen.queryByText(SEARCH_COPY.noActiveStepMatch)).toBeNull();
    const paths = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input), 'http://dex.test').pathname);
    expect(paths.filter((path) => path === '/api/v2/catalog' || path === '/api/flow-definitions')).toEqual([]);
  });

  it('searches several Flow types in one request and offers all their Steps', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();
    expect(within(advanced).queryByRole('checkbox', { name: 'AwaitPacking' })).toBeNull();
    const pageFlowType = within(advanced).getByRole('checkbox', { name: 'RefundFlow' }) as HTMLInputElement;
    expect(pageFlowType.checked).toBe(true);
    expect(pageFlowType.disabled).toBe(true);
    // The page-load search runs in an effect that can land after the panel renders.
    await waitFor(() => expect(searches).toHaveLength(1));
    // Work Queue reads each Flow type once, and the Step filter reuses those graphs.
    expect([...definitionReads].sort()).toEqual(['OrderFlow', 'PayFlow', 'RefundFlow']);

    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'OrderFlow' }));
    fireEvent.click(await within(advanced).findByRole('checkbox', { name: 'AwaitPacking' }));
    expect(definitionReads).toHaveLength(3);
    expect(searches).toHaveLength(1);
    await submit();

    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow', 'RefundFlow']));
    expect(searches).toHaveLength(2);
  });

  it('labels rows with their own Flow, and opens a row under its own Flow type', async () => {
    stubServer((body) => body.flowTypes.length > 1 ? [
      run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' }),
      run('order-1', 'OrderFlow', { warehouse: 'West' }),
    ] : []);
    renderQueue();
    const advanced = await openAdvanced();

    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'OrderFlow' }));
    await submit();

    const orderRow = (await screen.findByText('West')).closest('button');
    expect(screen.getByText('Damaged item')).toBeTruthy();
    expect(orderRow?.textContent).toContain('OrderFlow');
    fireEvent.click(orderRow as HTMLElement);

    await waitFor(() => expect(screen.getByLabelText('location').textContent)
      .toBe('/v1/work-queue/OrderFlow/order-1'));
    // Opening a run does not narrow the list it came from.
    expect(screen.getByText('Damaged item')).toBeTruthy();
  });

  it('replaces the Attribute filter and keeps Working as while several Flow types are searched', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();
    const permissionControl = await screen.findByLabelText('Working as');
    fireEvent.change(permissionControl, { target: { value: 'refund.manage' } });
    expect(within(advanced).getByLabelText(SEARCH_COPY.attributeLabel)).toBeTruthy();

    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'OrderFlow' }));
    expect(within(advanced).queryByLabelText(SEARCH_COPY.attributeLabel)).toBeNull();
    expect(within(advanced).getByText(SEARCH_COPY.attributeNeedsOneFlowType)).toBeTruthy();
    await submit();

    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow', 'RefundFlow']));
    expect(lastSearch(searches).workQueuePermissions).toEqual(['refund.manage']);
    const options = within(screen.getByLabelText('Working as')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual(['Anyone', 'order.manage', 'refund.manage']);
  });

  it('drops a widening that Back leaves behind', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    await screen.findByText(SEARCH_COPY.advanced);
    fireEvent.change(screen.getByLabelText(SEARCH_COPY.flowTypeLabel), { target: { value: 'OrderFlow' } });
    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow']));
    const advanced = await openAdvanced();
    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'PayFlow' }));
    await submit();
    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow', 'PayFlow']));

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow'));
    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['RefundFlow']));
    const refund = within(advanced).getByRole('checkbox', { name: 'RefundFlow' }) as HTMLInputElement;
    const pay = within(advanced).getByRole('checkbox', { name: 'PayFlow' }) as HTMLInputElement;
    expect([refund.checked, pay.checked]).toEqual([true, false]);
    expect(within(advanced).getByLabelText(SEARCH_COPY.attributeLabel)).toBeTruthy();
  });

  it('leaves a chosen Flow type whose definitions stopped loading out of the search, and says so', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();
    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'OrderFlow' }));
    await submit();
    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow', 'RefundFlow']));

    failingFlowTypes.add('OrderFlow');
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));

    expect((await screen.findByText(/Left out of this search/)).textContent).toContain('OrderFlow');
    expect(screen.getByText(/OrderFlow definitions did not load: storage unavailable/)).toBeTruthy();
    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['RefundFlow']));
    expect(within(advanced).queryByRole('checkbox', { name: 'OrderFlow' })).toBeNull();

    // The form now covers RefundFlow alone, so its Attribute filter is offered and searched.
    fireEvent.change(within(advanced).getByLabelText(SEARCH_COPY.attributeLabel), { target: { value: 'case-title' } });
    fireEvent.change(within(advanced).getByLabelText(SEARCH_COPY.attributeValueLabel), { target: { value: 'Damaged' } });
    await submit();
    await waitFor(() => expect(lastSearch(searches).filters).toContainEqual(
      expect.objectContaining({ field: 'case-title', values: ['Damaged'] }),
    ));
    expect(lastSearch(searches).flowTypes).toEqual(['RefundFlow']);
    expect(screen.getByText(/Left out of this search/).textContent).toContain('OrderFlow');
  });

  it('fails the page with a retry when the list names no Flow type because a source failed', async () => {
    const searches = stubServer(() => []);
    listAnswer = { flowTypes: [], sourceErrors: ['Dex Server: unavailable'] };
    renderQueue();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Some Flow definitions could not be listed: Dex Server: unavailable');
    expect(searches).toEqual([]);

    listAnswer = { flowTypes: Object.keys(graphs), sourceErrors: [] };
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(screen.queryByText(/could not be listed/)).toBeNull();
  });

  it('keeps the listed Flow types and says which source the list could not read', async () => {
    const searches = stubServer(() => []);
    listAnswer = { flowTypes: Object.keys(graphs), sourceErrors: ['Dex Server: unavailable'] };
    renderQueue();
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(screen.getByText('Some Flow definitions could not be listed: Dex Server: unavailable')).toBeTruthy();
  });

  it('reads no definition again across Work Queue rows, Flows, and Agent Inbox on a server without revisions', async () => {
    stubServer((body) => (body.flowTypes.includes('RefundFlow') ? [
      run('refund-1', 'RefundFlow', { 'case-title': 'First case' }),
      run('refund-2', 'RefundFlow', { 'case-title': 'Second case' }),
    ] : []));
    renderQueueWithRail();
    const requestPaths = () => vi.mocked(fetch).mock.calls.map(([input]) => String(input));
    const listReads = () => requestPaths().filter((path) => path === '/api/flow-definition-types').length;
    const byTypeReads = () => requestPaths().filter((path) => path.startsWith('/api/flow-definitions/by-type?'));
    fireEvent.click((await screen.findByText('First case')).closest('button') as HTMLElement);
    await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow/refund-1'));
    const firstLoad = byTypeReads();
    expect(firstLoad.map((path) => new URL(path, 'http://dex.test').searchParams.get('flowType')).sort())
      .toEqual(['OrderFlow', 'PayFlow', 'RefundFlow']);

    const step = async (action: () => void, expectedPath: string) => {
      const reads = listReads();
      action();
      await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe(expectedPath));
      await waitFor(() => expect(listReads()).toBeGreaterThan(reads));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    await step(() => fireEvent.click(screen.getByText('Second case').closest('button') as HTMLElement), '/v1/work-queue/RefundFlow/refund-2');
    await step(() => fireEvent.click(screen.getByText('Go to Flows')), '/v1/flows');
    await step(() => fireEvent.click(screen.getByText('Go to Agent Inbox')), '/v1/work-queue');
    expect(await screen.findByRole('complementary', { name: AGENT_INBOX_COPY.heading })).toBeTruthy();
    expect(screen.queryByText('First case')).toBeNull();
    await step(() => fireEvent.click(screen.getByText('Go to Work Queue')), '/v1/work-queue/RefundFlow');
    await screen.findByText('First case');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(byTypeReads()).toEqual(firstLoad);
  });

  it('retries a failing Flow type on each navigation without blanking the page or searching again', async () => {
    const searches = stubServer((body) => (body.flowTypes.includes('RefundFlow') ? [
      run('refund-1', 'RefundFlow', { 'case-title': 'First case' }),
      run('refund-2', 'RefundFlow', { 'case-title': 'Second case' }),
    ] : []));
    failingFlowTypes = new Set(['PayFlow']);
    renderQueueWithRail();
    await screen.findByText('First case');
    await waitFor(() => expect(searches).toHaveLength(1));
    const payReads = () => definitionReads.filter((flowType) => flowType === 'PayFlow').length;
    const listReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === '/api/flow-definition-types').length;
    for (const [row, path] of [['First case', '/v1/work-queue/RefundFlow/refund-1'], ['Second case', '/v1/work-queue/RefundFlow/refund-2']]) {
      const reads = payReads();
      const lists = listReads();
      fireEvent.click(screen.getByText(row).closest('button') as HTMLElement);
      await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe(path));
      await waitFor(() => expect(listReads()).toBeGreaterThan(lists));
      await waitFor(() => expect(payReads()).toBe(reads + 1));
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      expect(screen.queryByText('Loading Dex Web…')).toBeNull();
      expect(screen.getAllByRole('alert').some((alert) => alert.textContent?.includes('PayFlow'))).toBe(true);
    }
    expect(searches).toHaveLength(1);
  });

  it('sends the rendered revision, so an old Action never skips the confirmation a newer definition requires', async () => {
    revisionSuffixes = { OrderFlow: '', PayFlow: '', RefundFlow: '' };
    const refundContract = contracts.RefundFlow;
    contractsAtRevision = {
      'RefundFlow-2': { ...refundContract, actions: refundContract.actions.map((action) => ({ ...action, confirm: true })) },
    };
    stubServer(() => [run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' })]);
    renderQueue();
    fireEvent.click((await screen.findByText('Damaged item')).closest('button') as HTMLElement);
    await screen.findByRole('button', { name: 'Approve' });
    expect(searchedRevisions).toEqual(['r-RefundFlow']);

    // Both Flow types change; RefundFlow's newer definition asks to confirm Approve.
    const release = new Map<string, () => void>();
    for (const flowType of ['RefundFlow', 'OrderFlow']) {
      heldDefinitionReads.set(flowType, new Promise((resolve) => { release.set(flowType, resolve); }));
    }
    const reads = definitionReads.length;
    revisionSuffixes = { ...revisionSuffixes, OrderFlow: '-2', RefundFlow: '-2' };
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(definitionReads.slice(reads)).toEqual(expect.arrayContaining(['OrderFlow', 'RefundFlow'])));

    // The page still shows the older Approve, so its click names the older revision and runs nothing.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({ path: '/api/v2/actions', revision: 'r-RefundFlow', ran: false });
    expect(screen.queryByText('Loading Dex Web…')).toBeNull();

    // RefundFlow loads before OrderFlow: its Approve now asks first.
    await act(async () => { release.get('RefundFlow')?.(); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' }).getAttribute('aria-expanded')).toBe('false'));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    const confirmation = await screen.findByRole('region', { name: RUN_COPY.confirmAction('Approve') });
    expect(writes).toHaveLength(1);
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(writes).toHaveLength(2));
    expect(writes[1]).toMatchObject({ revision: 'r-RefundFlow-2', ran: true });
    await act(async () => { release.get('OrderFlow')?.(); });
  });

  it('keeps an open Start dialog and its input through FLOW_DEFINITION_CHANGED, then checks them against the new definition', async () => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true; },
    });
    revisionSuffixes = { OrderFlow: '', PayFlow: '', RefundFlow: '' };
    isStartAlwaysChanged = false;
    const refundContract = contracts.RefundFlow;
    contracts.RefundFlow = { ...refundContract, start: { stepType: 'StartFlow', input: { kind: 'null' } } } as typeof refundContract;
    try {
      const searches = stubServer(() => []);
      renderQueue();
      await waitFor(() => expect(searches).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: 'Start Flow' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('Flow ID'), { target: { value: 'refund-new' } });

      let releaseRefundFlow = () => {};
      heldDefinitionReads.set('RefundFlow', new Promise((resolve) => { releaseRefundFlow = resolve; }));
      revisionSuffixes = { ...revisionSuffixes, RefundFlow: '-2' };
      const reads = definitionReads.length;
      fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
      await waitFor(() => expect(definitionReads.slice(reads)).toContain('RefundFlow'));

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start Flow' }));
      await waitFor(() => expect(writes).toHaveLength(1));
      expect(writes[0]).toMatchObject({ path: '/api/v2/start', revision: 'r-RefundFlow', ran: false });
      expect(await within(dialog).findByText(/nothing started/)).toBeTruthy();
      expect((within(dialog).getByLabelText('Flow ID') as HTMLInputElement).value).toBe('refund-new');

      await act(async () => { releaseRefundFlow(); });
      expect(await within(dialog).findByText(/Check your input/)).toBeTruthy();
      expect(screen.getByRole('dialog')).toBe(dialog);
      expect((within(dialog).getByLabelText('Flow ID') as HTMLInputElement).value).toBe('refund-new');

      fireEvent.click(within(dialog).getByRole('button', { name: 'Start Flow' }));
      await waitFor(() => expect(writes).toHaveLength(2));
      expect(writes[1]).toMatchObject({ revision: 'r-RefundFlow-2', ran: true });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      contracts.RefundFlow = refundContract;
    }
  });

  it('reads the list once when the Work Queue section redirects to a Flow type', async () => {
    stubServer(() => []);
    renderQueueWithRail();
    const listReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === '/api/flow-definition-types').length;
    fireEvent.click(await screen.findByText('Go to Flows'));
    await screen.findByText('Flows page');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const reads = listReads();

    // Before or after the navigation's list read answers, the redirect reads nothing more.
    fireEvent.click(screen.getByText('Go to the Work Queue section'));
    await waitFor(() => expect(screen.getByLabelText('location').textContent).toMatch(/^\/v1\/work-queue\/\w+$/));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(listReads()).toBe(reads + 1);
  });

  it('reads no list for a redirect after the list read answered', async () => {
    stubServer(() => []);
    renderQueueWithRail();
    await screen.findByRole('complementary', { name: WORK_QUEUE_COPY.appName });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const listReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === '/api/flow-definition-types').length;
    const reads = listReads();
    fireEvent.click(screen.getByText('Redirect to Flows'));
    await screen.findByText('Flows page');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(listReads()).toBe(reads);
  });

  it('shares one list read between navigations while it runs', async () => {
    stubServer(() => []);
    renderQueueWithRail();
    await screen.findByRole('complementary', { name: WORK_QUEUE_COPY.appName });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const listReads = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === '/api/flow-definition-types').length;
    const reads = listReads();

    let releaseListReads = () => {};
    heldListReads = new Promise((resolve) => { releaseListReads = resolve; });
    fireEvent.click(screen.getByText('Go to Flows'));
    await screen.findByText('Flows page');
    fireEvent.click(screen.getByText('Go to Work Queue'));
    await waitFor(() => expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow'));
    await act(async () => { releaseListReads(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(listReads()).toBe(reads + 1);
  });

  it('reads again only the started Flow type when Start answers that its definition changed', async () => {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true; },
    });
    const refundContract = contracts.RefundFlow;
    contracts.RefundFlow = { ...refundContract, start: { stepType: 'StartFlow', input: { kind: 'null' } } } as typeof refundContract;
    try {
      const searches = stubServer(() => []);
      renderQueue();
      await waitFor(() => expect(searches).toHaveLength(1));
      expect([...definitionReads].sort()).toEqual(['OrderFlow', 'PayFlow', 'RefundFlow']);
      fireEvent.click(screen.getByRole('button', { name: 'Start Flow' }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText('Flow ID'), { target: { value: 'refund-new' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Start Flow' }));
      await waitFor(() => expect(searches).toHaveLength(2));
      expect(definitionReads.slice(3)).toEqual(['RefundFlow']);
    } finally {
      contracts.RefundFlow = refundContract;
    }
  });

  it('stays on the Flow type and offers a retry when the first list read fails', async () => {
    const searches = stubServer(() => []);
    failingListReads = 1;
    renderQueue();
    expect((await screen.findByRole('alert')).textContent).toContain('catalog unavailable');
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(lastSearch(searches).flowTypes).toEqual(['RefundFlow']);
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow');
  });

  it('stays on the chosen Flow type when a partial list leaves it out', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    await waitFor(() => expect(searches).toHaveLength(1));
    listAnswer = { flowTypes: ['OrderFlow', 'PayFlow'], sourceErrors: ['Dex Server: page 2 unavailable'] };
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    expect((await screen.findByText(/could not be confirmed/)).textContent).toContain('RefundFlow');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/RefundFlow');
  });

  it('resets Working as when the search no longer offers that permission', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    fireEvent.change(await screen.findByLabelText('Working as'), { target: { value: 'refund.manage' } });

    fireEvent.change(screen.getByLabelText(SEARCH_COPY.flowTypeLabel), { target: { value: 'OrderFlow' } });

    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow']));
    expect(lastSearch(searches).workQueuePermissions).toEqual([]);
    expect((screen.getByLabelText('Working as') as HTMLSelectElement).value).toBe('');
  });

  it('says when more runs match than the list shows', async () => {
    stubServer(() => [run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' })], 'next-page');
    renderQueue();

    expect(await screen.findByText(SEARCH_COPY.moreRuns(1))).toBeTruthy();
  });

  it('says nothing about more runs on the last page', async () => {
    stubServer(() => [run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' })]);
    renderQueue();

    await screen.findByText('Damaged item');
    expect(screen.queryByText(SEARCH_COPY.moreRuns(1))).toBeNull();
  });

  it('goes back to one Flow type when the reader picks one', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();
    fireEvent.click(within(advanced).getByRole('checkbox', { name: 'OrderFlow' }));
    await submit();
    await waitFor(() => expect(lastSearch(searches).flowTypes).toHaveLength(2));

    fireEvent.change(screen.getByLabelText(SEARCH_COPY.flowTypeLabel), { target: { value: 'OrderFlow' } });

    await waitFor(() => expect(lastSearch(searches).flowTypes).toEqual(['OrderFlow']));
    expect(screen.getByLabelText('location').textContent).toBe('/v1/work-queue/OrderFlow');
  });

  it('searches as soon as a status or time chip is chosen', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const statuses = await screen.findByRole('radiogroup', { name: SEARCH_COPY.statusLabel });
    await waitFor(() => expect(searches).toHaveLength(1));
    expect(lastSearch(searches).filters).toContainEqual({ field: 'executionStatus', operator: 'eq', values: ['Running'] });
    expect(within(statuses).getByRole('radio', { name: 'Running' }).getAttribute('aria-checked')).toBe('true');

    fireEvent.click(within(statuses).getByRole('radio', { name: 'Failed' }));
    await waitFor(() => expect(lastSearch(searches).filters)
      .toContainEqual({ field: 'executionStatus', operator: 'eq', values: ['Failed'] }));
    expect(within(statuses).getByRole('radio', { name: 'Failed' }).getAttribute('aria-checked')).toBe('true');

    fireEvent.change(screen.getByLabelText(`${SEARCH_COPY.statusLabel}: ${WORK_QUEUE_COPY.moreStatuses}`), {
      target: { value: 'TimedOut' },
    });
    await waitFor(() => expect(lastSearch(searches).filters)
      .toContainEqual({ field: 'executionStatus', operator: 'eq', values: ['TimedOut'] }));
    expect(within(statuses).getByTitle(WORK_QUEUE_COPY.moreStatuses).getAttribute('data-checked')).toBe('true');

    fireEvent.click(within(statuses).getByRole('radio', { name: 'All' }));
    await waitFor(() => expect(lastSearch(searches).filters.map((filter) => filter.field)).not.toContain('executionStatus'));

    fireEvent.change(screen.getByLabelText(SEARCH_COPY.sinceLabel), { target: { value: '24h' } });
    await waitFor(() => expect(lastSearch(searches).filters.map((filter) => filter.field)).toContain('startTime'));
    expect(searches).toHaveLength(5);

    fireEvent.change(screen.getByLabelText('Working as'), { target: { value: 'refund.manage' } });
    await waitFor(() => expect(lastSearch(searches).workQueuePermissions).toEqual(['refund.manage']));
    expect(searches).toHaveLength(6);
  });

  it('searches a chip with the applied query and leaves a half-typed Advanced field out', async () => {
    const searches = stubServer(() => []);
    renderQueue();
    const advanced = await openAdvanced();
    await waitFor(() => expect(searches).toHaveLength(1));

    const flowIdInput = within(advanced).getByLabelText(SEARCH_COPY.flowIdLabel) as HTMLInputElement;
    fireEvent.change(flowIdInput, { target: { value: 'refund-' } });
    const statuses = screen.getByRole('radiogroup', { name: SEARCH_COPY.statusLabel });
    fireEvent.click(within(statuses).getByRole('radio', { name: 'Failed' }));
    await waitFor(() => expect(lastSearch(searches).filters)
      .toContainEqual({ field: 'executionStatus', operator: 'eq', values: ['Failed'] }));
    fireEvent.change(screen.getByLabelText(SEARCH_COPY.sinceLabel), { target: { value: '24h' } });
    await waitFor(() => expect(searches).toHaveLength(3));
    expect(lastSearch(searches).filters.map((filter) => filter.field)).toEqual(['executionStatus', 'startTime']);
    expect(flowIdInput.value).toBe('refund-');

    // Search then applies the draft together with the chips.
    await submit();
    await waitFor(() => expect(lastSearch(searches).filters)
      .toContainEqual({ field: 'flowId', operator: 'eq', values: ['refund-'] }));
    expect(lastSearch(searches).filters).toContainEqual({ field: 'executionStatus', operator: 'eq', values: ['Failed'] });
  });

  it('names the Flow type instead of repeating the page title, and guides the empty panel', async () => {
    stubServer(() => [run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' })]);
    renderQueue();

    expect(await screen.findByText(WORK_QUEUE_COPY.selectHeading)).toBeTruthy();
    expect(await screen.findByText(WORK_QUEUE_COPY.listedRuns(1, false))).toBeTruthy();
    expect(screen.queryByText(WORK_QUEUE_COPY.appName, { selector: 'span, h2' })).toBeNull();
    expect((screen.getByLabelText(SEARCH_COPY.flowTypeLabel) as HTMLSelectElement).value).toBe('RefundFlow');

    const row = (await screen.findByText('Damaged item')).closest('button') as HTMLElement;
    fireEvent.click(row);
    await waitFor(() => expect(row.getAttribute('aria-current')).toBe('true'));
    expect(screen.queryByText(WORK_QUEUE_COPY.selectHeading)).toBeNull();
  });

  it('points at the filters when nothing matches', async () => {
    stubServer(() => []);
    renderQueue();

    expect(await screen.findByText(WORK_QUEUE_COPY.noRunsHeading)).toBeTruthy();
    expect(screen.getByText(WORK_QUEUE_COPY.noRunsPrompt)).toBeTruthy();
  });

  it('runs an Action that only Working as locks in one click, as its one permission, and remembers it', async () => {
    const searches = stubServer(() => [run('refund-1', 'RefundFlow', { 'case-title': 'Damaged item' })]);
    renderQueue();
    fireEvent.click((await screen.findByText('Damaged item')).closest('button') as HTMLElement);

    const approve = await screen.findByRole('button', { name: 'Approve' });
    expect(approve.getAttribute('aria-disabled')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Work as refund.manage' })).toBeNull();
    expect(screen.getByText('as refund.manage')).toBeTruthy();
    fireEvent.click(approve);

    await waitFor(() => expect(actionPosts).toHaveLength(1));
    expect(actionPosts[0]).toMatchObject({ rpcName: 'Approve', workQueuePermissions: ['refund.manage'] });
    expect((screen.getByLabelText('Working as') as HTMLSelectElement).value).toBe('refund.manage');
    expect(screen.getByText('Acting as refund.manage')).toBeTruthy();
    expect(screen.queryByText('as refund.manage')).toBeNull();
    await waitFor(() => expect(lastSearch(searches).workQueuePermissions).toEqual(['refund.manage']));
  });
});
