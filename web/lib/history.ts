// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import {
  compareHistoryEventIds,
  HISTORY_EVENT_ID_FORMAT_DECIMAL_TEXT,
  HISTORY_EVENT_ID_FORMAT_PARAM,
  historyPageOf,
  maxHistoryEventId,
  positiveHistoryEventIdOf,
  type HistoryEventId,
} from './historyEventId';
import {
  isEventIdInRange,
  reportedRetainedHistoryOf,
  type EventIdRange,
  type ReportedRetainedHistory,
} from './historyRelations';
import { readResponseJSON } from './http';
import { RUN_ATTEMPT_SEARCH_PARAM } from './timeTravel';
import type { FlowHistoryEvent, HistoryPage } from './types';
import { webURL } from './basePath';

/**
 * The most events one history window holds, and so the most one Timeline page shows.
 *
 * The oldest retained page also shows FlowStart, so it may hold one more event.
 */
export const HISTORY_WINDOW_EVENT_LIMIT = 1000;

/** The Events page sizes a viewer may choose; the default is the largest. */
export const HISTORY_PAGE_SIZES = [100, 1000] as const;
export type HistoryPageSize = (typeof HISTORY_PAGE_SIZES)[number];
const historyPageSizeStorageKey = 'dex.run.events-page-size';

/** Reads the viewer's Events page size; storage that is unavailable or holds another value gives the default. */
export function storedHistoryPageSize(): HistoryPageSize {
  try {
    const stored = Number(window.localStorage.getItem(historyPageSizeStorageKey));
    return HISTORY_PAGE_SIZES.find((size) => size === stored) ?? HISTORY_WINDOW_EVENT_LIMIT;
  } catch (storageError) {
    console.warn('Unable to read the Events page size preference.', storageError);
    return HISTORY_WINDOW_EVENT_LIMIT;
  }
}

export function persistHistoryPageSize(size: HistoryPageSize) {
  try {
    window.localStorage.setItem(historyPageSizeStorageKey, String(size));
  } catch (storageError) {
    console.warn('Unable to save the Events page size preference.', storageError);
  }
}

const LATEST_EVENT_ID_HINT_TIMEOUT_MS = 5000;

export interface HistoryPageRequest {
  startInternalEventId: HistoryEventId;
  estimatePageSize: number;
  nextPageToken: string;
}

export type HistoryPageLoader = (request: HistoryPageRequest) => Promise<HistoryPage>;

/** A contiguous slice of one run attempt lineage. */
export interface HistoryWindow {
  /** Events in ascending event ID order. */
  events: FlowHistoryEvent[];
  hasOlder: boolean;
  hasNewer: boolean;
  /** The event ID after the newest loaded event. */
  nextInternalEventId: HistoryEventId;
  /** The newest retained-history boundary that a page response reported. */
  reportedRetainedHistory?: ReportedRetainedHistory;
}

export function createHistoryPageLoader(flowId: string, runId: string, runAttempt: number): HistoryPageLoader {
  return async ({ startInternalEventId, estimatePageSize, nextPageToken }) => {
    const params = new URLSearchParams({
      flowId,
      runId,
      startInternalEventId: String(startInternalEventId),
      estimatePageSize: String(estimatePageSize),
      [HISTORY_EVENT_ID_FORMAT_PARAM]: HISTORY_EVENT_ID_FORMAT_DECIMAL_TEXT,
    });
    if (nextPageToken) params.set('nextPageToken', nextPageToken);
    if (runAttempt > 0) params.set(RUN_ATTEMPT_SEARCH_PARAM, String(runAttempt));
    return historyPageOf(
      await readResponseJSON<unknown>(await fetch(webURL(`/api/flows/history?${params}`), { cache: 'no-store' })),
    );
  };
}

/**
 * Waits from event 1, which FlowStart satisfies, so the wait returns at once.
 *
 * Returns the run's newest event ID, or 0 when the Server does not report it.
 */
export async function loadLatestEventIdHint(flowId: string, runId: string): Promise<HistoryEventId> {
  const params = new URLSearchParams({ flowId, runId, nextInternalEventId: '1' });
  // A Server that long-polls this wait must not delay the history.
  const signal = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(LATEST_EVENT_ID_HINT_TIMEOUT_MS)
    : undefined;
  try {
    return latestEventIdOfWait(
      await readResponseJSON<unknown>(await fetch(webURL(`/api/flows/wait?${params}`), { cache: 'no-store', signal })),
    );
  } catch (hintError) {
    console.warn('Unable to locate the newest history event; reading history from the start.', hintError);
    return 0n;
  }
}

/** Returns the newest event ID a history wait response reports, or 0 when it reports none. */
export function latestEventIdOfWait(response: unknown): HistoryEventId {
  const value = response && typeof response === 'object'
    ? (response as Record<string, unknown>).availableInternalEventId
    : undefined;
  return positiveHistoryEventIdOf(value) ?? 0n;
}

/** Reads FlowStart and the oldest retained event after it. */
export async function loadOldestRetainedEvents(loadPage: HistoryPageLoader): Promise<{
  events: FlowHistoryEvent[];
  reportedRetainedHistory?: ReportedRetainedHistory;
}> {
  const page = await loadPage(historyPageRequest(1n, 2));
  return {
    events: sortedUniqueEvents(page.events).slice(0, 2),
    reportedRetainedHistory: reportedRetainedHistoryOf(page),
  };
}

/** Loads the newest window with one page read when the hint is current; otherwise reads forward. */
export async function loadNewestHistoryWindow(
  loadPage: HistoryPageLoader,
  latestEventIdHint: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  if (latestEventIdHint <= 0n) {
    return readToNewestWindow(loadPage, await loadPage(historyPageRequest(1n, limit)), limit);
  }
  const start = maxHistoryEventId(1n, latestEventIdHint - BigInt(limit) + 1n);
  const page = await loadPage(historyPageRequest(start, limit));
  if (page.events.length > 0 || start === 1n) return readToNewestWindow(loadPage, page, limit);
  // An earlier run attempt's lineage ends before the run's newest event.
  const lastEventId = await findLastEventIdBefore(loadPage, start, limit);
  if (lastEventId === 0n) return readToNewestWindow(loadPage, page, limit);
  return readToNewestWindow(
    loadPage,
    await loadPage(historyPageRequest(maxHistoryEventId(1n, lastEventId - BigInt(limit) + 1n), limit)),
    limit,
  );
}

/** Loads up to `limit` events starting at an event ID. */
export async function loadHistoryWindowFrom(
  loadPage: HistoryPageLoader,
  startEventId: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  const start = maxHistoryEventId(1n, startEventId);
  const page = await loadPage(historyPageRequest(start, limit));
  const sorted = sortedUniqueEvents(page.events);
  const events = sorted.slice(0, limit);
  return {
    events,
    hasOlder: events.length > 0 ? events[0].eventId > 1n : start > 1n,
    hasNewer: Boolean(page.nextPageToken) || sorted.length > limit,
    nextInternalEventId: events.length < sorted.length
      ? events[events.length - 1].eventId + 1n
      : page.nextInternalEventId,
    reportedRetainedHistory: reportedRetainedHistoryOf(page),
  };
}

/** Reloads a page by its first and last event IDs, for Back; the oldest page may hold one extra event. */
export async function loadHistoryWindowBetween(
  loadPage: HistoryPageLoader,
  firstEventId: HistoryEventId,
  lastEventId: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  const read = await readAscendingEvents(loadPage, maxHistoryEventId(1n, firstEventId), limit + 1, lastEventId + 1n);
  const inBounds = read.events.filter((event) => event.eventId <= lastEventId);
  const events = inBounds.length > 0 ? inBounds : read.events;
  return boundedHistoryWindow(read, events);
}

/** Loads a window that holds an event near its middle, for a jump to that event. */
export async function loadHistoryWindowAround(
  loadPage: HistoryPageLoader,
  eventId: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  return loadHistoryWindowFrom(loadPage, maxHistoryEventId(1n, eventId - BigInt(Math.floor(limit / 2))), limit);
}

/**
 * Loads up to `limit` events before an event ID.
 *
 * Returns the oldest window instead when only FlowStart precedes that event.
 */
export async function loadOlderHistoryWindow(
  loadPage: HistoryPageLoader,
  beforeEventId: HistoryEventId,
  prunedEventIdRange: EventIdRange | undefined,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  let start = maxHistoryEventId(1n, beforeEventId - BigInt(limit));
  if (isEventIdInRange(prunedEventIdRange, start)) start = 1n;
  let older = await readEventsBefore(loadPage, start, beforeEventId, limit);
  if (older.events.length === 0 && start > 1n) {
    // Time travel leaves event IDs that the lineage skips.
    const lastEventId = await findLastEventIdBefore(loadPage, start, limit);
    if (lastEventId > 0n) {
      const reportedRetainedHistory = older.reportedRetainedHistory;
      older = await readEventsBefore(
        loadPage,
        maxHistoryEventId(1n, lastEventId - BigInt(limit) + 1n),
        lastEventId + 1n,
        limit,
      );
      older.reportedRetainedHistory ??= reportedRetainedHistory;
    }
  }
  if (older.events.length === 0 || (older.events.length === 1 && older.events[0].eventId === 1n)) {
    return loadHistoryWindowFrom(loadPage, 1n, limit);
  }
  const olderEvents = older.events.slice(-limit);
  return {
    events: olderEvents,
    hasOlder: olderEvents[0].eventId > 1n,
    hasNewer: true,
    nextInternalEventId: olderEvents[olderEvents.length - 1].eventId + 1n,
    reportedRetainedHistory: older.reportedRetainedHistory,
  };
}

/**
 * Loads FlowStart and up to `limit` events from the window start, stopping before `beforeEventId`.
 *
 * Returns the page without that stop when only FlowStart precedes `beforeEventId`.
 */
export async function loadOldestHistoryWindow(
  loadPage: HistoryPageLoader,
  beforeEventId: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  const read = await readAscendingEvents(loadPage, 1n, limit + 1, beforeEventId);
  const beforeStop = read.events.filter((event) => event.eventId < beforeEventId);
  return boundedHistoryWindow(read, beforeStop.length <= 1 ? read.events : beforeStop);
}

interface AscendingEventsRead {
  /** Up to the requested count of events, in ascending event ID order. */
  events: FlowHistoryEvent[];
  /** Whether the lineage holds events after the read ones. */
  hasMore: boolean;
  nextInternalEventId: HistoryEventId;
  reportedRetainedHistory?: ReportedRetainedHistory;
}

/**
 * Reads up to `count` events from an event ID, following tokens of short pages until `untilEventId`.
 *
 * Returns the read events, whether more follow, and the newest retained-history report.
 */
async function readAscendingEvents(
  loadPage: HistoryPageLoader,
  startEventId: HistoryEventId,
  count: number,
  untilEventId: HistoryEventId,
): Promise<AscendingEventsRead> {
  const seenPageTokens = new Set<string>();
  let page = await loadPage(historyPageRequest(startEventId, count));
  let loaded = sortedUniqueEvents(page.events);
  let reportedRetainedHistory = reportedRetainedHistoryOf(page);
  // A Server may end a page early, so short pages continue with their token.
  while (page.nextPageToken && loaded.length < count && (loaded.at(-1)?.eventId ?? 0n) < untilEventId) {
    if (seenPageTokens.has(page.nextPageToken)) {
      throw new Error('History pagination returned a repeated page token');
    }
    seenPageTokens.add(page.nextPageToken);
    page = await loadPage(historyPageRequest(page.nextInternalEventId, count, page.nextPageToken));
    loaded = sortedUniqueEvents([...loaded, ...page.events]);
    reportedRetainedHistory = reportedRetainedHistoryOf(page) ?? reportedRetainedHistory;
  }
  const events = loaded.slice(0, count);
  const isTrimmed = events.length < loaded.length;
  return {
    events,
    hasMore: isTrimmed || Boolean(page.nextPageToken),
    nextInternalEventId: isTrimmed ? events[events.length - 1].eventId + 1n : page.nextInternalEventId,
    reportedRetainedHistory,
  };
}

/** Builds a window from a prefix of the read events. */
function boundedHistoryWindow(read: AscendingEventsRead, events: FlowHistoryEvent[]): HistoryWindow {
  const isClipped = events.length < read.events.length;
  return {
    events,
    hasOlder: events.length > 0 && events[0].eventId > 1n,
    hasNewer: isClipped || read.hasMore,
    nextInternalEventId: isClipped ? events[events.length - 1].eventId + 1n : read.nextInternalEventId,
    reportedRetainedHistory: read.reportedRetainedHistory,
  };
}

/** Adds FlowStart to the page that starts at the oldest retained event, making it the oldest page. */
export function withFlowStartOnOldestRetainedPage(
  page: HistoryWindow,
  oldestRetainedEvents: FlowHistoryEvent[],
): HistoryWindow {
  const [flowStart, oldestRetainedEvent] = oldestRetainedEvents;
  const firstEventId = page.events[0]?.eventId;
  if (
    !page.hasOlder
    || flowStart?.eventId !== 1n
    || oldestRetainedEvent === undefined
    || firstEventId !== oldestRetainedEvent.eventId
  ) return page;
  return { ...page, events: [flowStart, ...page.events], hasOlder: false };
}

/** Where a Timeline page sits among the pages that paging from the newest page reaches. */
export interface TimelinePagePosition {
  /** The 1-based page number, newest first, or null when the page is not one of those pages. */
  pageNumber: number | null;
  pageCount: number;
  /** The newest event ID of the oldest page. */
  oldestPageLastEventId: HistoryEventId;
}

/**
 * Numbers the pages that Older page reaches from the newest page; callers exclude time travel lineages.
 *
 * Returns the page position, or null when the newest page shows event IDs that skip more than the
 * pruned range.
 */
export function timelinePagePositionOf(
  displayedPage: HistoryWindow,
  newestPage: HistoryWindow,
  prunedEventIdRange: EventIdRange | undefined,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): TimelinePagePosition | null {
  const newestEventIds = newestPage.events.map((event) => event.eventId);
  if (newestEventIds.length === 0 || !hasContiguousRetainedEventIds(newestEventIds, prunedEventIdRange)) return null;
  const pageRanges = nextPageRangesFromNewest(newestEventIds, prunedEventIdRange, limit);
  const displayedFirstEventId = displayedPage.events[0]?.eventId;
  const displayedLastEventId = displayedPage.events.at(-1)?.eventId;
  const pageIndex = pageRanges.findIndex((pageRange) => (
    pageRange.firstEventId === displayedFirstEventId && pageRange.lastEventId === displayedLastEventId
  ));
  return {
    pageNumber: pageIndex >= 0 ? pageIndex + 1 : null,
    pageCount: pageRanges.length,
    oldestPageLastEventId: pageRanges[pageRanges.length - 1].lastEventId,
  };
}

/** Returns the event ID range of each page that Older page reaches, newest first. */
function nextPageRangesFromNewest(
  newestEventIds: HistoryEventId[],
  prunedEventIdRange: EventIdRange | undefined,
  limit: number,
): EventIdRange[] {
  const hasRetainedEventIdIn = (low: HistoryEventId, high: HistoryEventId) => (
    low <= high
    && !(prunedEventIdRange !== undefined
      && prunedEventIdRange.firstEventId <= low
      && high <= prunedEventIdRange.lastEventId)
  );
  const pageRanges: EventIdRange[] = [];
  let firstEventId = newestEventIds[0];
  let lastEventId = newestEventIds[newestEventIds.length - 1];
  for (;;) {
    if (firstEventId > 1n && !hasRetainedEventIdIn(2n, firstEventId - 1n)) firstEventId = 1n;
    pageRanges.push({ firstEventId, lastEventId });
    if (firstEventId === 1n) return pageRanges;
    lastEventId = firstEventId - 1n;
    const start = maxHistoryEventId(1n, firstEventId - BigInt(limit));
    firstEventId = isEventIdInRange(prunedEventIdRange, start) ? 1n : start;
  }
}

/** Whether ascending event IDs skip only the pruned range. */
function hasContiguousRetainedEventIds(
  eventIds: HistoryEventId[],
  prunedEventIdRange: EventIdRange | undefined,
): boolean {
  return eventIds.every((eventId, index) => {
    if (index === 0) return true;
    const previousEventId = eventIds[index - 1];
    return eventId === previousEventId + 1n
      || (prunedEventIdRange !== undefined
        && previousEventId + 1n === prunedEventIdRange.firstEventId
        && eventId === prunedEventIdRange.lastEventId + 1n);
  });
}

/** Appends new events, keeping the newest `limit`; reloads the window when the hint is a window ahead. */
export async function appendToNewestHistoryWindow(
  loadPage: HistoryPageLoader,
  newestWindow: HistoryWindow,
  latestEventIdHint: HistoryEventId,
  limit = HISTORY_WINDOW_EVENT_LIMIT,
): Promise<HistoryWindow> {
  if (latestEventIdHint >= newestWindow.nextInternalEventId + BigInt(limit)) {
    return loadNewestHistoryWindow(loadPage, latestEventIdHint, limit);
  }
  const page = await loadPage(historyPageRequest(newestWindow.nextInternalEventId, limit));
  if (page.nextPageToken) return readToNewestWindow(loadPage, page, limit);
  const events = sortedUniqueEvents([...newestWindow.events, ...page.events]).slice(-limit);
  return {
    events,
    hasOlder: events.length > 0 && events[0].eventId > 1n,
    hasNewer: false,
    nextInternalEventId: maxHistoryEventId(newestWindow.nextInternalEventId, page.nextInternalEventId),
    reportedRetainedHistory: reportedRetainedHistoryOf(page) ?? newestWindow.reportedRetainedHistory,
  };
}

/** Puts FlowStart in front of a window that does not hold it, for views that read the start event. */
export function withFlowStart(
  events: FlowHistoryEvent[],
  flowStart: FlowHistoryEvent | null | undefined,
): FlowHistoryEvent[] {
  if (!flowStart || (events.length > 0 && events[0].eventId <= flowStart.eventId)) return events;
  return [flowStart, ...events];
}

function historyPageRequest(
  startInternalEventId: HistoryEventId,
  estimatePageSize: number,
  nextPageToken = '',
): HistoryPageRequest {
  return { startInternalEventId, estimatePageSize, nextPageToken };
}

/** Follows page tokens to the end of the lineage, keeping only the newest `limit` events. */
async function readToNewestWindow(
  loadPage: HistoryPageLoader,
  firstPage: HistoryPage,
  limit: number,
): Promise<HistoryWindow> {
  const seenPageTokens = new Set<string>();
  let page = firstPage;
  let events = sortedUniqueEvents(page.events).slice(-limit);
  let reportedRetainedHistory = reportedRetainedHistoryOf(page);
  while (page.nextPageToken) {
    if (seenPageTokens.has(page.nextPageToken)) {
      throw new Error('History pagination returned a repeated page token');
    }
    seenPageTokens.add(page.nextPageToken);
    page = await loadPage(historyPageRequest(page.nextInternalEventId, limit, page.nextPageToken));
    events = sortedUniqueEvents([...events, ...page.events]).slice(-limit);
    reportedRetainedHistory = reportedRetainedHistoryOf(page) ?? reportedRetainedHistory;
  }
  return {
    events,
    hasOlder: events.length > 0 && events[0].eventId > 1n,
    hasNewer: false,
    nextInternalEventId: page.nextInternalEventId,
    reportedRetainedHistory,
  };
}

/** Reads events in [startEventId, beforeEventId), following page tokens until a read reaches the end. */
async function readEventsBefore(
  loadPage: HistoryPageLoader,
  startEventId: HistoryEventId,
  beforeEventId: HistoryEventId,
  limit: number,
): Promise<{ events: FlowHistoryEvent[]; reportedRetainedHistory?: ReportedRetainedHistory }> {
  const seenPageTokens = new Set<string>();
  let page = await loadPage(historyPageRequest(startEventId, limit));
  let reportedRetainedHistory = reportedRetainedHistoryOf(page);
  const events = page.events.filter((event) => event.eventId < beforeEventId);
  while (page.nextPageToken && !page.events.some((event) => event.eventId >= beforeEventId)) {
    if (seenPageTokens.has(page.nextPageToken)) {
      throw new Error('History pagination returned a repeated page token');
    }
    seenPageTokens.add(page.nextPageToken);
    page = await loadPage(historyPageRequest(page.nextInternalEventId, limit, page.nextPageToken));
    events.push(...page.events.filter((event) => event.eventId < beforeEventId));
    reportedRetainedHistory = reportedRetainedHistoryOf(page) ?? reportedRetainedHistory;
  }
  return { events: sortedUniqueEvents(events), reportedRetainedHistory };
}

/**
 * Searches backward with one-event reads: exponential steps, then bisection.
 *
 * Returns the newest lineage event ID below `upperEventId`, or 0 when there is none.
 */
async function findLastEventIdBefore(
  loadPage: HistoryPageLoader,
  upperEventId: HistoryEventId,
  initialDistance: number,
): Promise<HistoryEventId> {
  const firstEventIdFrom = async (startEventId: HistoryEventId) => (
    (await loadPage(historyPageRequest(startEventId, 1))).events[0]?.eventId
  );
  // Invariant: no lineage event lies in [high, upperEventId).
  let high = upperEventId;
  let low = 0n;
  for (let distance = BigInt(Math.max(1, initialDistance)); low === 0n; distance *= 2n) {
    if (high <= 1n) return 0n;
    const start = maxHistoryEventId(1n, high - distance);
    const eventId = await firstEventIdFrom(start);
    if (eventId !== undefined && eventId < high) low = eventId;
    else high = start;
  }
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    const eventId = await firstEventIdFrom(middle);
    if (eventId !== undefined && eventId < high) low = eventId;
    else high = middle;
  }
  return low;
}

function sortedUniqueEvents(events: FlowHistoryEvent[]): FlowHistoryEvent[] {
  return [...new Map(events.map((event) => [event.eventId, event])).values()]
    .sort((left, right) => compareHistoryEventIds(left.eventId, right.eventId));
}
