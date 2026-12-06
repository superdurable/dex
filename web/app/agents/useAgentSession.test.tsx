// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PayloadDecodeStore, type CodecEndpoint } from '@/lib/payloadCodec';
import { bytesToBase64, textToBase64 } from '@/lib/payloadEncryption';
import { useSessionReads } from '../work-queue/AgentInboxWorkspace';
import { useAgentSession } from './useAgentSession';

const codecState = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../payloadCodecContext', () => ({ usePayloadCodec: () => ({ store: codecState.store }) }));

const codec: CodecEndpoint = {
  endpoint: 'http://127.0.0.1:53124', includeCredentials: false, bearerToken: 'secret-token', source: 'local',
};
const envelope = (serial: number) => bytesToBase64(new Uint8Array([0x08, serial, 0x12, 0x02, 0x6b, 0x31]));
const marker = (serial: number) => ({ __dexEnvelope: { encoding: 'dex/1', payload: envelope(serial) } });
const jsonValue = (value: unknown) => ({ objValue: { encoding: 'json', payload: textToBase64(JSON.stringify(value)) } });

const plaintextMessage = 'Please refund order 42';
const interrupt = {
  interrupt_id: 'c1', kind: 'tool_approval', tool_call_id: 'c1', tool_name: 'issue_refund', arguments: '{}', created_at: 'x',
};
const plaintexts = new Map<string, unknown>([
  [envelope(1), jsonValue({ status: 'running_tools', turn_count: 1, active_turn_id: 'turn-1', accepts_turn_control: true })],
  [envelope(2), jsonValue({
    sequence: 1, turn_id: 'turn-1', role: 'user', text: plaintextMessage, tool_call_id: null, tool_name: null,
    tool_arguments: null, tool_output: null, framework_item: '{}', created_at: '2026-11-30T10:00:00Z',
  })],
  [envelope(3), jsonValue([interrupt])],
]);

/**
 * A codec store whose decode answers only after release() runs. started settles once a decode request is waiting;
 * the store version moves past 0 once its answer is stored.
 */
function slowCodecStore() {
  let release = () => {};
  let markStarted = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    markStarted();
    await gate;
    const body = JSON.parse(String(init?.body)) as { envelopes: string[] };
    return new Response(JSON.stringify({ values: body.envelopes.map((entry) => plaintexts.get(entry)) }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  });
  const store = new PayloadDecodeStore(codec, fetcher as typeof fetch);
  /** Lets the waiting decode answer, then waits until the store has kept that answer. */
  const finish = async () => {
    release();
    await waitFor(() => expect(store.getVersion()).toBeGreaterThan(0));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return { store, release, started, finish };
}

/** Serves summary and state for session-1; history reads fail, and summary fails while isDown is set. */
function stubDexWeb() {
  const server = { isDown: false };
  vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
    const path = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
    if (path.includes('/api/flows/summary')) {
      if (server.isDown) return new Response('{"error":"down"}', { status: 503 });
      return json({ flowId: 'session-1', runId: 'run-1', flowType: 'DemoAgent', flowStatus: 'Running', flowStatusCode: 1 });
    }
    if (path.includes('/api/flows/state')) {
      return json({
        attributes: [
          { key: 'AgentState', value: marker(1) },
          { key: 'AgentMessages/000000000001', value: marker(2) },
          { key: 'PendingInterrupts', value: marker(3) },
        ],
        activeStepExecutions: [],
        flowConfig: {},
      });
    }
    return new Response('{"error":"no history"}', { status: 500 });
  }));
  return server;
}

const messageTexts = (held: ReturnType<typeof useAgentSession>['held']) => (
  held.value?.view.items.map((item) => (item.kind === 'message' ? item.message.text : item.key)) ?? []
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.spyOn(console, 'warn').mockRestore();
});

describe('useAgentSession codec switches', () => {
  it('drops a slow decode of the old codec store and shows the new store locked', async () => {
    stubDexWeb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const slow = slowCodecStore();
    codecState.store = slow.store;
    const { result, rerender } = renderHook(() => useAgentSession('session-1', 0));
    await act(() => slow.started);

    codecState.store = new PayloadDecodeStore(null);
    rerender();
    await waitFor(() => expect(result.current.held.value?.view.items[0]).toMatchObject({ kind: 'missing', locked: {} }));
    await slow.finish();
    expect(messageTexts(result.current.held)).not.toContain(plaintextMessage);
    expect(result.current.held.value?.view.items[0]).toMatchObject({ kind: 'missing', locked: { problem: 'not_configured' } });
  });

  it('hides old plaintext at once and keeps it hidden when the read for the new store fails', async () => {
    const server = stubDexWeb();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fast = slowCodecStore();
    fast.release();
    codecState.store = fast.store;
    const { result, rerender } = renderHook(() => useAgentSession('session-1', 0));
    await waitFor(() => expect(messageTexts(result.current.held)).toContain(plaintextMessage));

    server.isDown = true;
    codecState.store = new PayloadDecodeStore(null);
    rerender();
    expect(result.current.held.value).toBeNull();
    await waitFor(() => expect(result.current.held.liveness).toBe('unreachable'));
    expect(result.current.held.value).toBeNull();
  });
});

describe('useAgentSession history from an older Dex Web server', () => {
  it('shows the upgrade error for an event ID above 2^53 and keeps the last good history and cursor', async () => {
    const server = { sendsUnsafeNumber: false };
    const historyStarts: string[] = [];
    const flowStart = '{"eventId":"1","eventTime":null,"type":"FlowStartedOrContinued","payload":{}}';
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const path = String(url);
      const json = (body: string) => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (path.includes('/api/flows/summary')) {
        return json('{"flowId":"session-1","runId":"run-1","flowType":"DemoAgent","flowStatus":"Running","flowStatusCode":1}');
      }
      if (path.includes('/api/flows/state')) return json('{"attributes":[],"activeStepExecutions":[],"flowConfig":{}}');
      if (path.includes('/api/flows/wait')) return json('{"eventAvailable":true,"availableInternalEventId":"1"}');
      const start = new URL(path, 'http://dex.test').searchParams.get('startInternalEventId') ?? '';
      historyStarts.push(start);
      if (start === '2' && server.sendsUnsafeNumber) {
        return json('{"events":[{"eventId":9007199254740993,"eventTime":null,"type":"StepExecuteCompleted","payload":{}}],'
          + '"nextPageToken":"","nextInternalEventId":9007199254740994}');
      }
      return json(start === '2'
        ? '{"events":[],"nextPageToken":"","nextInternalEventId":"2"}'
        : `{"events":[${flowStart}],"nextPageToken":"","nextInternalEventId":"2"}`);
    }));
    codecState.store = new PayloadDecodeStore(null);
    const { result, rerender } = renderHook(({ reloadKey }) => useAgentSession('session-1', reloadKey), {
      initialProps: { reloadKey: 0 },
    });
    await waitFor(() => expect(result.current.held.value?.hasHistory).toBe(true));

    server.sendsUnsafeNumber = true;
    historyStarts.length = 0;
    rerender({ reloadKey: 1 });
    await waitFor(() => expect(result.current.held.liveness).toBe('stale'));
    expect(result.current.held.reason).toMatch(/above 2\^53.*Upgrade the Dex Web server/);
    expect(result.current.held.value?.hasHistory).toBe(true);
    expect(result.current.held.value?.view.missing).not.toContain(
      'Flow history could not be read, so past calls show message text only',
    );

    server.sendsUnsafeNumber = false;
    rerender({ reloadKey: 2 });
    await waitFor(() => expect(result.current.held.liveness).toBe('ok'));
    expect(historyStarts).toEqual(['2', '2']);
  });
});

describe('agent inbox reads across codec switches', () => {
  it('drops a slow decode of the old codec store and shows the row locked', async () => {
    stubDexWeb();
    const slow = slowCodecStore();
    codecState.store = slow.store;
    const { result, rerender } = renderHook(() => useSessionReads(['session-1']));
    await act(() => slow.started);

    codecState.store = new PayloadDecodeStore(null);
    rerender();
    await waitFor(() => expect(result.current.held.get('session-1')?.read?.locked).toMatchObject({ keyId: 'k1' }));
    await slow.finish();
    expect(result.current.held.get('session-1')?.read).toMatchObject({
      interrupts: [], locked: { keyId: 'k1', problem: 'not_configured' },
    });
  });

  it('hides decrypted rows at once and keeps them hidden when the read for the new store fails', async () => {
    const server = stubDexWeb();
    const fast = slowCodecStore();
    fast.release();
    codecState.store = fast.store;
    const { result, rerender } = renderHook(() => useSessionReads(['session-1']));
    await waitFor(() => expect(result.current.held.get('session-1')?.read?.interrupts).toHaveLength(1));

    server.isDown = true;
    codecState.store = new PayloadDecodeStore(null);
    rerender();
    expect(result.current.held.get('session-1')).toBeUndefined();
    await waitFor(() => expect(result.current.held.get('session-1')?.error).toBeTruthy());
    expect(result.current.held.get('session-1')?.read).toBeNull();
  });
});
