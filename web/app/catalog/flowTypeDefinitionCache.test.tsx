// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexAPIError } from '@/lib/http';
import { useAppSections } from '../components/frame/appSections';
import { useFlowSearch } from '../workspace/useFlowSearch';
import {
  clearFlowTypeDefinitionCache,
  evictFlowTypeDefinitions,
  fetchFlowTypeDefinitions,
  MAX_CACHED_FLOW_TYPES,
  readFlowTypeDefinitionCacheSizes,
} from './flowTypeDefinitionCache';
import {
  useFlowTypeDefinitions,
  useFlowTypesDefinitions,
  useFlowTypeV2Contracts,
  useLastSettledV2Contracts,
  useWebCatalog,
  WebCatalogProvider,
} from './WebCatalogProvider';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const contract = { indexedAttributes: [], summary: { rpcName: 'GetDexSummary', fields: [] }, actions: [] };

/** One Flow type's by-type answer at a storage revision, with a v2 contract. */
function definitionsAnswer(flowType: string, revision: string) {
  return {
    flowType,
    definitionRevision: `d-${flowType}-${revision}`,
    definitions: [],
    v2: { flowType, definition: contract, definitionRevision: `d-${flowType}-${revision}` },
    revision,
  };
}

/** A Dex Web whose Flow type list the test changes; it records every request URL. */
function stubDexWeb(revisions: Record<string, string>, sourceErrors: string[] = []) {
  const requests: URL[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, 'http://dex.test');
    requests.push(url);
    if (url.pathname === '/api/flow-definition-types') {
      return json({
        configured: true,
        operatorAPI: true,
        flowTypes: Object.entries(revisions).map(([flowType, revision]) => ({ flowType, source: 'uploaded', revision })),
        sourceErrors,
      });
    }
    if (url.pathname === '/api/flow-definitions/by-type') {
      const flowType = url.searchParams.get('flowType') ?? '';
      if (flowType === 'BrokenFlow') return json({ error: 'storage unavailable' }, 503);
      return json(definitionsAnswer(flowType, revisions[flowType]));
    }
    if (url.pathname === '/api/server-info') return json({ serverEngine: 'zd', currentProtocolVersion: 1 });
    throw new Error(`unexpected request ${url.pathname}`);
  }));
  const definitionReads = () => requests
    .filter((url) => url.pathname === '/api/flow-definitions/by-type')
    .map((url) => url.searchParams.toString());
  const deprecatedReads = () => requests
    .filter((url) => url.pathname === '/api/v2/catalog' || url.pathname === '/api/flow-definitions');
  const listReads = () => requests.filter((url) => url.pathname === '/api/flow-definition-types').length;
  return { definitionReads, deprecatedReads, listReads };
}

function ContractsProbe() {
  const { contracts } = useFlowTypeV2Contracts();
  if (!contracts.isSettled) return <output aria-label="contracts">loading</output>;
  return (
    <>
      <output aria-label="contracts">{contracts.flows.map((entry) => entry.definitionRevision).join(' ')}</output>
      <output aria-label="failures">{contracts.failures.map((failure) => `${failure.flowType}: ${failure.error}`).join(' ')}</output>
      <output aria-label="source errors">{contracts.sourceErrors.join(' ')}</output>
    </>
  );
}

/** The app frame in small: the rail rereads the list on each navigation, and Work Queue shows every contract. */
function NavigationApp() {
  const { pathname, search } = useLocation();
  useAppSections(pathname, search);
  return (
    <>
      <Link to="/v1/work-queue">Go to Work Queue</Link>
      <Link to="/v1/flows">Go to Flows</Link>
      {pathname === '/v1/work-queue' && <ContractsProbe />}
    </>
  );
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));

function renderContracts() {
  return render(<WebCatalogProvider><ContractsProbe /></WebCatalogProvider>);
}

const contractsText = () => screen.getByLabelText('contracts').textContent;

beforeEach(() => {
  clearFlowTypeDefinitionCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Flow definitions reused by storage revision', () => {
  it('reads nothing again on a second page load while every revision holds', async () => {
    const dex = stubDexWeb({ OrderFlow: 's1', PayFlow: 's1' });
    const first = renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    expect(dex.definitionReads().sort()).toEqual(['flowType=OrderFlow&revision=s1', 'flowType=PayFlow&revision=s1']);
    first.unmount();

    renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    expect(dex.definitionReads()).toHaveLength(2);
    expect(dex.deprecatedReads()).toEqual([]);
  });

  it('reads only the Flow type whose revision changed', async () => {
    const revisions = { OrderFlow: 's1', PayFlow: 's1' };
    const dex = stubDexWeb(revisions);
    const first = renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    first.unmount();

    revisions.PayFlow = 's2';
    renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s2'));
    expect(dex.definitionReads().slice(2)).toEqual(['flowType=PayFlow&revision=s2']);
  });

  it('rereads the list on each navigation and reads only the Flow types whose revision changed', async () => {
    const revisions = { OrderFlow: '', PayFlow: 's1', ShipFlow: 's1' };
    const dex = stubDexWeb(revisions);
    render(
      <MemoryRouter initialEntries={['/v1/work-queue']}>
        <WebCatalogProvider><NavigationApp /></WebCatalogProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow- d-PayFlow-s1 d-ShipFlow-s1'));
    expect(dex.listReads()).toBe(1);
    expect(dex.definitionReads().sort()).toEqual([
      'flowType=OrderFlow', 'flowType=PayFlow&revision=s1', 'flowType=ShipFlow&revision=s1',
    ]);

    fireEvent.click(screen.getByText('Go to Flows'));
    await waitFor(() => expect(dex.listReads()).toBe(2));
    await settle();
    expect(dex.definitionReads()).toHaveLength(3);

    revisions.PayFlow = 's2';
    fireEvent.click(screen.getByText('Go to Work Queue'));
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow- d-PayFlow-s2 d-ShipFlow-s1'));
    await settle();
    expect(dex.listReads()).toBe(3);
    // ShipFlow kept its revision; OrderFlow has none, so it keeps its definitions for the page session.
    expect(dex.definitionReads().slice(3)).toEqual(['flowType=PayFlow&revision=s2']);
    expect(dex.deprecatedReads()).toEqual([]);
  });

  it('reads the newest list on a navigation while an earlier Flow type read is still slow', async () => {
    let revision = 's1';
    let listReads = 0;
    const heldDefinitions: (() => void)[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        listReads += 1;
        return json({ configured: true, operatorAPI: false, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision }] });
      }
      const requested = url.searchParams.get('revision') ?? '';
      if (requested === 's2') await new Promise<void>((resolve) => heldDefinitions.push(resolve));
      return json(definitionsAnswer('OrderFlow', requested));
    }));
    function RunPage() {
      const { pathname, search } = useLocation();
      useAppSections(pathname, search);
      const state = useFlowTypeDefinitions('OrderFlow');
      return (
        <>
          <Link to="/v1/runs/2">Open run 2</Link>
          <Link to="/v1/runs/3">Open run 3</Link>
          <output aria-label="shown">{state?.value?.definitionRevision ?? ''}</output>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/v1/runs/1']}>
        <WebCatalogProvider><RunPage /></WebCatalogProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByLabelText('shown').textContent).toBe('d-OrderFlow-s1'));

    revision = 's2';
    fireEvent.click(screen.getByText('Open run 2'));
    await waitFor(() => expect(heldDefinitions).toHaveLength(1));
    revision = 's3';
    fireEvent.click(screen.getByText('Open run 3'));
    await waitFor(() => expect(screen.getByLabelText('shown').textContent).toBe('d-OrderFlow-s3'));
    await act(async () => { heldDefinitions.forEach((release) => release()); });
    await settle();
    expect(listReads).toBe(3);
    expect(screen.getByLabelText('shown').textContent).toBe('d-OrderFlow-s3');
  });

  it('keeps the shown Flow types when a navigation reread of the list fails', async () => {
    let listReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        listReads += 1;
        if (listReads > 1) return json({ error: 'list unavailable' }, 503);
        return json({ configured: true, operatorAPI: false, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision: 's1' }] });
      }
      return json(definitionsAnswer(url.searchParams.get('flowType') ?? '', url.searchParams.get('revision') ?? ''));
    }));
    render(
      <MemoryRouter initialEntries={['/v1/work-queue']}>
        <WebCatalogProvider><NavigationApp /></WebCatalogProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1'));
    fireEvent.click(screen.getByText('Go to Flows'));
    fireEvent.click(screen.getByText('Go to Work Queue'));
    await waitFor(() => expect(listReads).toBeGreaterThanOrEqual(2));
    await settle();
    expect(contractsText()).toBe('d-OrderFlow-s1');
  });

  it('loads a Flow type that a page starts showing while the list read waits for another', async () => {
    const releases: Record<string, () => void> = {};
    vi.stubGlobal('fetch', vi.fn((input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        return Promise.resolve(json({
          configured: true,
          operatorAPI: false,
          flowTypes: ['OrderFlow', 'PayFlow'].map((flowType) => ({ flowType, source: 'uploaded', revision: 's1' })),
        }));
      }
      const flowType = url.searchParams.get('flowType') ?? '';
      return new Promise<Response>((resolve) => {
        releases[flowType] = () => resolve(json(definitionsAnswer(flowType, 's1')));
      });
    }));
    function ShownProbe({ flowTypes }: { flowTypes: string[] }) {
      const values = useFlowTypesDefinitions(flowTypes);
      return <output aria-label="shown">{values.map((value) => value.definitionRevision).join(' ')}</output>;
    }
    const view = render(<WebCatalogProvider><ShownProbe flowTypes={['OrderFlow']} /></WebCatalogProvider>);
    await waitFor(() => expect(releases.OrderFlow).toBeDefined());
    view.rerender(<WebCatalogProvider><ShownProbe flowTypes={['OrderFlow', 'PayFlow']} /></WebCatalogProvider>);
    await settle();
    await act(async () => { releases.OrderFlow(); });
    await waitFor(() => expect(releases.PayFlow).toBeDefined());
    await act(async () => { releases.PayFlow(); });
    await waitFor(() => expect(screen.getByLabelText('shown').textContent).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
  });

  it('keeps a Flow type whose name contains a line break apart from the others', async () => {
    const dex = stubDexWeb({ 'Order\nFlow': 's1', OrderFlow: 's1' });
    renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-Order\nFlow-s1 d-OrderFlow-s1'));
    expect(dex.definitionReads().sort()).toEqual(['flowType=Order%0AFlow&revision=s1', 'flowType=OrderFlow&revision=s1']);
  });

  it('keeps the listed Flow types and reports the sources the list could not read', async () => {
    stubDexWeb({ OrderFlow: 's1' }, ['Dex Server: unavailable']);
    renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1'));
    expect(screen.getByLabelText('source errors').textContent).toBe('Dex Server: unavailable');
  });

  it('shows the other Flow types when one fails, and names the one that failed', async () => {
    stubDexWeb({ BrokenFlow: 's1', OrderFlow: 's1' });
    renderContracts();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1'));
    expect(screen.getByLabelText('failures').textContent).toBe('BrokenFlow: storage unavailable');
  });

  it('reads a Flow type without a revision every time, without the revision parameter', async () => {
    const fetchMock = vi.fn(async (_input: string) => json(definitionsAnswer('OrderFlow', '')));
    vi.stubGlobal('fetch', fetchMock);
    await fetchFlowTypeDefinitions('OrderFlow');
    await fetchFlowTypeDefinitions('OrderFlow', { revision: '' });
    expect(fetchMock.mock.calls.map(([input]) => input)).toEqual([
      '/api/flow-definitions/by-type?flowType=OrderFlow',
      '/api/flow-definitions/by-type?flowType=OrderFlow',
    ]);
  });
});

describe('Flow definition changed while a page searches', () => {
  /**
   * A Dex Web whose OrderFlow definition the test replaces. Lists after the first wait for the test.
   * A search with an older definition revision answers FLOW_DEFINITION_CHANGED.
   */
  function stubChangingDexWeb(storageRevision: string) {
    let currentDefinitionRevision = 'd1';
    const heldLists: (() => void)[] = [];
    const definitionReads: string[] = [];
    const searchedRevisions: string[] = [];
    let listReads = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        listReads += 1;
        if (listReads > 1) await new Promise<void>((resolve) => heldLists.push(resolve));
        return json({ configured: true, operatorAPI: false, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision: storageRevision }] });
      }
      if (url.pathname === '/api/flow-definitions/by-type') {
        definitionReads.push(url.searchParams.toString());
        const definitionRevision = currentDefinitionRevision;
        return json({
          flowType: 'OrderFlow', definitionRevision, definitions: [], revision: storageRevision,
          v2: { flowType: 'OrderFlow', definition: contract, definitionRevision },
        });
      }
      if (url.pathname === '/api/v2/search') {
        const revision = new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '';
        searchedRevisions.push(revision);
        return revision === currentDefinitionRevision
          ? json({ flows: [], nextPageToken: '' })
          : json({ error: 'changed', code: 'FLOW_DEFINITION_CHANGED' }, 409);
      }
      throw new Error(`unexpected request ${url.pathname}`);
    }));
    return {
      heldLists,
      definitionReads,
      searchedRevisions,
      listReads: () => listReads,
      changeDefinition: (revision: string) => { currentDefinitionRevision = revision; },
    };
  }

  const NO_FILTERS: never[] = [];

  /** The rendered contracts of these Flow types, as a page passes them to useFlowSearch. */
  function useRenderedContracts(flowTypes: readonly string[]) {
    const { contracts } = useFlowTypeV2Contracts();
    const flows = useLastSettledV2Contracts(contracts)?.flows ?? [];
    return flows.filter((entry) => flowTypes.includes(entry.flowType));
  }

  function SearchProbe() {
    const { isDefinitionRefreshPending, handleDefinitionError } = useFlowTypeV2Contracts();
    const searched = useRenderedContracts(['OrderFlow']);
    const search = useFlowSearch(searched, searched[0]?.definition, NO_FILTERS);
    return (
      <>
        <output aria-label="refresh">{isDefinitionRefreshPending ? 'pending' : 'idle'}</output>
        <button onClick={search.runSearch} type="button">Search</button>
        <button
          onClick={() => handleDefinitionError(new DexAPIError('changed', 409, undefined, 'FLOW_DEFINITION_CHANGED'))}
          type="button"
        >
          Conflict
        </button>
      </>
    );
  }

  async function conflictWhileTheListIsSlow(dex: ReturnType<typeof stubChangingDexWeb>) {
    render(<WebCatalogProvider><SearchProbe /></WebCatalogProvider>);
    await waitFor(() => expect(dex.searchedRevisions).toEqual(['d1']));
    dex.changeDefinition('d2');
    fireEvent.click(screen.getByText('Search'));
    await waitFor(() => expect(screen.getByLabelText('refresh').textContent).toBe('pending'));
    // More conflicts and searches while the list is slow join the one refresh and send nothing.
    for (let conflict = 0; conflict < 3; conflict += 1) fireEvent.click(screen.getByText('Conflict'));
    fireEvent.click(screen.getByText('Search'));
    await settle();
    expect(dex.listReads()).toBe(2);
    expect(dex.searchedRevisions).toEqual(['d1', 'd1']);
    await act(async () => { dex.heldLists.splice(0).forEach((release) => release()); });
    await waitFor(() => expect(screen.getByLabelText('refresh').textContent).toBe('idle'));
    await settle();
  }

  it('refreshes once per burst and searches once with the new definition when the storage revision held', async () => {
    const dex = stubChangingDexWeb('s1');
    await conflictWhileTheListIsSlow(dex);
    expect(dex.listReads()).toBe(2);
    // The list still names s1, so the definition is read again without the storage revision.
    expect(dex.definitionReads).toEqual(['flowType=OrderFlow&revision=s1', 'flowType=OrderFlow']);
    expect(dex.searchedRevisions).toEqual(['d1', 'd1', 'd2']);
  });

  it('recovers automatically once per query, then waits for the reader when the definition keeps changing', async () => {
    const counts = { lists: 0, definitions: 0, searches: 0 };
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        counts.lists += 1;
        return json({ configured: true, operatorAPI: false, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision: 's1' }] });
      }
      if (url.pathname === '/api/flow-definitions/by-type') {
        counts.definitions += 1;
        return json({
          flowType: 'OrderFlow', definitionRevision: 'd1', definitions: [], revision: 's1',
          v2: { flowType: 'OrderFlow', definition: contract, definitionRevision: 'd1' },
        });
      }
      counts.searches += 1;
      // The server keeps rejecting the revision the list still names.
      return json({ error: 'changed', code: 'FLOW_DEFINITION_CHANGED' }, 409);
    }));
    function RetryProbe() {
      const searched = useRenderedContracts(['OrderFlow']);
      const search = useFlowSearch(searched, searched[0]?.definition, NO_FILTERS);
      return search.isDefinitionChangedAgain
        ? <button onClick={search.runSearch} type="button">Search again</button>
        : <output aria-label="searching">searching</output>;
    }
    render(<WebCatalogProvider><RetryProbe /></WebCatalogProvider>);
    await screen.findByRole('button', { name: 'Search again' });
    await settle();
    expect(counts).toEqual({ lists: 2, definitions: 2, searches: 2 });

    fireEvent.click(screen.getByRole('button', { name: 'Search again' }));
    await waitFor(() => expect(counts.searches).toBe(4));
    await screen.findByRole('button', { name: 'Search again' });
    await settle();
    expect(counts).toEqual({ lists: 3, definitions: 3, searches: 4 });
  });

  it('reads again only the Flow types of the request that conflicted', async () => {
    const dex = stubDexWeb({ OrderFlow: 's1', PayFlow: 's1' });
    function ConflictProbe() {
      const { handleDefinitionError } = useFlowTypeV2Contracts();
      const conflict = new DexAPIError('changed', 409, undefined, 'FLOW_DEFINITION_CHANGED');
      return <button onClick={() => handleDefinitionError(conflict, ['OrderFlow'])} type="button">Conflict</button>;
    }
    render(<WebCatalogProvider><ContractsProbe /><ConflictProbe /></WebCatalogProvider>);
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    fireEvent.click(screen.getByText('Conflict'));
    await waitFor(() => expect(dex.definitionReads()).toHaveLength(3));
    await settle();
    expect(dex.listReads()).toBe(2);
    expect(dex.definitionReads().slice(2)).toEqual(['flowType=OrderFlow']);
  });

  it('reads again a Flow type whose conflict arrives while the refresh for another one runs', async () => {
    const reads: string[] = [];
    const held: (() => void)[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        return json({ configured: true, operatorAPI: false, flowTypes: ['OrderFlow', 'PayFlow'].map((flowType) => ({ flowType, source: 'uploaded', revision: 's1' })) });
      }
      reads.push(url.searchParams.toString());
      const flowType = url.searchParams.get('flowType') ?? '';
      // OrderFlow's read after its conflict waits for the test.
      if (flowType === 'OrderFlow' && !url.searchParams.has('revision')) await new Promise<void>((resolve) => held.push(resolve));
      return json(definitionsAnswer(flowType, 's1'));
    }));
    function ConflictProbe() {
      const { handleDefinitionError, isDefinitionRefreshPending } = useFlowTypeV2Contracts();
      const conflict = new DexAPIError('changed', 409, undefined, 'FLOW_DEFINITION_CHANGED');
      return (
        <>
          <output aria-label="refresh">{isDefinitionRefreshPending ? 'pending' : 'idle'}</output>
          <button onClick={() => handleDefinitionError(conflict, ['OrderFlow'])} type="button">Order conflict</button>
          <button onClick={() => handleDefinitionError(conflict, ['PayFlow'])} type="button">Pay conflict</button>
        </>
      );
    }
    render(<WebCatalogProvider><ContractsProbe /><ConflictProbe /></WebCatalogProvider>);
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    fireEvent.click(screen.getByText('Order conflict'));
    await waitFor(() => expect(held).toHaveLength(1));
    fireEvent.click(screen.getByText('Pay conflict'));
    fireEvent.click(screen.getByText('Order conflict'));
    await act(async () => { held.forEach((release) => release()); });
    await waitFor(() => expect(screen.getByLabelText('refresh').textContent).toBe('idle'));
    await settle();
    // Each Flow type is read again once in this refresh, the later one included.
    expect(reads.slice(2)).toEqual(['flowType=OrderFlow', 'flowType=PayFlow']);
  });

  it('searches again when only an added Flow type gets a new definition revision', async () => {
    const revisions: Record<string, string> = { OrderFlow: 's1', PayFlow: 's1' };
    const searchedRevisions: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        return json({ configured: true, operatorAPI: false, flowTypes: Object.entries(revisions).map(([flowType, revision]) => ({ flowType, source: 'uploaded', revision })) });
      }
      if (url.pathname === '/api/v2/search') {
        searchedRevisions.push(new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '');
        return json({ flows: [], nextPageToken: '' });
      }
      const flowType = url.searchParams.get('flowType') ?? '';
      return json(definitionsAnswer(flowType, revisions[flowType]));
    }));
    function CrossTypeSearch() {
      const { pathname, search } = useLocation();
      useAppSections(pathname, search);
      const searched = useRenderedContracts(['OrderFlow', 'PayFlow']);
      useFlowSearch(searched, searched[0]?.definition, NO_FILTERS);
      return <Link to={pathname === '/a' ? '/b' : '/a'}>Navigate</Link>;
    }
    render(<MemoryRouter initialEntries={['/a']}><WebCatalogProvider><CrossTypeSearch /></WebCatalogProvider></MemoryRouter>);
    await waitFor(() => expect(searchedRevisions).toEqual(['d-OrderFlow-s1,d-PayFlow-s1']));
    revisions.PayFlow = 's2';
    fireEvent.click(screen.getByText('Navigate'));
    await waitFor(() => expect(searchedRevisions).toHaveLength(2));
    await settle();
    expect(searchedRevisions).toEqual(['d-OrderFlow-s1,d-PayFlow-s1', 'd-OrderFlow-s1,d-PayFlow-s2']);
  });

  it('reads a Flow type without a storage revision once after the refresh, and searches once', async () => {
    const dex = stubChangingDexWeb('');
    await conflictWhileTheListIsSlow(dex);
    expect(dex.listReads()).toBe(2);
    expect(dex.definitionReads).toEqual(['flowType=OrderFlow', 'flowType=OrderFlow']);
    expect(dex.searchedRevisions).toEqual(['d1', 'd1', 'd2']);
  });
});

describe('Flow definitions across a page session', () => {
  /** Work Queue rows, its pages, and Agent Inbox, each showing every contract, under one rail. */
  function SessionApp() {
    const { pathname, search } = useLocation();
    useAppSections(pathname, search);
    return (
      <>
        <Link to="/v1/work-queue/OrderFlow/run-1">Open run 1</Link>
        <Link to="/v1/work-queue/OrderFlow/run-2">Open run 2</Link>
        <Link to="/v1/work-queue/PayFlow">Open PayFlow</Link>
        <Link to="/v1/work-queue?view=agents">Open Agent Inbox</Link>
        <ContractsProbe />
      </>
    );
  }

  it('reads a Flow type without a storage revision once per page session', async () => {
    const dex = stubDexWeb({ OrderFlow: '', PayFlow: '' });
    render(
      <MemoryRouter initialEntries={['/v1/work-queue/OrderFlow']}>
        <WebCatalogProvider><SessionApp /></WebCatalogProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow- d-PayFlow-'));
    for (const link of ['Open run 1', 'Open run 2', 'Open PayFlow', 'Open Agent Inbox']) {
      const listReads = dex.listReads();
      fireEvent.click(screen.getByText(link));
      await waitFor(() => expect(dex.listReads()).toBe(listReads + 1));
      await settle();
    }
    expect(dex.definitionReads().sort()).toEqual(['flowType=OrderFlow', 'flowType=PayFlow']);
  });

  /** A Dex Web whose list names the test's revision; the test holds or fails reads of a revision. */
  function stubReplacedDexWeb() {
    const state = {
      revision: 's1',
      listStatus: 200,
      partial: false,
      /** Leaves PayFlow out of a list that reports no source error. */
      omitsPayFlow: false,
      payFlowRevision: 's1',
      /** How OrderFlow's by-type read answers 404, if it does. */
      orderFlowNotFound: '' as '' | 'generic' | 'coded',
      held: [] as (() => void)[],
      isHoldingLists: false,
      heldLists: [] as (() => void)[],
      listReads: 0,
      definitionReads: [] as string[],
    };
    const failing = new Set<string>();
    const holding = new Set<string>();
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        state.listReads += 1;
        if (state.isHoldingLists) await new Promise<void>((resolve) => state.heldLists.push(resolve));
        if (state.listStatus !== 200) return json({ error: 'list unavailable' }, state.listStatus);
        const flowTypes = [{ flowType: 'OrderFlow', source: 'uploaded', revision: state.revision }];
        if (!state.partial && !state.omitsPayFlow) flowTypes.push({ flowType: 'PayFlow', source: 'uploaded', revision: state.payFlowRevision });
        return json({ configured: true, operatorAPI: false, flowTypes, sourceErrors: state.partial ? ['page 2 unavailable'] : [] });
      }
      state.definitionReads.push(url.searchParams.toString());
      const flowType = url.searchParams.get('flowType') ?? '';
      const revision = url.searchParams.get('revision') ?? '';
      if (flowType === 'OrderFlow' && state.orderFlowNotFound === 'generic') return new Response('Not Found', { status: 404 });
      if (flowType === 'OrderFlow' && state.orderFlowNotFound === 'coded') {
        return json({ error: 'No Flow definition declares this Flow type', code: 'FLOW_DEFINITION_NOT_FOUND' }, 404);
      }
      if (holding.has(revision)) await new Promise<void>((resolve) => state.held.push(resolve));
      if (failing.has(revision)) return json({ error: `${revision} unavailable` }, 503);
      return json(definitionsAnswer(flowType, revision));
    }));
    return { state, failing, holding };
  }

  it.each([
    ['a 404 from something other than Dex Web', 'generic', /^failed/],
    ["Dex Web's own not-found answer", 'coded', /^missing$/],
  ] as const)('reads a listed Flow type again at the same revision after %s', async (_name, notFound, firstState) => {
    const dex = stubReplacedDexWeb();
    dex.state.orderFlowNotFound = notFound;
    renderOrderFlow();
    await waitFor(() => expect(orderText()).toMatch(firstState));
    dex.state.orderFlowNotFound = '';
    fireEvent.click(screen.getByText('Navigate'));
    await waitFor(() => expect(orderText()).toBe('ready d-OrderFlow-s1'));
    expect(dex.state.definitionReads.filter((read) => read.startsWith('flowType=OrderFlow')))
      .toEqual(['flowType=OrderFlow&revision=s1', 'flowType=OrderFlow&revision=s1']);
  });

  it('keeps a shown Flow type that one complete list leaves out until a second list agrees', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    dex.state.omitsPayFlow = true;
    dex.state.isHoldingLists = true;
    fireEvent.click(screen.getByText('Navigate'));
    await releaseNextList(dex);
    expect((await screen.findByText(/verifying Flow types the list left out/)).textContent).toContain('PayFlow');
    expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1');
    // The reread that verifies the omission, a second later, agrees, so PayFlow goes.
    await releaseNextList(dex);
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1'));
    expect(screen.queryByText(/verifying Flow types/)).toBeNull();
  });

  it('confirms an omission with one reread even when its timer fires before Date.now() reaches the deadline', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    dex.state.omitsPayFlow = true;
    dex.state.isHoldingLists = true;
    // The timer clock and Date.now() move separately, so the timer can fire before Date.now() reaches its deadline.
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    // Timers still advance with real time, so Testing Library's own setTimeout calls settle.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    try {
      fireEvent.click(screen.getByText('Navigate'));
      await releaseNextList(dex);
      await screen.findByText(/verifying Flow types the list left out/);
      const listReads = dex.state.listReads;

      now += 1099;
      await act(async () => { vi.advanceTimersByTime(1100); });
      expect(dex.state.listReads).toBe(listReads);

      now += 1;
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(dex.state.listReads).toBe(listReads + 1);
      await releaseNextList(dex);
      await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1'));
      expect(dex.state.listReads).toBe(listReads + 1);
    } finally {
      vi.useRealTimers();
      vi.mocked(Date.now).mockRestore();
    }
  });

  it('confirms an omission only with a list read after the reuse window, not with the same listing again', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    dex.state.omitsPayFlow = true;
    dex.state.isHoldingLists = true;
    fireEvent.click(screen.getByText('Navigate'));
    await releaseNextList(dex);
    expect((await screen.findByText(/verifying Flow types the list left out/)).textContent).toContain('PayFlow');

    // A navigation within the second gets the server's reused listing, which still leaves PayFlow out.
    fireEvent.click(screen.getByText('Navigate'));
    await releaseNextList(dex);
    await settle();
    expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1');

    // The confirming read after the window lists PayFlow again, so it stays.
    dex.state.omitsPayFlow = false;
    await releaseNextList(dex);
    await waitFor(() => expect(screen.queryByText(/verifying Flow types/)).toBeNull());
    expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1');
  });

  it('forgets the rendered contract of a Flow type the list confirmed gone, so it never shows while it returns', async () => {
    const dex = stubReplacedDexWeb();
    function RenderedProbe() {
      const { pathname, search } = useLocation();
      useAppSections(pathname, search);
      const rendered = useLastSettledV2Contracts(useFlowTypeV2Contracts().contracts)?.flows ?? [];
      return (
        <>
          <Link to={pathname === '/a' ? '/b' : '/a'}>Navigate</Link>
          <output aria-label="rendered">{rendered.map((entry) => entry.flowType).join(' ')}</output>
        </>
      );
    }
    render(<MemoryRouter initialEntries={['/a']}><WebCatalogProvider><RenderedProbe /></WebCatalogProvider></MemoryRouter>);
    const renderedText = () => screen.getByLabelText('rendered').textContent;
    await waitFor(() => expect(renderedText()).toBe('OrderFlow PayFlow'));

    dex.state.omitsPayFlow = true;
    // Reads of PayFlow without a revision wait, so only a kept contract could show it.
    dex.holding.add('');
    fireEvent.click(screen.getByText('Navigate'));
    // The confirming read a second later agrees, so PayFlow leaves the page.
    await waitFor(() => expect(renderedText()).toBe('OrderFlow'), { timeout: 3000 });

    // PayFlow returns at a newer revision; its old contract does not stand in while that loads.
    dex.state.omitsPayFlow = false;
    dex.state.payFlowRevision = 's2';
    dex.holding.add('s2');
    const held = dex.state.held.length;
    fireEvent.click(screen.getByText('Navigate'));
    await waitFor(() => expect(dex.state.held.length).toBeGreaterThan(held));
    expect(renderedText()).toBe('OrderFlow');
    await act(async () => { dex.state.held.splice(0).forEach((release) => release()); });
    await waitFor(() => expect(renderedText()).toBe('OrderFlow PayFlow'));
  });

  /** Releases the next held list read; the read that confirms an omission starts about a second later. */
  async function releaseNextList(dex: ReturnType<typeof stubReplacedDexWeb>) {
    await waitFor(() => expect(dex.state.heldLists).toHaveLength(1), { timeout: 3000 });
    await act(async () => { dex.state.heldLists.shift()?.(); });
  }

  function OrderFlowProbe() {
    const { pathname, search } = useLocation();
    useAppSections(pathname, search);
    const state = useFlowTypeDefinitions('OrderFlow');
    return (
      <>
        <Link to={pathname === '/a' ? '/b' : '/a'}>Navigate</Link>
        <output aria-label="order">{`${state?.status ?? ''} ${state?.value?.definitionRevision ?? ''} ${state?.error ?? ''}`.trim()}</output>
        <ContractsProbe />
      </>
    );
  }

  function renderOrderFlow() {
    render(<MemoryRouter initialEntries={['/a']}><WebCatalogProvider><OrderFlowProbe /></WebCatalogProvider></MemoryRouter>);
  }

  const orderText = () => screen.getByLabelText('order').textContent;

  it('stops offering the older definition once a newer revision is listed, and loads the newer one', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(orderText()).toBe('ready d-OrderFlow-s1'));
    dex.holding.add('s2');
    dex.state.revision = 's2';
    fireEvent.click(screen.getByText('Navigate'));
    await waitFor(() => expect(dex.state.held).toHaveLength(1));
    expect(orderText()).toBe('loading');
    expect(contractsText()).toBe('loading');
    await act(async () => { dex.state.held.forEach((release) => release()); });
    await waitFor(() => expect(orderText()).toBe('ready d-OrderFlow-s2'));
  });

  it('fails the Flow type, without its older definition, when the newer revision fails', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(orderText()).toBe('ready d-OrderFlow-s1'));
    dex.failing.add('s2');
    dex.state.revision = 's2';
    fireEvent.click(screen.getByText('Navigate'));
    await waitFor(() => expect(orderText()).toBe('failed  s2 unavailable'));
    expect(contractsText()).toBe('d-PayFlow-s1');
    expect(screen.getByLabelText('failures').textContent).toBe('OrderFlow: s2 unavailable');
  });

  it('keeps the Flow types a partial list leaves out, and says so', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    dex.state.partial = true;
    fireEvent.click(screen.getByText('Navigate'));
    expect((await screen.findByText(/could not be confirmed/)).textContent).toContain('PayFlow');
    expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1');
  });

  it('keeps the last list and says so when a reread fails', async () => {
    const dex = stubReplacedDexWeb();
    renderOrderFlow();
    await waitFor(() => expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1'));
    dex.state.listStatus = 503;
    fireEvent.click(screen.getByText('Navigate'));
    expect((await screen.findByText(/could not refresh the Flow type list/)).textContent).toContain('list unavailable');
    expect(contractsText()).toBe('d-OrderFlow-s1 d-PayFlow-s1');
  });

  it('keeps at most a bounded number of Flow types that no page shows', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') return json({ configured: true, operatorAPI: false, flowTypes: [] });
      return json(definitionsAnswer(url.searchParams.get('flowType') ?? '', ''));
    }));
    const batch = (start: number) => Array.from({ length: 100 }, (_, index) => `Flow${start + index}`);
    function HeldProbe({ flowTypes }: { flowTypes: string[] }) {
      useFlowTypesDefinitions(flowTypes);
      const { flowTypeDefinitions } = useWebCatalog();
      const held = Object.keys(flowTypeDefinitions);
      return <output aria-label="held">{`${held.length} ${held.includes('Flow0') ? 'with' : 'without'} Flow0`}</output>;
    }
    const { rerender } = render(<WebCatalogProvider><HeldProbe flowTypes={batch(0)} /></WebCatalogProvider>);
    await waitFor(() => expect(screen.getByLabelText('held').textContent).toBe('100 with Flow0'));
    for (const start of [100, 200, 300]) {
      rerender(<WebCatalogProvider><HeldProbe flowTypes={batch(start)} /></WebCatalogProvider>);
      await settle();
    }
    // 100 shown and MAX_CACHED_FLOW_TYPES unshown; the first batch was unshown longest, so it went first.
    await waitFor(() => expect(screen.getByLabelText('held').textContent).toBe(`${100 + MAX_CACHED_FLOW_TYPES} without Flow0`));
  });

  it('forgets a cached answer once a complete list no longer names its Flow type', async () => {
    const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) => json(definitionsAnswer('OrderFlow', '')));
    vi.stubGlobal('fetch', fetchMock);
    await fetchFlowTypeDefinitions('OrderFlow');
    evictFlowTypeDefinitions({ configured: true, operatorAPI: false, flowTypes: [] });
    await fetchFlowTypeDefinitions('OrderFlow');
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('If-None-Match')).toBeNull();
  });

  it('keeps at most a bounded number of Flow types, and no request bookkeeping once reads finish', async () => {
    const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
      const flowType = new URL(input, 'http://dex.test').searchParams.get('flowType') ?? '';
      return json(definitionsAnswer(flowType, ''));
    });
    vi.stubGlobal('fetch', fetchMock);
    for (let index = 0; index <= MAX_CACHED_FLOW_TYPES; index += 1) await fetchFlowTypeDefinitions(`Flow${index}`);
    expect(readFlowTypeDefinitionCacheSizes()).toEqual({ answers: MAX_CACHED_FLOW_TYPES, requests: 0 });
    // The first Flow type was answered least recently, so it was forgotten and asks without If-None-Match.
    await fetchFlowTypeDefinitions('Flow0');
    expect(new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers).get('If-None-Match')).toBeNull();
    await fetchFlowTypeDefinitions(`Flow${MAX_CACHED_FLOW_TYPES}`);
    expect(new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers).get('If-None-Match')).not.toBeNull();
  });

  it('forgets an answer whose revision a complete list superseded, and keeps a read in flight', async () => {
    let release = () => undefined as void;
    const fetchMock = vi.fn(async (input: string, _init?: RequestInit) => {
      const revision = new URL(input, 'http://dex.test').searchParams.get('revision') ?? '';
      if (revision === 's2') await new Promise<void>((resolve) => { release = resolve; });
      return json(definitionsAnswer('OrderFlow', revision));
    });
    vi.stubGlobal('fetch', fetchMock);
    await fetchFlowTypeDefinitions('OrderFlow', { revision: 's1' });
    const newer = fetchFlowTypeDefinitions('OrderFlow', { revision: 's2' });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    evictFlowTypeDefinitions({ configured: true, operatorAPI: false, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision: 's2' }] });
    release();
    expect((await newer)?.definitionRevision).toBe('d-OrderFlow-s2');
    // The s2 answer was kept, so asking again sends nothing; s1 was forgotten, so it is read again.
    await fetchFlowTypeDefinitions('OrderFlow', { revision: 's2' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await fetchFlowTypeDefinitions('OrderFlow', { revision: 's1' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('Flow definition reads in flight', () => {
  /** A fetch whose answers the test releases; it tracks how many requests are open at once. */
  function heldFetch() {
    const pending: (() => void)[] = [];
    let openRequests = 0;
    let mostOpenRequests = 0;
    const signals: AbortSignal[] = [];
    const fetchMock = vi.fn((input: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      openRequests += 1;
      mostOpenRequests = Math.max(mostOpenRequests, openRequests);
      const url = new URL(input, 'http://dex.test');
      const flowType = url.searchParams.get('flowType') ?? '';
      const revision = url.searchParams.get('revision') ?? '';
      return new Promise<Response>((resolve) => {
        pending.push(() => {
          openRequests -= 1;
          resolve(json(definitionsAnswer(flowType, revision)));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { pending, signals, fetchMock, mostOpenRequests: () => mostOpenRequests };
  }

  it('never has more than six requests open across callers', async () => {
    const held = heldFetch();
    const reads = Array.from({ length: 20 }, (_, index) => fetchFlowTypeDefinitions(`Flow${index}`, { revision: 's1' }));
    reads.push(fetchFlowTypeDefinitions('Unrevisioned'));
    await waitFor(() => expect(held.pending).toHaveLength(6));
    while (held.pending.length > 0) {
      held.pending.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(reads);
    expect(held.fetchMock).toHaveBeenCalledTimes(21);
    expect(held.mostOpenRequests()).toBe(6);
  });

  it('drops a queued read when its last caller leaves, and keeps it while another caller waits', async () => {
    const held = heldFetch();
    const blockers = Array.from({ length: 6 }, (_, index) => fetchFlowTypeDefinitions(`Flow${index}`, { revision: 's1' }));
    await waitFor(() => expect(held.pending).toHaveLength(6));
    const leaving = new AbortController();
    const staying = new AbortController();
    const dropped = fetchFlowTypeDefinitions('DroppedFlow', { revision: 's1', signal: leaving.signal });
    const kept = fetchFlowTypeDefinitions('KeptFlow', { revision: 's1', signal: leaving.signal });
    const keptForOther = fetchFlowTypeDefinitions('KeptFlow', { revision: 's1', signal: staying.signal });
    leaving.abort();
    await expect(dropped).rejects.toBeDefined();
    await expect(kept).rejects.toBeDefined();

    while (held.pending.length > 0) {
      held.pending.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(blockers);
    expect((await keptForOther)?.flowType).toBe('KeptFlow');
    const requested = held.fetchMock.mock.calls.map(([input]) => input);
    expect(requested).toContain('/api/flow-definitions/by-type?flowType=KeptFlow&revision=s1');
    expect(requested).not.toContain('/api/flow-definitions/by-type?flowType=DroppedFlow&revision=s1');
  });

  it('aborts a started read once every caller left', async () => {
    const held = heldFetch();
    const first = new AbortController();
    const second = new AbortController();
    const reads = [
      fetchFlowTypeDefinitions('OrderFlow', { revision: 's1', signal: first.signal }),
      fetchFlowTypeDefinitions('OrderFlow', { revision: 's1', signal: second.signal }),
    ];
    await waitFor(() => expect(held.signals).toHaveLength(1));
    first.abort();
    await expect(reads[0]).rejects.toBeDefined();
    expect(held.signals[0].aborted).toBe(false);
    second.abort();
    await expect(reads[1]).rejects.toBeDefined();
    expect(held.signals[0].aborted).toBe(true);
    // The next caller starts a new read instead of joining the stopped one.
    const next = fetchFlowTypeDefinitions('OrderFlow', { revision: 's1' });
    await waitFor(() => expect(held.fetchMock).toHaveBeenCalledTimes(2));
    held.pending[1]();
    expect((await next)?.revision).toBe('s1');
  });

  it('sends one request for callers that ask for the same revision at once', async () => {
    const held = heldFetch();
    const abandoned = new AbortController();
    const first = fetchFlowTypeDefinitions('OrderFlow', { revision: 's1', signal: abandoned.signal });
    const second = fetchFlowTypeDefinitions('OrderFlow', { revision: 's1' });
    await waitFor(() => expect(held.pending).toHaveLength(1));
    abandoned.abort();
    await expect(first).rejects.toBeDefined();
    held.pending[0]();
    expect((await second)?.revision).toBe('s1');
    expect(await fetchFlowTypeDefinitions('OrderFlow', { revision: 's1' })).toBe(await second);
    expect(held.fetchMock).toHaveBeenCalledTimes(1);
    expect(held.fetchMock.mock.calls[0][0]).toBe('/api/flow-definitions/by-type?flowType=OrderFlow&revision=s1');
  });
});
