// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

/** The read now in flight for each key; an entry leaves the map as soon as its read settles. */
const inFlightReads = new Map<string, Promise<unknown>>();

/** How a caller joins a shared read. */
export interface SharedReadOptions {
  /** Stops this caller's wait only; the shared read keeps going for the other callers. */
  signal?: AbortSignal;
  /** Starts a fresh read that later callers can join. */
  fresh?: boolean;
}

function abortReasonOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The read was aborted.', 'AbortError');
}

/**
 * Runs `read` once for concurrent callers of one key; nothing is kept after it settles.
 *
 * @returns The shared read's value, or a rejection with the caller's abort reason once its signal aborts.
 */
export function shareInFlightRead<T>(key: string, read: () => Promise<T>, options: SharedReadOptions = {}): Promise<T> {
  const { signal, fresh = false } = options;
  if (signal?.aborted) return Promise.reject(abortReasonOf(signal));
  let shared = fresh ? undefined : inFlightReads.get(key) as Promise<T> | undefined;
  if (!shared) {
    const started = read();
    shared = started;
    inFlightReads.set(key, started);
    // Only this read's own entry is removed, so an older read settling never evicts a newer fresh one.
    const forget = () => {
      if (inFlightReads.get(key) === started) inFlightReads.delete(key);
    };
    started.then(forget, forget);
  }
  if (!signal) return shared;
  const sharedRead = shared;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener('abort', onAbort);
      reject(abortReasonOf(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    // read() may have aborted the signal synchronously, before the listener existed.
    if (signal.aborted) onAbort();
    sharedRead.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/**
 * Forgets the read in flight for one key, so the next caller starts a new read.
 * Callers already waiting still get the forgotten read's answer.
 */
export function forgetInFlightRead(key: string) {
  inFlightReads.delete(key);
}

/** Forgets every read in flight; tests call it so one test's held read cannot answer the next test. */
export function clearInFlightReads() {
  inFlightReads.clear();
}
