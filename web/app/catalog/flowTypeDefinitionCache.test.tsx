// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearFlowTypeDefinitionCache,
  fetchFlowTypeDefinitions,
  MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS,
} from './flowTypeDefinitionCache';
import { useFlowTypeV2Contracts, WebCatalogProvider } from './WebCatalogProvider';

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
function stubDexWeb(revisions: Record<string, string>) {
  const requests: URL[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, 'http://dex.test');
    requests.push(url);
    if (url.pathname === '/api/flow-definition-types') {
      return json({
        configured: true,
        operatorAPI: true,
        flowTypes: Object.entries(revisions).map(([flowType, revision]) => ({ flowType, source: 'uploaded', revision })),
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
  return { definitionReads, deprecatedReads };
}

function ContractsProbe() {
  const { contracts } = useFlowTypeV2Contracts();
  if (!contracts.isSettled) return <output aria-label="contracts">loading</output>;
  return (
    <>
      <output aria-label="contracts">{contracts.flows.map((entry) => entry.definitionRevision).join(' ')}</output>
      <output aria-label="failures">{contracts.failures.map((failure) => `${failure.flowType}: ${failure.error}`).join(' ')}</output>
    </>
  );
}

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

describe('Flow definition reads in flight', () => {
  /** A fetch whose answers the test releases; it tracks how many requests are open at once. */
  function heldFetch() {
    const pending: (() => void)[] = [];
    let openRequests = 0;
    let mostOpenRequests = 0;
    const fetchMock = vi.fn((input: string) => {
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
    return { pending, fetchMock, mostOpenRequests: () => mostOpenRequests };
  }

  it(`never has more than ${MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS} requests open across callers`, async () => {
    const held = heldFetch();
    const reads = Array.from({ length: 20 }, (_, index) => fetchFlowTypeDefinitions(`Flow${index}`, { revision: 's1' }));
    reads.push(fetchFlowTypeDefinitions('Unrevisioned'));
    await waitFor(() => expect(held.pending).toHaveLength(MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS));
    while (held.pending.length > 0) {
      held.pending.shift()!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all(reads);
    expect(held.fetchMock).toHaveBeenCalledTimes(21);
    expect(held.mostOpenRequests()).toBe(MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS);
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
