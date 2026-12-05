// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearFlowTypeDefinitionCache, fetchFlowTypeDefinitions } from '../catalog/flowTypeDefinitionCache';
import { WebCatalogProvider } from '../catalog/WebCatalogProvider';
import { FLOW_DEFINITION_SOURCES_URL, FlowRenderingPage } from './FlowRenderingPage';

vi.mock('../design/FlowDesignGraph', () => ({
  FlowDesignGraph: ({ definition }: { definition: { id: string } }) => <div data-testid="design-graph" data-definition={definition.id} />,
}));

const graph = (name: string) => ({
  schemaVersion: '2.0', valid: true, source: { language: 'go', path: 'flow.go' }, flow: { name },
  nodes: [{ id: 'step:a', kind: 'step', name: 'A' }], edges: [], diagnostics: [],
});

const summary = (id: string, flowName: string, source: string, extra: Record<string, unknown> = {}) => ({
  id, file: source === 'directory' ? `${flowName}.json` : '', schemaVersion: '2.0', flowName,
  sourceLanguage: 'go', sourcePath: 'flow.go', valid: true, source, ...extra,
});

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

beforeEach(() => {
  clearFlowTypeDefinitionCache();
  window.history.replaceState(null, '', '/v1/rendering');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Flow type definition cache', () => {
  it('revalidates by revision and keeps the cached graph on 304', async () => {
    const answer = { flowType: 'OrderFlow', definitionRevision: 'sha256:one', definitions: [summary('d', 'OrderFlow', 'uploaded', { graph: graph('OrderFlow') })], v2: null };
    const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      return headers.get('If-None-Match') === '"sha256:one' + '"' ? new Response(null, { status: 304 }) : json(answer);
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchFlowTypeDefinitions('Order/Flow')).toEqual(answer);
    expect(await fetchFlowTypeDefinitions('Order/Flow')).toEqual(answer);
    expect(fetchMock.mock.calls.map(([input]) => input)).toEqual(['/api/flow-definitions/by-type?flowType=Order%2FFlow', '/api/flow-definitions/by-type?flowType=Order%2FFlow']);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('If-None-Match')).toBe('"sha256:one"');
  });

  it('answers null for a Flow type without a definition', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ code: 'FLOW_DEFINITION_NOT_FOUND', error: 'none' }, 404)));
    expect(await fetchFlowTypeDefinitions('MissingFlow')).toBeNull();
  });
});

type Definition = ReturnType<typeof summary> & { graph?: unknown; error?: string };

/** Serves the Flow type list and one by-type answer per Flow type, and records every request. */
function stubDesigns({
  list,
  definitions,
  failing = [],
}: {
  list: Record<string, unknown>;
  definitions: Record<string, Definition[]>;
  failing?: string[];
}) {
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    requests.push(input);
    if (input === '/api/flow-definition-types') {
      const flowTypes = Object.keys(definitions).map((flowType) => ({ flowType, source: 'uploaded', revision: `s-${flowType}` }));
      return json({ configured: true, operatorAPI: false, flowTypes, ...list });
    }
    const url = new URL(input, 'http://dex.test');
    if (url.pathname !== '/api/flow-definitions/by-type') return json({ error: 'not found' }, 404);
    const flowType = url.searchParams.get('flowType') ?? '';
    if (failing.includes(flowType)) return json({ error: `${flowType} is unreadable` }, 500);
    return json({ flowType, definitionRevision: `r-${flowType}`, revision: `s-${flowType}`, definitions: definitions[flowType], v2: null });
  }));
  return requests;
}

function renderDesigns() {
  render(<MemoryRouter><WebCatalogProvider><FlowRenderingPage /></WebCatalogProvider></MemoryRouter>);
}

/** Designs reads only the Flow type list and the per-type route; the whole-catalog routes stay unused. */
function expectOnlyPerTypeReads(requests: string[]) {
  expect(requests.filter((input) => input === '/api/flow-definitions' || input.startsWith('/api/v2/catalog'))).toEqual([]);
}

describe('Designs page', () => {
  it('lists every Flow type with its directory, and shows each source and the rejected files', async () => {
    const requests = stubDesigns({
      list: {
        directory: '/defs',
        rejectedFiles: [{ id: 'huge.json', file: 'huge.json', flowName: '', schemaVersion: '', valid: false, source: 'directory', error: 'it is larger than 8 MiB' }],
      },
      definitions: {
        OrderFlow: [summary('order.json', 'OrderFlow', 'directory', { graph: graph('OrderFlow') })],
        RefundFlow: [summary('uploaded:RefundFlow', 'RefundFlow', 'uploaded', {
          generatedAt: '2026-11-01T00:00:00Z', uploadedAt: '2026-11-02T00:00:00Z', graph: graph('RefundFlow'),
        })],
        BadFlow: [{ ...summary('uploaded:BadFlow', 'BadFlow', 'uploaded'), schemaVersion: '', valid: false, error: 'it has 3000 nodes; the limit is 2000' }],
      },
    });
    renderDesigns();

    expect((await screen.findByTestId('design-graph')).getAttribute('data-definition')).toBe('order.json');
    expect(screen.getByText('4 definitions')).toBeTruthy();
    expect(screen.getByTitle('/defs').textContent).toBe('/defs');
    expect(screen.getAllByText('Directory file')).toHaveLength(2);
    expect(screen.getAllByText('Uploaded to the Dex Server')).toHaveLength(2);
    expect(screen.getByText(/^Generated /)).toBeTruthy();
    expect(screen.getByText(/^Uploaded (?!to the)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /RefundFlow/ }));
    await waitFor(() => expect(screen.getByTestId('design-graph').getAttribute('data-definition')).toBe('uploaded:RefundFlow'));

    fireEvent.click(screen.getByRole('button', { name: /BadFlow/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('the limit is 2000');

    fireEvent.click(screen.getByRole('button', { name: /huge\.json/ }));
    expect((await screen.findByRole('alert')).textContent).toContain('larger than 8 MiB');

    // Each Flow type is read once, by its storage revision; choosing a definition reads nothing more.
    expect(requests.filter((input) => input.startsWith('/api/flow-definitions/by-type')).sort()).toEqual([
      '/api/flow-definitions/by-type?flowType=BadFlow&revision=s-BadFlow',
      '/api/flow-definitions/by-type?flowType=OrderFlow&revision=s-OrderFlow',
      '/api/flow-definitions/by-type?flowType=RefundFlow&revision=s-RefundFlow',
    ]);
    expectOnlyPerTypeReads(requests);
  });

  it('shows a malformed graph as an error instead of crashing', async () => {
    const broken = { ...graph('BrokenFlow'), diagnostics: [null] };
    stubDesigns({
      list: {},
      definitions: { BrokenFlow: [summary('uploaded:BrokenFlow', 'BrokenFlow', 'uploaded', { graph: broken })] },
    });
    renderDesigns();
    expect((await screen.findByRole('alert')).textContent).toContain('diagnostic 0 is malformed');
    expect(screen.queryByTestId('design-graph')).toBeNull();
  });

  it('keeps the other Flow types when one fails to load, and names the failed one', async () => {
    const requests = stubDesigns({
      list: {},
      definitions: {
        OrderFlow: [summary('uploaded:OrderFlow', 'OrderFlow', 'uploaded', { graph: graph('OrderFlow') })],
        RefundFlow: [],
      },
      failing: ['RefundFlow'],
    });
    renderDesigns();
    expect((await screen.findByTestId('design-graph')).getAttribute('data-definition')).toBe('uploaded:OrderFlow');
    expect(screen.getByText('1 definition')).toBeTruthy();
    expect(screen.getByText(/RefundFlow definitions did not load: RefundFlow is unreadable/)).toBeTruthy();
    expectOnlyPerTypeReads(requests);
  });

  it('explains uploading definitions at Worker start when there are none and no directory', async () => {
    const requests = stubDesigns({ list: {}, definitions: {} });
    renderDesigns();
    expect(await screen.findByText(/uploads it to the Dex Server when it starts/)).toBeTruthy();
    expect(screen.getByText(/--flow-rendering-dir PATH/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'How Dex Web finds Flow definitions' }).getAttribute('href')).toBe(FLOW_DEFINITION_SOURCES_URL);
    expect(requests).toEqual(['/api/flow-definition-types']);
  });

  it('names the directory in the empty state when one is configured', async () => {
    stubDesigns({ list: { directory: '/defs' }, definitions: {} });
    renderDesigns();
    expect(await screen.findByText(/add the JSON files to \/defs and refresh this page/)).toBeTruthy();
  });
});
