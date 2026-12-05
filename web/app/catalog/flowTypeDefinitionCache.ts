// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { DexAPIError, readResponseJSON } from '@/lib/http';
import type { FlowDefinitionEntry, FlowDefinitionTypeList, FlowTypeDefinitions } from '@/lib/types';
import { webURL } from '@/lib/basePath';
import { flowDefinitionShapeProblem } from '../design/definitionLimits';

/** The most Flow type definition reads that the whole app sends at once. */
export const MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS = 6;

/** The most Flow types whose answers the browser keeps; the least recently answered is forgotten first. */
export const MAX_CACHED_FLOW_TYPES = 200;

/** The error code of Dex Web's 404 when no definition declares the Flow type. */
const FLOW_DEFINITION_NOT_FOUND = 'FLOW_DEFINITION_NOT_FOUND';

/** The answer for one Flow type at one storage revision; a revision's content never changes. */
interface RevisionDefinitions {
  revision: string;
  value: FlowTypeDefinitions;
}

/** The newest answer for each Flow type that has a storage revision, reused while the revision holds. */
const definitionsByRevision = new Map<string, RevisionDefinitions>();
/** One read in flight; it stops when its last caller with a signal leaves. */
interface SharedDefinitionsRead {
  promise: Promise<FlowTypeDefinitions | null>;
  controller: AbortController;
  /** The key in inFlightRevisionReads; null for an empty revision, which is never shared. */
  readKey: string | null;
  /** Callers still waiting; a caller without a signal never leaves. */
  callerCount: number;
}

/** The read in flight for each Flow type and storage revision, shared by every caller that asks for it. */
const inFlightRevisionReads = new Map<string, SharedDefinitionsRead>();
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

  /** Runs read in a free slot; an abort while queued leaves the queue and rejects with the abort reason. */
  async run<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    if (this.activeReads >= MAX_CONCURRENT_FLOW_TYPE_DEFINITION_READS) {
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener('abort', leave);
          resolve();
        };
        const leave = () => {
          const index = this.waitingReads.indexOf(start);
          if (index >= 0) this.waitingReads.splice(index, 1);
          reject(signal.reason);
        };
        this.waitingReads.push(start);
        signal.addEventListener('abort', leave, { once: true });
      });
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
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (revision !== '') {
    const held = definitionsByRevision.get(flowType);
    if (held?.revision === revision) return Promise.resolve(held.value);
  }
  // An empty revision is never shared, so each caller reaches Dex Web.
  const readKey = revision === '' ? null : JSON.stringify([flowType, revision]);
  let read = readKey === null ? undefined : inFlightRevisionReads.get(readKey);
  if (!read) {
    read = startSharedRead(flowType, revision, readKey);
  }
  return waitForSharedRead(read, signal);
}

function startSharedRead(flowType: string, revision: string, readKey: string | null): SharedDefinitionsRead {
  const controller = new AbortController();
  const read: SharedDefinitionsRead = {
    controller,
    readKey,
    callerCount: 0,
    promise: readLimiter.run(() => requestFlowTypeDefinitions(flowType, revision, controller.signal), controller.signal),
  };
  if (readKey !== null) {
    inFlightRevisionReads.set(readKey, read);
    const forget = () => {
      if (inFlightRevisionReads.get(readKey) === read) inFlightRevisionReads.delete(readKey);
    };
    read.promise.then(forget, forget);
  } else {
    read.promise.catch(() => undefined);
  }
  return read;
}

/** The shared answer for one caller; once every caller with a signal aborted, the read itself stops. */
function waitForSharedRead(
  read: SharedDefinitionsRead,
  signal: AbortSignal | undefined,
): Promise<FlowTypeDefinitions | null> {
  read.callerCount += 1;
  if (!signal) return read.promise;
  return new Promise((resolve, reject) => {
    const leave = () => {
      read.callerCount -= 1;
      if (read.callerCount === 0) {
        if (read.readKey !== null && inFlightRevisionReads.get(read.readKey) === read) {
          inFlightRevisionReads.delete(read.readKey);
        }
        read.controller.abort(signal.reason);
      }
      reject(signal.reason);
    };
    signal.addEventListener('abort', leave, { once: true });
    read.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', leave));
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
  const isLatest = () => latestRequests.get(flowType) === request;
  try {
    const response = await fetch(flowTypeDefinitionsURL(flowType, revision), {
      cache: 'no-store',
      headers: cached ? { 'If-None-Match': cachedETags.get(flowType) ?? JSON.stringify(cached.definitionRevision) } : {},
      signal,
    });
    if (response.status === 304 && cached) {
      if (isLatest()) cacheAnswer(flowType, cached, cachedETags.get(flowType) ?? null);
      return cached;
    }
    if (response.status === 404) {
      // Only Dex Web's own answer says no definition exists; any other 404, such as a proxy's, can be retried.
      const failure: unknown = await readResponseJSON(response).then(() => null, (readError: unknown) => readError);
      if (!(failure instanceof DexAPIError) || failure.code !== FLOW_DEFINITION_NOT_FOUND) {
        throw failure ?? new DexAPIError('Flow definition read failed', 404);
      }
      if (isLatest()) forgetFlowType(flowType);
      return null;
    }
    const etag = response.headers.get('ETag');
    const value = await readResponseJSON<FlowTypeDefinitions>(response);
    if (isLatest()) cacheAnswer(flowType, value, etag);
    return value;
  } finally {
    if (isLatest()) latestRequests.delete(flowType);
  }
}

/** Keeps an answer as the newest for its Flow type, forgetting the least recently answered beyond the cap. */
function cacheAnswer(flowType: string, value: FlowTypeDefinitions, etag: string | null) {
  cachedDefinitions.delete(flowType);
  cachedDefinitions.set(flowType, value);
  if (etag) cachedETags.set(flowType, etag);
  else cachedETags.delete(flowType);
  holdRevision(flowType, value);
  while (cachedDefinitions.size > MAX_CACHED_FLOW_TYPES) {
    forgetFlowType(cachedDefinitions.keys().next().value as string);
  }
}

function forgetFlowType(flowType: string) {
  cachedDefinitions.delete(flowType);
  cachedETags.delete(flowType);
  definitionsByRevision.delete(flowType);
}

/** Keeps an answer under the storage revision the server reported for it; an empty revision is not kept. */
function holdRevision(flowType: string, value: FlowTypeDefinitions) {
  const revision = value.revision ?? '';
  if (revision === '') definitionsByRevision.delete(flowType);
  else definitionsByRevision.set(flowType, { revision, value });
}

/** Forgets settled answers for Flow types a complete list dropped or whose revision it superseded; reads in flight stay. */
export function evictFlowTypeDefinitions(listed: FlowDefinitionTypeList) {
  const listedRevisions = new Map(listed.flowTypes.map((entry) => [entry.flowType, entry.revision ?? '']));
  for (const flowType of new Set([...cachedDefinitions.keys(), ...definitionsByRevision.keys()])) {
    const revision = listedRevisions.get(flowType);
    const held = definitionsByRevision.get(flowType);
    const isSuperseded = revision !== undefined && revision !== '' && held !== undefined && held.revision !== revision;
    if (revision !== undefined && !isSuperseded) continue;
    forgetFlowType(flowType);
  }
}

/** How many Flow types have a cached answer and a request in flight; tests check that both stay bounded. */
export function readFlowTypeDefinitionCacheSizes(): { answers: number; requests: number } {
  return { answers: cachedDefinitions.size, requests: latestRequests.size };
}

/** Forgets every cached answer and aborts shared reads; tests call it so one test's server cannot answer another's. */
export function clearFlowTypeDefinitionCache() {
  definitionsByRevision.clear();
  for (const read of inFlightRevisionReads.values()) read.controller.abort();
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
