// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowHistoryEvent, HistoryPage } from './types';

/** An int64 history event ID; a JavaScript number would lose IDs above 2^53. */
export type HistoryEventId = bigint;

/** The largest int64 event ID. */
export const MAX_HISTORY_EVENT_ID: HistoryEventId = 9223372036854775807n;
const INT64_MAX = MAX_HISTORY_EVENT_ID;

/** Reads decimal text, or an older Server's safe-integer number; returns undefined for other values. */
export function historyEventIdOf(value: unknown): HistoryEventId | undefined {
  if (typeof value === 'bigint') return value >= 0n && value <= INT64_MAX ? value : undefined;
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
  }
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const parsed = BigInt(text);
  return parsed <= INT64_MAX ? parsed : undefined;
}

/** Reads a positive event ID like {@link historyEventIdOf}; returns undefined for zero and invalid values. */
export function positiveHistoryEventIdOf(value: unknown): HistoryEventId | undefined {
  const eventId = historyEventIdOf(value);
  return eventId === undefined || eventId === 0n ? undefined : eventId;
}

/** Returns a negative number, zero, or a positive number as `left` sorts before, with, or after `right`. */
export function compareHistoryEventIds(left: HistoryEventId, right: HistoryEventId): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function maxHistoryEventId(first: HistoryEventId, ...rest: HistoryEventId[]): HistoryEventId {
  return rest.reduce((largest, eventId) => (eventId > largest ? eventId : largest), first);
}

export function minHistoryEventId(first: HistoryEventId, ...rest: HistoryEventId[]): HistoryEventId {
  return rest.reduce((smallest, eventId) => (eventId < smallest ? eventId : smallest), first);
}

/** Formats an event ID with en-US digit grouping, such as `1,234`. */
export function formatHistoryEventId(eventId: HistoryEventId): string {
  return eventId.toLocaleString('en-US');
}

/**
 * Reads a `/api/flows/history` response, whose int64 fields are decimal text or, from older Servers, numbers.
 *
 * Returns the page with exact event IDs; it drops events without a valid event ID.
 */
export function historyPageOf(response: unknown): HistoryPage {
  const page = record(response);
  const events: FlowHistoryEvent[] = [];
  for (const value of Array.isArray(page.events) ? page.events : []) {
    const event = record(value);
    const eventId = historyEventIdOf(event.eventId);
    if (eventId === undefined) {
      console.warn('Dropping a history event without a valid event ID.', event.eventId);
      continue;
    }
    events.push({ ...event, eventId } as FlowHistoryEvent);
  }
  return {
    ...page,
    events,
    nextPageToken: typeof page.nextPageToken === 'string' ? page.nextPageToken : '',
    nextInternalEventId: historyEventIdOf(page.nextInternalEventId) ?? 0n,
  } as HistoryPage;
}

/** A `JSON.stringify` replacer that writes event IDs and other bigints as decimal text, as the Web API does. */
export function historyEventIdJSONReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
