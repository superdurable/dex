// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexAPIError } from '@/lib/http';
import { shareInFlightRead } from '@/lib/inFlightReads';
import { PreferencesProvider } from '../providers';
import { ThemeProvider } from '../theme';
import { AppFrame } from '../components/frame/AppBar';
import { AppBarSlotsProvider } from '../components/frame/AppBarSlots';
import { FlowSearchPage } from '../flows/FlowSearchPage';
import { DESIGNS_PATH } from '../routes';
import { readFlowDefinitionTypes } from './definitionListReads';
import { useV2Catalog, useWebCatalog, WebCatalogProvider } from './WebCatalogProvider';

const HELD_PATHS = ['/api/flow-definition-types', '/api/v2/catalog', '/readyz'] as const;
type HeldPath = typeof HELD_PATHS[number];

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

const answers: Record<HeldPath, () => Response> = {
  '/api/flow-definition-types': () => json({ configured: true, operatorAPI: true, flowTypes: [{ flowType: 'OrderFlow', source: 'directory' }] }),
  '/api/v2/catalog': () => json({ flows: [] }),
  '/readyz': () => new Response('ok'),
};

const flowTypeList = (flowType: string) => json({ configured: true, operatorAPI: true, flowTypes: [{ flowType, source: 'directory' }] });

const catalogAt = (definitionRevision: string) => json({ enabled: true, flows: [], definitionRevision });

/** A fetch that holds the shared reads until the test releases them, and answers every other request at once. */
function stubHeldFetch() {
  type Answer = (response: Response) => void;
  const held: Record<HeldPath, Answer[]> = { '/api/flow-definition-types': [], '/api/v2/catalog': [], '/readyz': [] };
  const fetchMock = vi.fn((input: string) => {
    const path = HELD_PATHS.find((candidate) => candidate === input);
    if (path) return new Promise<Response>((resolve) => { held[path].push(resolve); });
    if (input === '/api/flows/search') return Promise.resolve(json({ flows: [], nextPageToken: '' }));
    return Promise.resolve(json({ error: 'not found' }, 404));
  });
  vi.stubGlobal('fetch', fetchMock);
  const callsTo = (path: string) => fetchMock.mock.calls.filter(([input]) => input === path).length;
  /** Answers every held request of the path with its default answer. */
  const release = async (path: HeldPath) => {
    await act(async () => { for (const resolve of held[path].splice(0)) resolve(answers[path]()); });
  };
  /** Answers only the oldest held request of the path. */
  const releaseOldest = async (path: HeldPath, response: Response) => {
    const resolve = held[path].shift();
    if (!resolve) throw new Error(`no held request to ${path}`);
    await act(async () => { resolve(response); });
  };
  return { callsTo, release, releaseOldest };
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

/** A page part, such as Run Details, that learns of a definition change without listing every v2 contract. */
function DefinitionChangeNotifier() {
  const { handleDefinitionError } = useWebCatalog();
  return (
    <button
      onClick={() => handleDefinitionError(new DexAPIError('changed', 409, undefined, 'FLOW_DEFINITION_CHANGED'))}
      type="button"
    >
      Notice a definition change
    </button>
  );
}

function CatalogRevision() {
  const { catalog } = useV2Catalog();
  return <output aria-label="catalog revision">{catalog?.definitionRevision ?? ''}</output>;
}

/** Work Queue, which first asks for the catalog when it opens. */
function LaterCatalogReader() {
  const [isOpen, setIsOpen] = useState(false);
  if (isOpen) return <CatalogRevision />;
  return <button onClick={() => setIsOpen(true)} type="button">Open Work Queue</button>;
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
    // Add filter asks for the catalog while the reader's read is still held.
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

  it('reads the Flow type list anew on a navigation instead of joining a read from before it', async () => {
    const dex = stubHeldFetch();
    renderFrameWithFlowSearch();
    await waitFor(() => expect(dex.callsTo('/api/flow-definition-types')).toBe(1));
    fireEvent.click(screen.getByText('Open run a'));
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);

    const designsLink = () => document.querySelector(`a[href="${DESIGNS_PATH}"]`);
    await dex.releaseOldest('/api/flow-definition-types', json({ configured: true, operatorAPI: true, flowTypes: [] }));
    expect(designsLink()).toBeNull();
    await dex.releaseOldest('/api/flow-definition-types', flowTypeList('UploadedFlow'));
    await waitFor(() => expect(designsLink()).not.toBeNull());
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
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

    // Settling the read from before the reload keeps the newer read for later callers.
    await dex.releaseOldest('/api/flow-definition-types', flowTypeList('OldFlow'));
    const later = readFlowDefinitionTypes();
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
    await dex.releaseOldest('/api/flow-definition-types', flowTypeList('NewFlow'));
    expect((await later).flowTypes.map((item) => item.flowType)).toEqual(['NewFlow']);
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
    await dex.release('/api/v2/catalog');
  });

  it('gives the original failure to the callers that stayed, and reads again on the next call', async () => {
    const dex = stubHeldFetch();
    const leaving = new AbortController();
    const aborted = readFlowDefinitionTypes({ signal: leaving.signal });
    const staying = readFlowDefinitionTypes();
    leaving.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    await dex.releaseOldest('/api/flow-definition-types', json({ error: 'definitions unavailable' }, 503));
    await expect(staying).rejects.toMatchObject({ httpStatus: 503, message: 'definitions unavailable' });

    const retry = readFlowDefinitionTypes();
    expect(dex.callsTo('/api/flow-definition-types')).toBe(2);
    await dex.releaseOldest('/api/flow-definition-types', flowTypeList('OrderFlow'));
    expect((await retry).flowTypes.map((item) => item.flowType)).toEqual(['OrderFlow']);
  });

  it('rejects a caller whose signal the read itself aborts', async () => {
    const leaving = new AbortController();
    const read = shareInFlightRead('sync-abort', async () => {
      leaving.abort();
      return 'value';
    }, { signal: leaving.signal });
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('does not answer the first Work Queue catalog request with a read from before a definition change', async () => {
    const dex = stubHeldFetch();
    render(
      <MemoryRouter initialEntries={['/v1/flows']}>
        <PreferencesProvider>
          <ThemeProvider>
            <WebCatalogProvider>
              <FlowSearchPage />
              <DefinitionChangeNotifier />
              <LaterCatalogReader />
            </WebCatalogProvider>
          </ThemeProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Add filter' }));
    await waitFor(() => expect(dex.callsTo('/api/v2/catalog')).toBe(1));

    fireEvent.click(screen.getByRole('button', { name: 'Notice a definition change' }));
    expect(dex.callsTo('/api/v2/catalog')).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Open Work Queue' }));
    await waitFor(() => expect(dex.callsTo('/api/v2/catalog')).toBe(2));

    await dex.releaseOldest('/api/v2/catalog', catalogAt('r1'));
    expect(screen.getByLabelText('catalog revision').textContent).toBe('');
    await dex.releaseOldest('/api/v2/catalog', catalogAt('r2'));
    await waitFor(() => expect(screen.getByLabelText('catalog revision').textContent).toBe('r2'));
    expect(dex.callsTo('/api/v2/catalog')).toBe(2);
  });
});
