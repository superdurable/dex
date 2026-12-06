// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hydrateBlobs } from '@/lib/blobs';
import { UnsafeHistoryEventIdError } from '@/lib/historyEventId';
import { readResponseJSON } from '@/lib/http';
import { positiveRunAttempt } from '@/lib/timeTravel';
import type { ActiveStepExecution, FlowState, FlowSummary, KeyValue } from '@/lib/types';
import {
  loadRecentRunHistory,
  recentRunEvents,
  type RecentRunHistory,
} from './recentRunHistory';
import { absorb, nothingHeld, readFailureReason, type Held, type ReadOutcome } from '../work-queue/liveness';
import { messagesOfChunks, readSession, type SessionView } from './sessionModel';
import { SESSION_ATTRIBUTE, attributeMapInstance, type AgentMessageRecord } from './sessionSchema';
import { webURL } from '@/lib/basePath';
import type { PayloadDecodeStore } from '@/lib/payloadCodec';
import { usePayloadCodec } from '../payloadCodecContext';
import {
  decryptedAttributeKeys,
  decryptedAttributeValue,
  decryptedAttributes,
  hydrateSessionValueJSON,
  withDecryptedValueJSON,
} from './sessionPayloads';

export interface LoadedAgentSession {
  summary: FlowSummary;
  view: SessionView;
  activeSteps: ActiveStepExecution[];
  /** False when Flow history could not be read; past calls then show message text only. */
  hasHistory: boolean;
  unreadableChunks: number;
  readAt: number;
  /** Orders reads by when they started; a read started later has a larger number. */
  readSequence: number;
  /** The run's task queue from its Flow config; '' for the default task queue. */
  taskQueue: string;
}

let latestSessionReadSequence = 0;

/** The sequence number of the latest session read started in this page; reads started later get larger ones. */
export function sessionReadSequence(): number {
  return latestSessionReadSequence;
}

/**
 * Reads one session without calling a session RPC, so it works while Workers are down.
 *
 * Encrypted values decrypt in this browser through the codec endpoint, and the session reads again when the endpoint
 * changes. Values it cannot decrypt show locked.
 */
export function useAgentSession(flowId: string, reloadKey: number | bigint) {
  const { store } = usePayloadCodec();
  const [slot, setSlot] = useState<HeldSessionSlot>(() => ({ flowId, store, held: nothingHeld() }));
  const [includeChunks, setIncludeChunks] = useState(false);
  const [manualKey, setManualKey] = useState(0);
  const blobCache = useRef(new Map<string, unknown>());
  const history = useRef<RecentRunHistory | undefined>(undefined);
  // A read for another session or codec store is never shown, so plaintext hides at once.
  const isCurrentSlot = slot.flowId === flowId && slot.store === store;
  const emptyHeld = useMemo(() => nothingHeld<LoadedAgentSession>(), [flowId, store]);
  const held = isCurrentSlot ? slot.held : emptyHeld;

  useEffect(() => {
    setIncludeChunks(false);
    blobCache.current = new Map();
    history.current = undefined;
  }, [flowId]);

  useEffect(() => {
    if (!flowId) return undefined;
    const controller = new AbortController();
    const absorbRead = (read: ReadOutcome<LoadedAgentSession>) => {
      if (controller.signal.aborted) return;
      setSlot((prior) => {
        const priorHeld = prior.flowId === flowId && prior.store === store ? prior.held : nothingHeld<LoadedAgentSession>();
        return { flowId, store, held: absorb(priorHeld, read) };
      });
    };
    void loadAgentSession(flowId, includeChunks, blobCache.current, history.current, store, controller.signal)
      .then(({ loaded, recentHistory }) => {
        if (controller.signal.aborted) return;
        history.current = recentHistory;
        absorbRead({ state: 'ok', value: loaded });
      })
      .catch((error: unknown) => absorbRead({ state: 'unreachable', reason: readFailureReason(error) }));
    return () => controller.abort();
  }, [flowId, includeChunks, reloadKey, manualKey, store]);

  const reload = useCallback(() => setManualKey((key) => key + 1), []);
  const loadEarlierMessages = useCallback(() => setIncludeChunks(true), []);
  return { held, reload, includeChunks, loadEarlierMessages };
}

/** The last read, kept with the session and codec store it was read for. */
interface HeldSessionSlot {
  flowId: string;
  store: PayloadDecodeStore;
  held: Held<LoadedAgentSession>;
}

async function loadAgentSession(
  flowId: string,
  includeChunks: boolean,
  blobCache: Map<string, unknown>,
  previousHistory: RecentRunHistory | undefined,
  payloadStore: PayloadDecodeStore,
  signal: AbortSignal,
): Promise<{ loaded: LoadedAgentSession; recentHistory: RecentRunHistory | undefined }> {
  latestSessionReadSequence += 1;
  const readSequence = latestSessionReadSequence;
  const summary = await readResponseJSON<FlowSummary>(
    await fetch(webURL(`/api/flows/summary?flowId=${encodeURIComponent(flowId)}`), { cache: 'no-store', signal }),
  );
  const state = await readResponseJSON<FlowState>(
    await fetch(
      webURL(`/api/flows/state?flowId=${encodeURIComponent(flowId)}&runId=${encodeURIComponent(summary.runId)}`),
      { cache: 'no-store', signal },
    ),
  );
  let recentHistory: RecentRunHistory | undefined;
  try {
    recentHistory = await loadRecentRunHistory(
      flowId,
      summary.runId,
      positiveRunAttempt(summary.runAttempt),
      previousHistory,
    );
  } catch (error) {
    // An unreadable event ID fails the whole read, so the last good history and its cursor stay.
    if (signal.aborted || error instanceof UnsafeHistoryEventIdError) throw error;
    recentHistory = undefined;
  }

  const isChunk = (entry: KeyValue) => attributeMapInstance(entry.key, SESSION_ATTRIBUTE.messageChunks) !== null;
  const read = state.attributes.filter((entry) => !isChunk(entry));
  const hydrated = await hydrateBlobs(flowId, read, blobCache, signal);
  const hydratedChunks = includeChunks
    ? await hydrateBlobs(flowId, state.attributes.filter(isChunk).map((entry) => entry.value), blobCache, signal)
    : null;
  const sessionValues = await hydrateSessionValueJSON(
    flowId,
    recentHistory ? recentRunEvents(recentHistory) : [],
    state.activeStepExecutions,
    blobCache,
    signal,
  );
  // The caches keep stored values; each read decrypts a copy, so a later codec endpoint unlocks them.
  // Requests made together join one codec batch.
  const payloadFlow = { flowId, flowType: summary.flowType };
  const [decryptedSteps, decryptedEvents, decryptedRead, decryptedChunks] = await Promise.all([
    payloadStore.decryptTree(payloadFlow, sessionValues.activeSteps),
    payloadStore.decryptTree(payloadFlow, sessionValues.events),
    payloadStore.decryptTree(payloadFlow, hydrated.value),
    // A chunk value is application data, so only its encrypted Values decode.
    payloadStore.decryptTree(payloadFlow, hydratedChunks?.value ?? [], { textReadPoints: false }),
  ]);
  const activeSteps = withDecryptedValueJSON(decryptedSteps);
  const attributes = decryptedAttributes(decryptedRead);
  let chunkMessages: AgentMessageRecord[] = [];
  let unreadableChunks = 0;
  let lockedChunks: ReturnType<typeof messagesOfChunks>['locked'] = [];
  if (hydratedChunks) {
    ({ messages: chunkMessages, unreadable: unreadableChunks, locked: lockedChunks } = messagesOfChunks(
      decryptedChunks.map(decryptedAttributeValue),
    ));
  }
  const view = readSession({
    attributes: [...attributes, ...state.attributes.filter(isChunk)],
    activeSteps,
    events: withDecryptedValueJSON(decryptedEvents),
    chunkMessages,
    decryptedKeys: decryptedAttributeKeys(decryptedRead),
  });
  view.encrypted.push(...lockedChunks.map((locked) => ({ name: SESSION_ATTRIBUTE.messageChunks, ...locked })));
  if (!recentHistory) view.missing.push('Flow history could not be read, so past calls show message text only');
  return {
    loaded: {
      summary,
      view,
      activeSteps,
      hasHistory: recentHistory !== undefined,
      unreadableChunks,
      readAt: Date.now(),
      readSequence,
      taskQueue: taskQueueOf(state),
    },
    recentHistory,
  };
}

function taskQueueOf(state: FlowState): string {
  const workerTarget = state.flowConfig?.workerTarget as Record<string, unknown> | undefined;
  return typeof workerTarget?.taskQueue === 'string' ? workerTarget.taskQueue : '';
}
