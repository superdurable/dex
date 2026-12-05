// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readResponseJSON } from '@/lib/http';
import type { FlowDefinitionEntry, FlowDefinitionTypeList, FlowTypeDefinitions } from '@/lib/types';
import { webURL } from '@/lib/basePath';
import { flowDefinitionShapeProblem } from '../design/definitionLimits';

/** The most Flow type definition reads that the whole app sends at once. */
export const MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS = 6;

/** The answer for one Flow type at one storage revision; a revision's content never changes. */
interface RevisionDefinitions {
  revision: string;
  value: FlowTypeDefinitions;
}

/** The newest answer for each Flow type that has a storage revision, reused while the revision holds. */
const definitionsByRevision = new Map<string, RevisionDefinitions>();
/** The read in flight for each Flow type and storage revision, shared by every caller that asks for it. */
const inFlightRevisionReads = new Map<string, Promise<FlowTypeDefinitions | null>>();
/** The last answer for each Flow type, revalidated by its revision so an unchanged graph is not sent again. */
const cachedDefinitions = new Map<string, FlowTypeDefinitions>();
/** The ETag of each cached answer; it also changes when only the storage revision changes. */
const cachedETags = new Map<string, string>();
/** The newest request for each Flow type; an older answer never replaces a newer one in the cache. */
const latestRequests = new Map<string, number>();
let requestCount = 0;

/** Starts at most MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS reads and queues the rest in order. */
class FlowTypeDefinitionReadLimiter {
  private activeReads = 0;
  private readonly waitingReads: (() => void)[] = [];

  async run<T>(read: () => Promise<T>): Promise<T> {
    if (this.activeReads >= MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS) {
      await new Promise<void>((resolve) => { this.waitingReads.push(resolve); });
    } else {
      this.activeReads += 1;
    }
    try {
      return await read();
    } finally {
      // A waiting read takes over this slot, so the count stays the same.
      const next = this.waitingReads.shift();
      if (next) next();
      else this.activeReads -= 1;
    }
  }
}

let readLimiter = new FlowTypeDefinitionReadLimiter();

/** How to read one Flow type's definitions. */
export interface FlowTypeDefinitionsReadOptions {
  /** The storage revision GET /api/flow-definition-types listed; an empty one is always read again. */
  revision?: string;
  /** Stops waiting for the answer; a read that other callers share keeps going for them. */
  signal?: AbortSignal;
}

/** The URL of one Flow type's definitions; a query parameter, because browsers rewrite "." path segments. */
export function flowTypeDefinitionsURL(flowType: string, revision = ''): string {
  const query = new URLSearchParams({ flowType });
  if (revision !== '') query.set('revision', revision);
  return webURL(`/api/flow-definitions/by-type?${query}`);
}

/** Reads every Flow type with a definition and its storage revision; it reads no definition. */
export async function fetchFlowDefinitionTypeList(signal?: AbortSignal): Promise<FlowDefinitionTypeList> {
  const response = await fetch(webURL('/api/flow-definition-types'), { cache: 'no-store', signal });
  return readResponseJSON<FlowDefinitionTypeList>(response);
}

/**
 * Reads every definition of one Flow type, or null when no definition declares it.
 *
 * A cached answer is sent back as If-None-Match, and the server answers 304 while the revision holds.
 * When a newer request for the Flow type started meanwhile, this answer is returned but not cached.
 *
 * A held storage revision returns without a request; concurrent reads of one revision share one.
 */
export function fetchFlowTypeDefinitions(
  flowType: string,
  options: FlowTypeDefinitionsReadOptions = {},
): Promise<FlowTypeDefinitions | null> {
  const { revision = '', signal } = options;
  if (revision === '') return readLimiter.run(() => requestFlowTypeDefinitions(flowType, '', signal));
  const held = definitionsByRevision.get(flowType);
  if (held?.revision === revision) return Promise.resolve(held.value);
  const readKey = `${flowType}\n${revision}`;
  let read = inFlightRevisionReads.get(readKey);
  if (!read) {
    read = readLimiter.run(() => requestFlowTypeDefinitions(flowType, revision, undefined));
    inFlightRevisionReads.set(readKey, read);
    const forget = () => {
      if (inFlightRevisionReads.get(readKey) === read) inFlightRevisionReads.delete(readKey);
    };
    read.then(forget, forget);
  }
  return signal ? stopWaitingOnAbort(read, signal) : read;
}

/** The shared read, or an AbortError for this caller alone once its signal aborts. */
function stopWaitingOnAbort<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function requestFlowTypeDefinitions(
  flowType: string,
  revision: string,
  signal: AbortSignal | undefined,
): Promise<FlowTypeDefinitions | null> {
  signal?.throwIfAborted();
  requestCount += 1;
  const request = requestCount;
  latestRequests.set(flowType, request);
  const cached = cachedDefinitions.get(flowType);
  const response = await fetch(flowTypeDefinitionsURL(flowType, revision), {
    cache: 'no-store',
    headers: cached ? { 'If-None-Match': cachedETags.get(flowType) ?? JSON.stringify(cached.definitionRevision) } : {},
    signal,
  });
  const isLatest = () => latestRequests.get(flowType) === request;
  if (response.status === 304 && cached) {
    if (isLatest()) holdRevision(flowType, cached);
    return cached;
  }
  if (response.status === 404) {
    if (isLatest()) {
      cachedDefinitions.delete(flowType);
      cachedETags.delete(flowType);
      definitionsByRevision.delete(flowType);
    }
    return null;
  }
  const etag = response.headers.get('ETag');
  const value = await readResponseJSON<FlowTypeDefinitions>(response);
  if (isLatest()) {
    cachedDefinitions.set(flowType, value);
    if (etag) cachedETags.set(flowType, etag);
    else cachedETags.delete(flowType);
    holdRevision(flowType, value);
  }
  return value;
}

/** Keeps an answer under the storage revision the server reported for it; an empty revision is not kept. */
function holdRevision(flowType: string, value: FlowTypeDefinitions) {
  const revision = value.revision ?? '';
  if (revision === '') definitionsByRevision.delete(flowType);
  else definitionsByRevision.set(flowType, { revision, value });
}

/** Forgets every cached answer and queued read; tests call it so one test's server cannot answer another's. */
export function clearFlowTypeDefinitionCache() {
  definitionsByRevision.clear();
  inFlightRevisionReads.clear();
  cachedDefinitions.clear();
  cachedETags.clear();
  latestRequests.clear();
  readLimiter = new FlowTypeDefinitionReadLimiter();
}

/** The definitions Dex Web accepted and the browser can read, which are the ones with a graph to draw. */
export function drawableDefinitions(value: FlowTypeDefinitions | null | undefined): FlowDefinitionEntry[] {
  return (value?.definitions ?? []).filter(
    (definition): definition is FlowDefinitionEntry => definition.graph !== undefined && !definition.error
      && flowDefinitionShapeProblem(definition.graph) === null,
  );
}
