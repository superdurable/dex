// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useServerReachability } from './useServerReachability';

const probeCount = () => vi.mocked(fetch).mock.calls.filter(([input]) => input === '/readyz').length;

const advance = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useServerReachability', () => {
  it('fails a hung probe after its timeout so the next probe sends a new request', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    const { result } = renderHook(() => useServerReachability('/v1/flows'));
    await advance(0);
    expect(probeCount()).toBe(1);
    expect(result.current.state).toBe('checking');

    await advance(10_000);
    expect(result.current).toMatchObject({ state: 'unreachable', lastError: 'The readiness probe timed out' });

    await advance(20_000);
    expect(probeCount()).toBe(2);
  });

  it('probes at once on a route change without moving the 30-second timer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('ok')));
    const { result, rerender } = renderHook(({ pathname }) => useServerReachability(pathname), {
      initialProps: { pathname: '/v1/flows' },
    });
    await advance(0);
    expect(probeCount()).toBe(1);
    expect(result.current.state).toBe('reachable');

    await advance(20_000);
    rerender({ pathname: '/v1/flows/a' });
    await advance(0);
    expect(probeCount()).toBe(2);

    await advance(10_000);
    expect(probeCount()).toBe(3);
    await advance(29_999);
    expect(probeCount()).toBe(3);
    await advance(1);
    expect(probeCount()).toBe(4);
  });
});
