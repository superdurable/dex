// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BASE_PATH_META_NAME } from '@/lib/basePath';
import { HOST_NAVIGATION_META_NAME } from '@/lib/hostNavigation';
import { HostLocationReporter } from '../components/frame/HostLocationReporter';
import { PreferencesProvider } from '../providers';
import { clearFlowTypeDefinitionCache } from '../catalog/flowTypeDefinitionCache';
import { WebCatalogProvider } from '../catalog/WebCatalogProvider';
import { FlowSearchPage } from './FlowSearchPage';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

function flow(flowId: string) {
  return {
    flowId,
    runId: `${flowId}-run`,
    flowType: 'CheckoutFlow',
    flowStatus: 'Running',
    flowStatusCode: 1,
    startTime: null,
    closeTime: null,
    indexedAttributes: [],
  };
}

interface SearchRequest {
  query: string;
  nextPageToken: string;
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  window.history.replaceState(null, '', '/v1/flows');
});

afterEach(() => {
  // The page reads the Flow type list and per-type definitions, never the whole-catalog routes.
  const requestedPaths = vi.isMockFunction(fetch)
    ? vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input), 'http://dex.test').pathname)
    : [];
  cleanup();
  clearFlowTypeDefinitionCache();
  vi.unstubAllGlobals();
  expect(requestedPaths.filter((path) => path === '/api/v2/catalog' || path === '/api/flow-definitions')).toEqual([]);
});

describe('Flow search query builder and pagination', () => {
  it('searches the generated query and pages with the returned tokens', async () => {
    const requests: SearchRequest[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as SearchRequest;
      requests.push(request);
      const isSecondPage = request.nextPageToken === 'page-2-token';
      return new Response(JSON.stringify({
        flows: [flow(isSecondPage ? 'checkout-2' : 'checkout-1')],
        nextPageToken: isSecondPage ? '' : 'page-2-token',
      }));
    }));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add filter' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter value' }), { target: { value: 'Checkout' } });
    const generated = screen.getByText(/FlowType/).textContent ?? '';
    expect(generated).toContain('Checkout');

    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await screen.findByText('checkout-1');
    expect(document.querySelector('.results-toolbar > div')?.textContent).toBe('1 flow');
    expect(requests.at(-1)).toEqual(expect.objectContaining({ query: generated, nextPageToken: '' }));

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('checkout-2');
    expect(requests.at(-1)).toEqual(expect.objectContaining({ query: generated, nextPageToken: 'page-2-token' }));
    expect(screen.getByText('Page 2')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await screen.findByText('checkout-1');
    await waitFor(() => expect(requests.at(-1)?.nextPageToken).toBe(''));
    expect(screen.getByText('Page 1')).toBeTruthy();
  });

  it('shows the new filter row after a status search from Recent', async () => {
    // A quick-status search hides its rows; a new row must leave that one-row layout.
    localStorage.setItem('dex-web-recent-queries', JSON.stringify(['ExecutionStatus = "Failed"']));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Queries' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run ExecutionStatus = "Failed"' }));
    await waitFor(() => expect(document.querySelector('.query-card')?.classList.contains('is-quick-status')).toBe(true));

    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    expect(document.querySelector('.query-card')?.classList.contains('is-quick-status')).toBe(false);
    const fields = screen.getAllByRole('combobox', { name: 'Filter field' }) as HTMLInputElement[];
    expect(fields.map((field) => field.value)).toEqual(['ExecutionStatus', 'FlowType']);
  });

  it('opens a filter row from the All search', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(document.querySelector('.query-card')?.classList.contains('is-quick-status')).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Add filter' }));
    expect(document.querySelector('.query-card')?.classList.contains('is-quick-status')).toBe(false);
    expect((screen.getByRole('combobox', { name: 'Filter field' }) as HTMLInputElement).value).toBe('FlowType');
  });

  it('names its tabs Filters and Query and its hand-written field Search query', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('tab', { name: 'Filters' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Query' }));
    expect(screen.getByRole('textbox', { name: 'Search query' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/visibility|Basic|Advanced/i);
  });

  it('moves between the Filters and Query tabs with the keyboard', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    const filters = await screen.findByRole('tab', { name: 'Filters' });
    const query = screen.getByRole('tab', { name: 'Query' });
    expect(filters.getAttribute('tabindex')).toBe('0');
    expect(query.getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(filters.id);
    expect(filters.getAttribute('aria-controls')).toBe(screen.getByRole('tabpanel').id);

    filters.focus();
    fireEvent.keyDown(filters, { key: 'ArrowRight' });
    expect(query.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(query);
    expect(screen.getByRole('tabpanel').getAttribute('aria-labelledby')).toBe(query.id);

    fireEvent.keyDown(query, { key: 'Home' });
    expect(filters.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(filters);
    fireEvent.keyDown(filters, { key: 'End' });
    expect(document.activeElement).toBe(query);
  });
});

describe('Flow search under host navigation', () => {
  afterEach(() => {
    document.head.querySelector(`meta[name="${HOST_NAVIGATION_META_NAME}"]`)?.remove();
    vi.restoreAllMocks();
  });

  it('reports each new search, page size, and page to the host page', async () => {
    const meta = document.createElement('meta');
    meta.name = HOST_NAVIGATION_META_NAME;
    meta.content = 'true';
    document.head.appendChild(meta);
    const parentPostMessage = vi.fn();
    vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: parentPostMessage } as unknown as Window);
    vi.stubGlobal('fetch', vi.fn(async (_input: string, init?: RequestInit) => {
      const request = JSON.parse(String(init?.body)) as SearchRequest;
      const isSecondPage = request.nextPageToken === 'page-2-token';
      return new Response(JSON.stringify({
        flows: [flow(isSecondPage ? 'checkout-2' : 'checkout-1')],
        nextPageToken: isSecondPage ? '' : 'page-2-token',
      }));
    }));
    const lastReportedSearch = () => parentPostMessage.mock.calls.at(-1)?.[0]?.search;
    render(
      <MemoryRouter initialEntries={['/v1/flows']}>
        <HostLocationReporter />
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(lastReportedSearch()).toBe('?size=50'));

    fireEvent.change(await screen.findByRole('combobox', { name: 'Page size' }), { target: { value: '20' } });
    await waitFor(() => expect(lastReportedSearch()).toBe('?size=20'));

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(lastReportedSearch()).toBe('?size=20&page=2'));

    fireEvent.click(screen.getByRole('tab', { name: 'Query' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search query' }), { target: { value: 'FlowType = "Checkout"' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(new URLSearchParams(lastReportedSearch()).get('q')).toBe('FlowType = "Checkout"'));
    expect(new URLSearchParams(lastReportedSearch()).get('size')).toBe('20');
    expect(parentPostMessage.mock.calls.every(([message]) => message.path === '/v1/flows')).toBe(true);
  });

  it('stays on the next page when a search returns after the reader left', async () => {
    const meta = document.createElement('meta');
    meta.name = HOST_NAVIGATION_META_NAME;
    meta.content = 'true';
    document.head.appendChild(meta);
    const parentPostMessage = vi.fn();
    vi.spyOn(window, 'parent', 'get').mockReturnValue({ postMessage: parentPostMessage } as unknown as Window);
    // The reply ignores the abort signal, so only the page's own guard stops the late result.
    let answerSearch: (response: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answerSearch = resolve; })));
    function CurrentLocation() {
      const location = useLocation();
      return <output aria-label="Location">{`${location.pathname}${location.search}`}</output>;
    }
    render(
      <MemoryRouter initialEntries={['/v1/flows']}>
        <HostLocationReporter />
        <CurrentLocation />
        <Link to="/v1/work-queue">Open Work Queue</Link>
        <PreferencesProvider>
          <Routes>
            <Route path="/v1/flows" element={<FlowSearchPage />} />
            <Route path="/v1/work-queue" element={<p>Work Queue page</p>} />
          </Routes>
        </PreferencesProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(fetch).toHaveBeenCalled());

    fireEvent.click(screen.getByRole('link', { name: 'Open Work Queue' }));
    expect(screen.getByText('Work Queue page')).toBeTruthy();
    const reportsBeforeReply = parentPostMessage.mock.calls.length;
    await act(async () => {
      answerSearch(new Response(JSON.stringify({ flows: [flow('late-1')], nextPageToken: '' })));
    });

    expect(screen.getByRole('status', { name: 'Location' }).textContent).toBe('/v1/work-queue');
    expect(screen.getByText('Work Queue page')).toBeTruthy();
    expect(parentPostMessage.mock.calls.slice(reportsBeforeReply)).toEqual([]);
    expect(parentPostMessage.mock.calls.at(-1)?.[0]?.path).toBe('/v1/work-queue');
  });
});

function setBasePathMeta(content: string | null) {
  document.head.querySelector(`meta[name="${BASE_PATH_META_NAME}"]`)?.remove();
  if (content === null) return;
  const meta = document.createElement('meta');
  meta.name = BASE_PATH_META_NAME;
  meta.content = content;
  document.head.appendChild(meta);
}

/** Searches with the URL's query, saves it under name, and leaves the Queries panel open. */
async function searchAndSaveQuery(basePath: string, query: string, name: string) {
  setBasePathMeta(basePath === '/' ? null : basePath);
  const pagePath = basePath === '/' ? '/v1/flows' : `${basePath}/v1/flows`;
  window.history.replaceState(null, '', `${pagePath}?q=${encodeURIComponent(query)}`);
  render(
    <MemoryRouter>
      <PreferencesProvider>
        <FlowSearchPage />
      </PreferencesProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Queries' }));
  await screen.findByRole('button', { name: `Run ${query}` });
  fireEvent.click(screen.getByRole('button', { name: 'Save query' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Query name' }), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await screen.findByText(name);
}

describe('Flow search storage', () => {
  afterEach(() => setBasePathMeta(null));

  it('keeps recent and saved searches apart for each base path', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    await searchAndSaveQuery('/dex-web/server-a', 'WorkflowId = "order-a"', 'Orders on A');
    cleanup();

    setBasePathMeta('/dex-web/server-b');
    window.history.replaceState(null, '', '/dex-web/server-b/v1/flows');
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Queries' }));
    expect(screen.getByText('No saved queries')).toBeTruthy();
    expect(screen.getByText('No recent queries')).toBeTruthy();
    expect(screen.queryByText('Orders on A')).toBeNull();
    expect(localStorage.getItem('dex-web-recent-queries@/dex-web/server-a')).toContain('order-a');
    expect(localStorage.getItem('dex-web-saved-queries@/dex-web/server-a')).toContain('Orders on A');
    expect(localStorage.getItem('dex-web-recent-queries')).toBeNull();
    expect(localStorage.getItem('dex-web-saved-queries')).toBeNull();
  });

  it('keeps the original keys at the root', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [], nextPageToken: '' }))));
    await searchAndSaveQuery('/', 'WorkflowId = "order-root"', 'Root orders');
    expect(localStorage.getItem('dex-web-recent-queries')).toContain('order-root');
    expect(localStorage.getItem('dex-web-saved-queries')).toContain('Root orders');
    expect([...Array(localStorage.length).keys()].map((index) => localStorage.key(index)))
      .not.toContainEqual(expect.stringContaining('@'));
  });
});

function renderFlowSearchPage() {
  render(
    <MemoryRouter>
      <PreferencesProvider>
        <FlowSearchPage />
      </PreferencesProvider>
    </MemoryRouter>,
  );
}

/** Answers searches with runs and each Flow type with its contract; failingFlowTypes answer an error. */
function stubFlowSearchAPI(
  flows: unknown[],
  catalogFlows: { flowType: string }[] | Error,
  failingFlowTypes: Record<string, string> = {},
  sourceErrors: string[] = [],
) {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(String(input), 'http://dex.test');
    if (url.pathname === '/api/flow-definition-types') {
      if (catalogFlows instanceof Error) {
        return new Response(JSON.stringify({ error: catalogFlows.message }), { status: 403 });
      }
      const flowTypes = [...catalogFlows.map((entry) => entry.flowType), ...Object.keys(failingFlowTypes)].sort();
      return new Response(JSON.stringify({
        configured: true,
        operatorAPI: true,
        flowTypes: flowTypes.map((flowType) => ({ flowType, source: 'uploaded', revision: `s-${flowType}` })),
        sourceErrors,
      }));
    }
    if (url.pathname === '/api/flow-definitions/by-type') {
      const flowType = url.searchParams.get('flowType') ?? '';
      if (failingFlowTypes[flowType]) {
        return new Response(JSON.stringify({ error: failingFlowTypes[flowType] }), { status: 503 });
      }
      const entry = catalogFlows instanceof Error ? undefined : catalogFlows.find((candidate) => candidate.flowType === flowType);
      return new Response(JSON.stringify({
        flowType, definitionRevision: 'r1', definitions: [], v2: entry ?? null, revision: `s-${flowType}`,
      }));
    }
    return new Response(JSON.stringify({ flows, nextPageToken: '' }));
  }));
}

describe('Flow search Queries panel', () => {
  it('reads recent queries an older Dex Web stored and shows their actions and times', async () => {
    const ranAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    localStorage.setItem('dex-web-recent-queries', JSON.stringify(['FlowType = "Checkout"', 'WorkflowId = "a"']));
    localStorage.setItem('dex-web-recent-query-times', JSON.stringify({ 'FlowType = "Checkout"': ranAt }));
    localStorage.setItem('dex-web-saved-queries', JSON.stringify([{ name: 'Checkouts', query: 'FlowType = "Checkout"' }]));
    stubFlowSearchAPI([], []);
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Queries' }));

    const panel = screen.getByRole('region', { name: 'Queries' });
    expect(panel.querySelector('h3')?.textContent).toBe('Saved1');
    expect(screen.getByRole('button', { name: 'Run Checkouts: FlowType = "Checkout"' })).toBeTruthy();
    expect(screen.getByText('2 hours ago')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete saved query Checkouts' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save WorkflowId = "a"' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove WorkflowId = "a" from Recent' }));
    expect(screen.queryByRole('button', { name: 'Run WorkflowId = "a"' })).toBeNull();
    expect(JSON.parse(localStorage.getItem('dex-web-recent-queries') ?? '[]')).toEqual(['FlowType = "Checkout"']);

    fireEvent.click(screen.getByRole('button', { name: 'Delete saved query Checkouts' }));
    expect(screen.getByText('No saved queries')).toBeTruthy();
    expect(screen.getByText('Run a search, then choose Save query to keep it here.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear recent queries' }));
    expect(screen.getByText('No recent queries')).toBeTruthy();
  });

  it('moves among entries with the arrow keys and closes on Escape', async () => {
    localStorage.setItem('dex-web-recent-queries', JSON.stringify(['WorkflowId = "a"', 'WorkflowId = "b"']));
    stubFlowSearchAPI([], []);
    renderFlowSearchPage();
    const queriesButton = await screen.findByRole('button', { name: 'Queries' });
    fireEvent.click(queriesButton);
    const first = screen.getByRole('button', { name: 'Run WorkflowId = "a"' });
    const second = screen.getByRole('button', { name: 'Run WorkflowId = "b"' });

    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'End' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'Home' });
    expect(document.activeElement).toBe(first);

    // Removing the focused entry moves focus to the entry now in its place.
    fireEvent.click(screen.getByRole('button', { name: 'Remove WorkflowId = "a" from Recent' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run WorkflowId = "b"' })));
    fireEvent.click(screen.getByRole('button', { name: 'Clear recent queries' }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Queries' })));

    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Queries' })).toBeNull();
    expect(document.activeElement).toBe(queriesButton);
  });

  it('says so when the page cannot use the clipboard', async () => {
    localStorage.setItem('dex-web-recent-queries', JSON.stringify(['WorkflowId = "a"']));
    stubFlowSearchAPI([], []);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: vi.fn(async () => { throw new Error('denied'); }) } });
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Queries' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy WorkflowId = "a"' }));
    // The status line is always present, so wait for its text rather than for the element.
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('cannot use the clipboard'));
  });

  it('names a query inline and asks for a query first when there is none', async () => {
    stubFlowSearchAPI([], []);
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Save query' }));
    expect(screen.getByText('Nothing to save yet')).toBeTruthy();

    // Escape leaves only the save state; the panel stays open.
    fireEvent.keyDown(document.activeElement as Element, { key: 'Escape' });
    expect(screen.queryByText('Nothing to save yet')).toBeNull();
    expect(screen.getByRole('region', { name: 'Queries' })).toBeTruthy();
  });

  it('loads and reports the error when the browser refuses storage', async () => {
    const refusingStorage = {
      get length() { return 0; },
      clear: () => { throw new DOMException('denied', 'SecurityError'); },
      getItem: () => { throw new DOMException('denied', 'SecurityError'); },
      key: () => null,
      removeItem: () => { throw new DOMException('denied', 'SecurityError'); },
      setItem: () => { throw new DOMException('denied', 'SecurityError'); },
    };
    vi.stubGlobal('localStorage', refusingStorage);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    stubFlowSearchAPI([flow('checkout-1')], []);
    renderFlowSearchPage();
    await screen.findByText('checkout-1');
    fireEvent.click(screen.getByRole('button', { name: 'Queries' }));
    expect(screen.getByRole('status').textContent).toContain('storage is unavailable');
  });
});

describe('Flow search Fields panel', () => {
  const catalogFlows = [{
    flowType: 'RefundFlow',
    definition: {
      indexedAttributes: [{
        attributeKey: 'case-status', indexKey: 'keyword2', indexType: 'keyword', valueType: 'string', description: 'Current case status',
      }],
      summary: { rpcName: 'GetDexSummary', fields: [] },
      display: { rpcName: 'GetDexDisplay', fields: [] },
      actions: [],
    },
  }];
  const runWithAttributes = {
    ...flow('refund-1'),
    indexedAttributes: [
      { key: 'keyword2', value: 'open' },
      { key: 'Priority', value: 3 },
      { key: 'ActiveStepTypes', value: ['Review'] },
    ],
  };

  it('lists built-in fields, declared indexed Attributes, and keys seen in results, with types', async () => {
    stubFlowSearchAPI([runWithAttributes], catalogFlows);
    renderFlowSearchPage();
    await screen.findByText('refund-1');
    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));

    expect(screen.getByRole('button', { name: 'Add ExecutionStatus, Keyword' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add StartTime, Datetime' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Add keyword2, Keyword' })).toBeTruthy();
    expect(screen.getByText('RefundFlow')).toBeTruthy();
    expect(screen.getByText('Attribute case-status · Current case status')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Add Priority, Int, guessed' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Add ActiveStepTypes, KeywordArray, guessed/ })).toBeNull();
    const syntaxLink = screen.getByRole('link', { name: 'Query syntax' });
    expect(syntaxLink.getAttribute('href')).toBe('https://docs.superdurable.io/reference/server/search#query-syntax');
    expect(syntaxLink.getAttribute('target')).toBe('_blank');

    fireEvent.click(screen.getByRole('button', { name: 'Add keyword2, Keyword' }));
    expect(screen.queryByRole('region', { name: 'Searchable fields' })).toBeNull();
    const fields = screen.getAllByRole('combobox', { name: 'Filter field' }) as HTMLInputElement[];
    expect(fields.map((field) => field.value)).toEqual(['keyword2']);
    expect([...document.querySelectorAll('#visibility-fields option')].map((option) => option.getAttribute('value')))
      .toEqual(expect.arrayContaining(['ExecutionStatus', 'keyword2', 'Priority']));
  });

  it('adds a clause to the hand-written query', async () => {
    stubFlowSearchAPI([], []);
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('tab', { name: 'Query' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search query' }), { target: { value: 'FlowType = "A"' } });
    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add CloseTime, Datetime' }));
    expect((screen.getByRole('textbox', { name: 'Search query' }) as HTMLTextAreaElement).value)
      .toBe('FlowType = "A" AND CloseTime = ');
    expect(screen.getByRole('link', { name: 'Query syntax' })).toBeTruthy();
  });

  it('quotes a hyphenated key and adds the condition before ORDER BY', async () => {
    stubFlowSearchAPI([{ ...flow('order-1'), indexedAttributes: [{ key: 'order-status', value: 'open' }] }], []);
    renderFlowSearchPage();
    await screen.findByText('order-1');
    fireEvent.click(screen.getByRole('tab', { name: 'Query' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search query' }), {
      target: { value: 'FlowType = "A" OR FlowType = "B" ORDER BY StartTime DESC' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add order-status, Keyword, guessed' }));
    expect((screen.getByRole('textbox', { name: 'Search query' }) as HTMLTextAreaElement).value)
      .toBe('(FlowType = "A" OR FlowType = "B") AND `order-status` =  ORDER BY StartTime DESC');
  });

  it('quotes a hyphenated key in the generated query of a filter row', async () => {
    stubFlowSearchAPI([{ ...flow('order-1'), indexedAttributes: [{ key: 'order-status', value: 'open' }] }], []);
    renderFlowSearchPage();
    await screen.findByText('order-1');
    fireEvent.click(screen.getByRole('button', { name: 'Fields' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add order-status, Keyword, guessed' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter value' }), { target: { value: 'open' } });
    expect(document.querySelector('.query-preview code')?.textContent).toBe('`order-status` = "open"');
  });

  it('keeps built-in fields and shows the error when Flow definitions do not load', async () => {
    stubFlowSearchAPI([], new Error('write access required'));
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Fields' }));
    expect((await screen.findByRole('alert')).textContent).toContain('write access required');
    expect(screen.getByRole('button', { name: 'Add RunId, Keyword' })).toBeTruthy();
  });

  it('shows the error when the list names no Flow type because a source failed', async () => {
    stubFlowSearchAPI([], [], {}, ['Dex Server: unavailable']);
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Fields' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Dex Server: unavailable');
    expect(screen.getByRole('button', { name: 'Add RunId, Keyword' })).toBeTruthy();
  });

  it('tries again in place and lists the fields once the source answers', async () => {
    let isSourceDown = true;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = new URL(String(input), 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        return new Response(JSON.stringify({
          configured: true,
          operatorAPI: true,
          flowTypes: isSourceDown ? [] : catalogFlows.map(({ flowType }) => ({ flowType, source: 'uploaded', revision: `s-${flowType}` })),
          sourceErrors: isSourceDown ? ['Dex Server: unavailable'] : [],
        }));
      }
      if (url.pathname === '/api/flow-definitions/by-type') {
        const flowType = url.searchParams.get('flowType') ?? '';
        const entry = catalogFlows.find((candidate) => candidate.flowType === flowType);
        return new Response(JSON.stringify({
          flowType, definitionRevision: 'r1', definitions: [], v2: entry ?? null, revision: `s-${flowType}`,
        }));
      }
      return new Response(JSON.stringify({ flows: [], nextPageToken: '' }));
    }));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <WebCatalogProvider>
            <FlowSearchPage />
          </WebCatalogProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Fields' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Dex Server: unavailable');

    isSourceDown = false;
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Add keyword2, Keyword' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('lists the Flow types that loaded and names the source the list could not read', async () => {
    stubFlowSearchAPI([], catalogFlows, {}, ['Dex Server: unavailable']);
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Fields' }));
    expect(await screen.findByRole('button', { name: 'Add keyword2, Keyword' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Some Flow definitions could not be listed: Dex Server: unavailable');
  });

  it('names only the Flow type that failed and lists the others', async () => {
    stubFlowSearchAPI([], catalogFlows, { OrderFlow: 'definition storage unavailable' });
    renderFlowSearchPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Fields' }));

    expect(await screen.findByRole('button', { name: 'Add keyword2, Keyword' })).toBeTruthy();
    const alerts = screen.getAllByRole('alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].textContent).toContain('OrderFlow definitions did not load: definition storage unavailable');
    const requested = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input), 'http://dex.test'));
    expect(requested.filter((url) => url.pathname === '/api/flow-definitions/by-type')
      .map((url) => url.searchParams.toString()).sort())
      .toEqual(['flowType=OrderFlow&revision=s-OrderFlow', 'flowType=RefundFlow&revision=s-RefundFlow']);
  });
});

describe('Flows grouped by Flow type', () => {
  it('groups the runs by Flow type until the viewer turns it off', async () => {
    // A choice saved under the old key, before grouping was the default, no longer applies.
    localStorage.setItem('dex-web-group-by-type', 'false');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ flows: [flow('checkout-1'), flow('checkout-2')], nextPageToken: '' }))));
    render(
      <MemoryRouter>
        <PreferencesProvider>
          <FlowSearchPage />
        </PreferencesProvider>
      </MemoryRouter>,
    );
    await screen.findByText('checkout-1');
    const toggle = screen.getByRole('button', { name: 'Group by type' });
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('.flow-group-row')?.textContent).toContain('CheckoutFlow');
    expect(document.querySelector('.flow-group-row')?.textContent).toContain('2 running');

    fireEvent.click(toggle);
    expect(document.querySelector('.flow-group-row')).toBeNull();
    expect(localStorage.getItem('dex-web.flows.group-by-type')).toBe('false');
  });
});
