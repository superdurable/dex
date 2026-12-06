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

/** The query parameter and value that make the Web API write history event IDs as decimal text. */
export const HISTORY_EVENT_ID_FORMAT_PARAM = 'historyEventIdFormat';
export const HISTORY_EVENT_ID_FORMAT_DECIMAL_TEXT = 'string';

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

/** The error a history read throws when an older Dex Web server sends an event ID above 2^53 as a JSON number. */
export class UnsafeHistoryEventIdError extends Error {
  constructor(field: string, value: number) {
    super(
      `The history ${field} ${value} is above 2^53, and this Dex Web server sends it as a JSON number, `
      + 'which the browser cannot read exactly. Upgrade the Dex Web server to read this history.',
    );
    this.name = 'UnsafeHistoryEventIdError';
  }
}

/**
 * Reads a `/api/flows/history` response, whose int64 fields are decimal text or, from older Servers, numbers.
 *
 * Returns the page with exact event IDs. A missing `nextInternalEventId` reads as 0 only on the last page.
 * Throws {@link UnsafeHistoryEventIdError} for a JSON number above 2^53 from an older Dex Web server. Throws an
 * `Error` for any other unreadable event ID, and for a page with a next page token whose `nextInternalEventId`
 * is missing or not positive. The page never drops events or restarts paging from 0.
 */
export function historyPageOf(response: unknown): HistoryPage {
  const page = record(response);
  const events: FlowHistoryEvent[] = [];
  for (const value of Array.isArray(page.events) ? page.events : []) {
    const event = record(value);
    events.push({ ...event, eventId: exactHistoryEventIdOf('eventId', event.eventId) } as FlowHistoryEvent);
  }
  const nextPageToken = typeof page.nextPageToken === 'string' ? page.nextPageToken : '';
  return {
    ...page,
    events,
    nextPageToken,
    nextInternalEventId: nextInternalEventIdOf(page.nextInternalEventId, nextPageToken),
  } as HistoryPage;
}

function nextInternalEventIdOf(value: unknown, nextPageToken: string): HistoryEventId {
  if (!nextPageToken) {
    return value === undefined || value === null ? 0n : exactHistoryEventIdOf('nextInternalEventId', value);
  }
  if (value === undefined || value === null) {
    throw new Error('The history page has a next page token but no nextInternalEventId to continue from.');
  }
  const eventId = exactHistoryEventIdOf('nextInternalEventId', value);
  if (eventId === 0n) {
    throw new Error('The history page has a next page token but nextInternalEventId 0 to continue from.');
  }
  return eventId;
}

function exactHistoryEventIdOf(field: string, value: unknown): HistoryEventId {
  const eventId = historyEventIdOf(value);
  if (eventId !== undefined) return eventId;
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new UnsafeHistoryEventIdError(field, value);
  }
  throw new Error(`The history ${field} ${JSON.stringify(value) ?? String(value)} is not a valid event ID.`);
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
