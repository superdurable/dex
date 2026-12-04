// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexAPIError } from '@/lib/http';
import { PreferencesProvider } from '../providers';
import { ThemeProvider } from '../theme';
import { AppFrame } from '../components/frame/AppBar';
import { AppBarSlotsProvider } from '../components/frame/AppBarSlots';
import { FlowSearchPage } from '../flows/FlowSearchPage';
import { readFlowDefinitionTypes } from './definitionListReads';
import { useV2Catalog, WebCatalogProvider } from './WebCatalogProvider';

const HELD_PATHS = ['/api/flow-definition-types', '/api/v2/catalog', '/readyz'] as const;
type HeldPath = typeof HELD_PATHS[number];

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const answers: Record<HeldPath, () => Response> = {
  '/api/flow-definition-types': () => json({ configured: true, operatorAPI: true, flowTypes: [{ flowType: 'OrderFlow', source: 'directory' }] }),
  '/api/v2/catalog': () => json({ flows: [] }),
  '/readyz': () => new Response('ok'),
};

/** A fetch that holds the shared reads until the test releases them, and answers every other request at once. */
function stubHeldFetch() {
  const held: Record<HeldPath, (() => void)[]> = { '/api/flow-definition-types': [], '/api/v2/catalog': [], '/readyz': [] };
  const fetchMock = vi.fn((input: string) => {
    const path = HELD_PATHS.find((candidate) => candidate === input);
    if (path) return new Promise<Response>((resolve) => { held[path].push(() => resolve(answers[path]())); });
    if (input === '/api/flows/search') return Promise.resolve(json({ flows: [], nextPageToken: '' }));
    return Promise.resolve(json({ error: 'not found' }, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
  const callsTo = (path: string) => fetchMock.mock.calls.filter(([input]) => input === path).length;
  const release = async (path: HeldPath) => {
    await act(async () => { for (const resolve of held[path].splice(0)) resolve(); });
  };
  return { callsTo, release };
}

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

/** A page part that lists every v2 contract, such as Work Queue, beside the Flows page. */
function CatalogReader() {
  const { catalog, handleDefinitionError } = useV2Catalog();
  return (
    <>
      <output aria-label="catalog">{catalog ? 'loaded' : ''}</output>
      <button
        onClick={() => handleDefinitionError(new DexAPIError('changed', 409, undefined, 'FLOW_DEFINITION_CHANGED'))}
        type="button"
      >
        Reload definitions
      </button>
    </>
  );
}

function renderFrameWithFlowSearch() {
  return render(
    <MemoryRouter initialEntries={['/v1/flows']}>
      <PreferencesProvider>
        <ThemeProvider>
          <WebCatalogProvider>
            <AppBarSlotsProvider>
              <AppFrame>
                <FlowSearchPage />
                <CatalogReader />
                <Link to="/v1/flows/a">Open run a</Link>
                <Link to="/v1/flows/b">Open run b</Link>
              </AppFrame>
            </AppBarSlotsProvider>
          </WebCatalogProvider>
        </ThemeProvider>
      </PreferencesProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  vi.stubGlobal('sessionStorage', memoryStorage());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('shared definition reads', () => {
  it('reads the Flow type list and the v2 catalog once for the frame and the Flows page together', async () => {
    const dex = stubHeldFetch();
    renderFrameWithFlowSearch();
    // Grouping by Flow type is the default, so the Flows page asks for the list too; Add filter asks for the catalog.
    fireEvent.click(await screen.findByRole('button', { name: 'Add filter' }));
    await waitFor(() => expect(dex.callsTo('/api/v2/catalog')).toBe(1));
    expect(dex.callsTo('/api/flow-definition-types')).toBe(1);

    await dex.release('/api/flow-definition-types');
    await dex.release('/api/v2/catalog');
    await waitFor(() => expect(screen.getByLabelText('catalog').textContent).toBe('loaded'));
    expect(dex.callsTo('/api/flow-definition-types')).toBe(1);
    expect(dex.callsTo('/api/v2/catalog')).toBe(1);
  });

  it('never overlaps readiness probes when the route changes during a probe', async () => {
    const dex = stubHeldFetch();
    renderFrameWithFlowSearch();
    await waitFor(() => expect(dex.callsTo('/readyz')).toBe(1));
    fireEvent.click(screen.getByText('Open run a'));
    fireEvent.click(screen.getByText('Open run b'));
    expect(dex.callsTo('/readyz')).toBe(1);

    await dex.release('/readyz');
    await waitFor(() => expect(document.querySelector('.app-rail-reach')?.className).toContain('is-reachable'));
    // With no probe in flight, the next route change checks again at once.
    fireEvent.click(screen.getByText('Open run a'));
    expect(dex.callsTo('/readyz')).toBe(2);
  });

  it('keeps answering the other callers when one caller aborts', async () => {
    const dex = stubHeldFetch();
    const leaving = new AbortController();
    const aborted = readFlowDefinitionTypes({ signal: leaving.signal });
    const staying = readFlowDefinitionTypes();
    leaving.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    await dex.release('/api/flow-definition-types');
    expect((await staying).flowTypes.map((item) => item.flowType)).toEqual(['OrderFlow']);
    expect(dex.callsTo('/api/flow-definition-types')).toBe(1);
  });

  it('reads again on an explicit reload instead of joining the read in flight', async () => {
    const dex = stubHeldFetch();
    renderFrameWithFlowSearch();
    await waitFor(() => expect(dex.callsTo('/api/v2/catalog')).toBe(1));
    fireEvent.click(screen.getByRole('button', { name: 'Reload definitions' }));
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
    expect(dex.callsTo('/api/v2/catalog')).toBe(2);

    // A caller after the reload joins the newer read.
    void readFlowDefinitionTypes();
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
    await dex.release('/api/flow-definition-types');
    await dex.release('/api/v2/catalog');
  });
});
