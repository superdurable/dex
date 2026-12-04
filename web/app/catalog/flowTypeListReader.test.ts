// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowTypeListReader, type FlowTypeListReadResult } from './flowTypeListReader';

const listOf = (flowType: string) => JSON.stringify({ configured: true, operatorAPI: true, flowTypes: [{ flowType, source: 'directory' }] });

/** A response whose body arrives only when the test sends it, and which ignores aborts. */
function heldBodyResponse() {
  let sendBody: (text: string) => void = () => undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      sendBody = (text) => {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      };
    },
  });
  return { response: new Response(body, { status: 200 }), sendBody: (text: string) => sendBody(text) };
}

const flowTypesOf = (result: FlowTypeListReadResult | undefined) => (
  result && 'list' in result ? result.list.flowTypes.map((item) => item.flowType) : result
);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('FlowTypeListReader', () => {
  it('fails a read whose body hangs, runs the queued read, and drops the late body', async () => {
    const hung = heldBodyResponse();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(hung.response)
      .mockResolvedValueOnce(new Response(listOf('NewFlow')));
    vi.stubGlobal('fetch', fetchMock);
    const results: FlowTypeListReadResult[] = [];
    const reader = new FlowTypeListReader((result) => results.push(result));

    reader.requestRead();
    reader.requestRead();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(results).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(results[0]).toMatchObject({ error: { message: 'Reading the Flow type list timed out' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[0][1] as RequestInit).signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(flowTypesOf(results[1])).toEqual(['NewFlow']);

    hung.sendBody(listOf('OldFlow'));
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toHaveLength(2);
    reader.stop();
  });
});
