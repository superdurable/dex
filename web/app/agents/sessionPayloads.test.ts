// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { PayloadDecodeStore, type CodecEndpoint } from '@/lib/payloadCodec';
import { bytesToBase64, escapeApplicationJSON, textToBase64 } from '@/lib/payloadEncryption';
import type { ActiveStepExecution, FlowHistoryEvent, KeyValue } from '@/lib/types';
import { messagesOfChunks, readSession } from './sessionModel';
import {
  decryptedAttributeKeys,
  decryptedAttributeValue,
  decryptedAttributes,
  hydrateSessionValueJSON,
  lockedSessionValueOf,
  withDecryptedValueJSON,
} from './sessionPayloads';

const codec: CodecEndpoint = {
  endpoint: 'http://127.0.0.1:53124', includeCredentials: false, bearerToken: 'secret-token', source: 'local',
};
const flow = { flowId: 'session-1', flowType: 'DemoAgent' };

/** A distinct envelope that names key k1 in clear, as a dex/1 envelope does. */
function envelope(serial: number): string {
  return bytesToBase64(new Uint8Array([0x08, serial, 0x12, 0x02, 0x6b, 0x31]));
}

const marker = (serial: number) => ({ __dexEnvelope: { encoding: 'dex/1', payload: envelope(serial) } });
const jsonValue = (value: unknown) => ({ objValue: { encoding: 'json', payload: textToBase64(JSON.stringify(value)) } });
const blobReference = (id: string, kind = 'object') => ({ __dexBlobReference: { id, kind } });

const messageRecord = (sequence: number, role: string, text: string) => ({
  sequence, turn_id: 'turn-1', role, text, tool_call_id: null, tool_name: null,
  tool_arguments: null, tool_output: null, framework_item: '{}', created_at: '2026-11-30T10:00:00Z',
});
const stateRecord = { status: 'running_tools', turn_count: 1, active_turn_id: 'turn-1', accepts_turn_control: true };
const callRecord = {
  tool_call_id: 'c1', turn_id: 'turn-1', tool_name: 'issue_refund', arguments: '{"order_id":"42"}',
  effect: 'non_idempotent_write', requires_approval: true, status: 'succeeded', output: 'refunded', error: null,
  rejection_message: null, deferral_order: 0,
};

/** Plaintext Value JSON for each envelope serial, as the codec server returns it. */
const plaintexts = new Map<string, unknown>([
  [envelope(1), jsonValue(stateRecord)],
  [envelope(2), jsonValue(messageRecord(1, 'user', 'Please refund order 42'))],
  [envelope(3), jsonValue(callRecord)],
  [envelope(4), { stringValue: 'c2' }],
  [envelope(5), jsonValue({ model: 'gpt-5-mini', temperature: 0 })],
  [envelope(6), jsonValue({ messages: [messageRecord(0, 'user', 'An archived question')] })],
]);

function codecFetcher(delay?: Promise<void>) {
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    await delay;
    const body = JSON.parse(String(init?.body)) as { envelopes: string[] };
    const values = body.envelopes.map((entry) => plaintexts.get(entry));
    return new Response(JSON.stringify({ values }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
}

const callRequest = (sequence: number, id: string) => ({
  key: `AgentMessages/00000000000${sequence}`,
  value: { ...messageRecord(sequence, 'assistant', ''), text: null, tool_call_id: id, tool_name: 'issue_refund', tool_arguments: '{}' },
});

const attributes: KeyValue[] = [
  { key: 'AgentState', value: marker(1) },
  { key: 'AgentMessages/000000000001', value: marker(2) },
];
/** Plaintext requests for c1, whose record is only in history, and c2, whose Step input names it. */
const plaintextCalls: KeyValue[] = [
  callRequest(2, 'c1'),
  callRequest(3, 'c2'),
  { key: 'AgentToolCalls/c2', value: { ...callRecord, tool_call_id: 'c2', status: 'approved', output: null } },
];
const historyEvent = (value: unknown) => ({
  eventId: 7,
  type: 'StepExecuteCompleted',
  payload: {
    context: { stepExecutionId: 'CallSingleAttemptTool-1' },
    output: { upsertAttributes: [{ key: 'AgentToolCalls/c1', value }] },
  },
}) as unknown as FlowHistoryEvent;
const activeStep = (stepInput: unknown) => ({
  stepExecutionId: 'CallSingleAttemptTool-2', fromStepExecutionId: 'RunModel-1', stepType: 'CallSingleAttemptTool',
  phase: 'Active', movement: { stepInput, stepOptions: {} }, stepExecutionLocals: [], timers: [],
}) as unknown as ActiveStepExecution;

/** Decrypts as useAgentSession does: every tree at once, so they join one codec batch. */
async function decryptedRead(
  store: PayloadDecodeStore,
  events: FlowHistoryEvent[] = [historyEvent(marker(3))],
  activeSteps: ActiveStepExecution[] = [activeStep(marker(4))],
  stored: KeyValue[] = attributes,
) {
  const [decryptedAttributeValues, decryptedSteps, decryptedEvents] = await Promise.all([
    store.decryptTree(flow, [...stored, ...plaintextCalls]),
    store.decryptTree(flow, activeSteps),
    store.decryptTree(flow, events),
  ]);
  return readSession({
    attributes: decryptedAttributes(decryptedAttributeValues),
    activeSteps: withDecryptedValueJSON(decryptedSteps),
    events: withDecryptedValueJSON(decryptedEvents),
    decryptedKeys: decryptedAttributeKeys(decryptedAttributeValues),
  });
}

function callsOf(view: ReturnType<typeof readSession>) {
  return view.items.flatMap((item) => (item.kind === 'tool' ? [item.call] : []));
}

/** Answers /api/blobs/load as Dex Web does: application JSON for plaintext, the envelope marker for ciphertext. */
function stubBlobLoad(values: Record<string, unknown>) {
  const load = vi.fn(async () => new Response(JSON.stringify({ values }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  }));
  vi.stubGlobal('fetch', load);
  return load;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('session payload decryption', () => {
  it('reads decrypted Attributes, history Values, and Step inputs like plaintext ones', async () => {
    const fetcher = codecFetcher();
    const view = await decryptedRead(new PayloadDecodeStore(codec, fetcher as typeof fetch));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(view.encrypted).toEqual([]);
    expect(view.missing).toEqual([]);
    expect(view.state?.status).toBe('running_tools');
    expect(view.items.map((item) => (item.kind === 'message' ? item.message.text : item.key)))
      .toEqual(['Please refund order 42', 'tool:c1', 'tool:c2']);
    const calls = callsOf(view);
    expect(calls[0]).toMatchObject({ source: 'history', state: 'done', output: 'refunded', effect: 'non_idempotent_write' });
    expect(calls[1]).toMatchObject({ source: 'live', stepType: 'CallSingleAttemptTool' });
  });

  it('shows each value locked with its key ID when no codec endpoint is set', async () => {
    const view = await decryptedRead(new PayloadDecodeStore(null));
    expect(view.state).toBeNull();
    expect(view.encrypted.map((value) => [value.name, value.keyId, value.problem])).toEqual([
      ['AgentState', 'k1', 'not_configured'],
      ['AgentMessages/000000000001', 'k1', 'not_configured'],
      ['AgentToolCalls/c1 in Flow history', 'k1', 'not_configured'],
      ['Step input of CallSingleAttemptTool-2', 'k1', 'not_configured'],
    ]);
    expect(view.items[0]).toEqual({
      kind: 'missing',
      key: 'AgentMessages/000000000001',
      label: 'Message 1: Encrypted (key id: k1)',
      locked: { keyId: 'k1', problem: 'not_configured' },
    });
    // Locked history and Step inputs leave plaintext calls with what their message text and record keep.
    expect(callsOf(view).map((call) => [call.toolCallId, call.source, call.stepType])).toEqual([
      ['c1', 'messages', undefined],
      ['c2', 'live', undefined],
    ]);
    expect(view.missing).toEqual([]);
  });

  it('keeps a failed decode locked with the codec reason', async () => {
    const failing = vi.fn(async () => new Response(
      JSON.stringify({ error: { category: 'unknown_key', message: 'no key k1', index: 0 } }),
      { status: 422, headers: { 'Content-Type': 'application/json' } },
    ));
    const store = new PayloadDecodeStore(codec, failing as typeof fetch);
    const [stateValue] = decryptedAttributes(await store.decryptTree(flow, attributes.slice(0, 1)));
    expect(lockedSessionValueOf(stateValue.value)).toEqual({ keyId: 'k1', problem: 'unknown_key' });
  });

  it('leaves plaintext sessions unchanged', async () => {
    const fetcher = codecFetcher();
    const store = new PayloadDecodeStore(codec, fetcher as typeof fetch);
    const plain: KeyValue[] = [{ key: 'AgentState', value: stateRecord }];
    const decrypted = decryptedAttributes(await store.decryptTree(flow, plain));
    expect(decrypted[0]).toBe(plain[0]);
    expect(fetcher).not.toHaveBeenCalled();
    expect(readSession({ attributes: decrypted, activeSteps: [], events: [] }).sessionSettingsAccess).toBe('absent');
  });
});

describe('blob-referenced history and Step input Values', () => {
  it('loads a plaintext history record from its blob and keeps its approval result and effect', async () => {
    const approved = { ...callRecord, status: 'succeeded', requires_approval: true, __dexTrace: 1 };
    const load = stubBlobLoad({
      'object:b-call': escapeApplicationJSON(approved),
      'string:b-input': 'c2',
    });
    const hydrated = await hydrateSessionValueJSON(
      flow.flowId,
      [historyEvent(blobReference('b-call'))],
      [activeStep(blobReference('b-input', 'string'))],
      new Map(),
    );
    expect(load).toHaveBeenCalledTimes(1);
    const view = readSession({
      attributes: plaintextCalls, activeSteps: hydrated.activeSteps, events: hydrated.events,
    });
    const [historyCall, liveCall] = callsOf(view);
    expect(historyCall).toMatchObject({
      source: 'history', state: 'done', output: 'refunded', effect: 'non_idempotent_write', requiresApproval: true,
    });
    expect(liveCall).toMatchObject({ source: 'live', stepType: 'CallSingleAttemptTool' });
  });

  it('reports a history record blob that did not load instead of dropping it', async () => {
    stubBlobLoad({});
    const hydrated = await hydrateSessionValueJSON(flow.flowId, [historyEvent(blobReference('b-gone'))], [], new Map());
    const view = readSession({ attributes: [callRequest(2, 'c1')], activeSteps: [], events: hydrated.events });
    expect(callsOf(view)[0]).toMatchObject({ source: 'messages' });
    expect(view.missing).toContain('AgentToolCalls/c1 in Flow history could not be loaded');
  });

  it('decrypts an encrypted record that a blob holds', async () => {
    stubBlobLoad({ 'object:b-call': marker(3), 'object:b-input': marker(4) });
    const hydrated = await hydrateSessionValueJSON(
      flow.flowId,
      [historyEvent(blobReference('b-call'))],
      [activeStep(blobReference('b-input'))],
      new Map(),
    );
    const view = await decryptedRead(
      new PayloadDecodeStore(codec, codecFetcher() as typeof fetch),
      hydrated.events,
      hydrated.activeSteps,
    );
    expect(callsOf(view).map((call) => [call.toolCallId, call.source, call.stepType ?? null])).toEqual([
      ['c1', 'history', null],
      ['c2', 'live', 'CallSingleAttemptTool'],
    ]);
  });
});

describe('the latest history write of a tool record', () => {
  const writes = (...values: unknown[]) => values.map((value, index) => ({
    ...historyEvent(value), eventId: BigInt(7 + index),
  }) as FlowHistoryEvent);
  const awaiting = jsonValue({ ...callRecord, status: 'awaiting_approval', output: null });

  it('hides an older readable record when the latest write is locked', () => {
    const view = readSession({
      attributes: [callRequest(2, 'c1')],
      activeSteps: [],
      events: writes(awaiting, { __dexEncryptedValue: { keyId: 'k2', problem: 'unknown_key' } }),
    });
    expect(callsOf(view)[0]).toMatchObject({ toolCallId: 'c1', source: 'messages' });
    expect(view.encrypted).toEqual([{ name: 'AgentToolCalls/c1 in Flow history', keyId: 'k2', problem: 'unknown_key' }]);
  });

  it('hides an older readable record when the latest write did not load, and says so', () => {
    const view = readSession({
      attributes: [callRequest(2, 'c1')],
      activeSteps: [activeStep({ __dexStoredValueUnavailable: true })],
      events: writes(awaiting, { __dexStoredValueUnavailable: true }),
    });
    expect(callsOf(view)[0]).toMatchObject({ toolCallId: 'c1', source: 'messages' });
    expect(view.missing).toEqual(expect.arrayContaining([
      'AgentToolCalls/c1 in Flow history could not be loaded',
      'Step input of CallSingleAttemptTool-2 could not be loaded',
    ]));
  });

  it('keeps the last record when a turn end removes it', () => {
    for (const removal of [undefined, { nullValue: 'NULL_VALUE' }]) {
      const view = readSession({ attributes: [callRequest(2, 'c1')], activeSteps: [], events: writes(jsonValue(callRecord), removal) });
      expect(callsOf(view)[0]).toMatchObject({ source: 'history', state: 'done', effect: 'non_idempotent_write' });
    }
  });

  it('uses the latest readable write', () => {
    const view = readSession({
      attributes: [callRequest(2, 'c1')],
      activeSteps: [],
      events: writes({ __dexEncryptedValue: { keyId: 'k2', problem: 'unknown_key' } }, jsonValue(callRecord)),
    });
    expect(callsOf(view)[0]).toMatchObject({ source: 'history', state: 'done' });
    expect(view.encrypted).toEqual([]);
  });
});

describe('locked and decrypted session values', () => {
  it('marks decrypted settings read-only and locked settings locked', async () => {
    const stored = [{ key: 'SessionSettings', value: marker(5) }];
    const decrypted = await decryptedRead(new PayloadDecodeStore(codec, codecFetcher() as typeof fetch), [], [], stored);
    expect(decrypted.sessionSettings).toEqual({ model: 'gpt-5-mini', temperature: 0 });
    expect(decrypted.sessionSettingsAccess).toBe('decrypted');
    const locked = await decryptedRead(new PayloadDecodeStore(null), [], [], stored);
    expect(locked.sessionSettings).toBeNull();
    expect(locked.sessionSettingsAccess).toBe('locked');
    const plaintext = readSession({
      attributes: [{ key: 'SessionSettings', value: { model: 'x' } }], activeSteps: [], events: [],
    });
    expect(plaintext.sessionSettingsAccess).toBe('plaintext');
    const unavailable = readSession({
      attributes: [{ key: 'SessionSettings', value: { __dexStoredValueUnavailable: true } }], activeSteps: [], events: [],
    });
    expect(unavailable.sessionSettingsAccess).toBe('unavailable');
  });

  it('keeps a call waiting, not deciding, when PendingInterrupts is locked', () => {
    const view = readSession({
      attributes: [
        callRequest(2, 'c1'),
        { key: 'AgentToolCalls/c1', value: { ...callRecord, status: 'awaiting_approval', output: null } },
        { key: 'PendingInterrupts', value: { __dexEncryptedValue: { keyId: 'k1', problem: 'not_configured' } } },
      ],
      activeSteps: [],
      events: [],
    });
    expect(view.pendingInterrupts).toBeNull();
    expect(callsOf(view)[0].state).toBe('awaiting_approval');
    expect(view.waitingCalls).toEqual([]);
    expect(view.encrypted.map((value) => value.name)).toEqual(['PendingInterrupts']);
  });

  it('decrypts an archived message chunk', async () => {
    const store = new PayloadDecodeStore(codec, codecFetcher() as typeof fetch);
    const chunks = await store.decryptTree(flow, [marker(6)], { textReadPoints: false });
    const read = messagesOfChunks(chunks.map(decryptedAttributeValue));
    expect(read.messages.map((message) => message.text)).toEqual(['An archived question']);
    expect(read.locked).toEqual([]);
    const locked = messagesOfChunks((await new PayloadDecodeStore(null).decryptTree(flow, [marker(6)])).map(decryptedAttributeValue));
    expect(locked).toMatchObject({ messages: [], locked: [{ keyId: 'k1', problem: 'not_configured' }] });
  });
});
