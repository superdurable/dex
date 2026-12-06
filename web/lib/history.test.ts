// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { describe, expect, it } from 'vitest';
import {
  appendToNewestHistoryWindow,
  latestEventIdOfWait,
  loadHistoryWindowAround,
  loadHistoryWindowBetween,
  loadHistoryWindowFrom,
  loadNewestHistoryWindow,
  loadOlderHistoryWindow,
  loadOldestHistoryWindow,
  timelinePagePositionOf,
  withFlowStart,
  withFlowStartOnOldestRetainedPage,
  type HistoryWindow,
} from './history';
import { historyTestServer, sequentialStepHistory, stepEvent } from './historyTestServer';
import type { FlowHistoryEvent } from './types';

function eventIds(events: FlowHistoryEvent[]): number[] {
  return events.map((event) => Number(event.eventId));
}

function requestedStarts(requests: { startInternalEventId: bigint }[]): number[] {
  return requests.map((request) => Number(request.startInternalEventId));
}

function range(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, offset) => first + offset);
}

describe('history windows', () => {
  it('locates the newest window of a 20,000-event history with one page read', async () => {
    const server = historyTestServer(sequentialStepHistory(20_000));

    const window = await loadNewestHistoryWindow(server.loadPage, 20_000n);

    expect(eventIds(window.events)).toEqual(range(19_001, 20_000));
    expect(window).toMatchObject({ hasOlder: true, hasNewer: false, nextInternalEventId: 20_001n });
    expect(server.requests).toEqual([{ startInternalEventId: 19_001n, estimatePageSize: 1000, nextPageToken: '' }]);
  });

  it('follows newer pages when the hint is stale and keeps only the newest window', async () => {
    const server = historyTestServer(sequentialStepHistory(3500));

    const window = await loadNewestHistoryWindow(server.loadPage, 1200n);

    expect(eventIds(window.events)).toEqual(range(2501, 3500));
    expect(requestedStarts(server.requests)).toEqual([201, 1201, 2201, 3201]);
  });

  it('reads forward from the start without a hint', async () => {
    const server = historyTestServer(sequentialStepHistory(2500));

    const window = await loadNewestHistoryWindow(server.loadPage, 0n);

    expect(eventIds(window.events)).toEqual(range(1501, 2500));
    expect(server.requests.every((request) => request.estimatePageSize === 1000)).toBe(true);
  });

  it('finds the end of an earlier run attempt lineage below the run newest event', async () => {
    const server = historyTestServer(sequentialStepHistory(4000));

    const window = await loadNewestHistoryWindow(server.loadPage, 30_000n);

    expect(eventIds(window.events)).toEqual(range(3001, 4000));
    expect(server.requests.length).toBeLessThan(40);
    expect(server.requests.every((request) => request.estimatePageSize <= 1000)).toBe(true);
  });

  it('pages older and newer windows by event ID', async () => {
    const server = historyTestServer(sequentialStepHistory(2500));
    const newest = await loadNewestHistoryWindow(server.loadPage, 2500n);

    const older = await loadOlderHistoryWindow(server.loadPage, newest.events[0].eventId, undefined);
    expect(eventIds(older.events)).toEqual(range(501, 1500));
    expect(older).toMatchObject({ hasOlder: true, hasNewer: true });

    const oldest = await loadOlderHistoryWindow(server.loadPage, older.events[0].eventId, undefined);
    expect(eventIds(oldest.events)).toEqual(range(1, 500));
    expect(oldest.hasOlder).toBe(false);

    const newer = await loadHistoryWindowFrom(server.loadPage, oldest.events.at(-1)!.eventId + 1n);
    expect(eventIds(newer.events)).toEqual(range(501, 1500));
    expect(newer.hasNewer).toBe(true);
  });

  it('shows FlowStart with the oldest retained events instead of alone', async () => {
    const events = sequentialStepHistory(5000).filter((event) => event.eventId === 1n || event.eventId >= 4001n);
    const server = historyTestServer(events);
    const pruned = { firstEventId: 2n, lastEventId: 4000n };

    const oldest = await loadOlderHistoryWindow(server.loadPage, 4001n, pruned);

    expect(eventIds(oldest.events)).toEqual([1, ...range(4001, 4999)]);
    expect(oldest.hasOlder).toBe(false);
  });

  it('loads the oldest page from the window start, ending where the next newer page starts', async () => {
    const server = historyTestServer(sequentialStepHistory(2500));

    const oldest = await loadOldestHistoryWindow(server.loadPage, 501n);
    expect(eventIds(oldest.events)).toEqual(range(1, 500));
    expect(oldest).toMatchObject({ hasOlder: false, hasNewer: true, nextInternalEventId: 501n });

    const unclipped = await loadOldestHistoryWindow(server.loadPage, 2501n);
    expect(eventIds(unclipped.events)).toEqual(range(1, 1001));
    expect(unclipped.hasNewer).toBe(true);
  });

  it('follows page tokens when a Server ends the oldest page early', async () => {
    const events = sequentialStepHistory(6000).filter((event) => event.eventId === 1n || event.eventId >= 4001n);
    const server = historyTestServer(events);
    const loadCappedPage: typeof server.loadPage = (request) => server.loadPage({
      ...request,
      estimatePageSize: Math.min(request.estimatePageSize, 300),
    });

    const oldest = await loadOldestHistoryWindow(loadCappedPage, 5001n);

    expect(eventIds(oldest.events)).toEqual([1, ...range(4001, 5000)]);
    expect(oldest).toMatchObject({ hasOlder: false, hasNewer: true, nextInternalEventId: 5001n });
  });

  it('follows page tokens when a Server ends a page early on Back', async () => {
    const server = historyTestServer(sequentialStepHistory(3500));
    const loadCappedPage: typeof server.loadPage = (request) => server.loadPage({
      ...request,
      estimatePageSize: Math.min(request.estimatePageSize, 300),
    });

    const oldest = await loadHistoryWindowBetween(loadCappedPage, 1n, 1001n);
    expect(eventIds(oldest.events)).toEqual(range(1, 1001));
    expect(oldest).toMatchObject({ hasOlder: false, hasNewer: true, nextInternalEventId: 1002n });

    const middle = await loadHistoryWindowBetween(loadCappedPage, 1501n, 2500n);
    expect(eventIds(middle.events)).toEqual(range(1501, 2500));
    expect(middle).toMatchObject({ hasOlder: true, hasNewer: true });
  });

  it('adds FlowStart to the page that starts at the oldest retained event', async () => {
    const events = sequentialStepHistory(1502).filter((event) => event.eventId === 1n || event.eventId >= 1001n);
    const server = historyTestServer(events);
    const newest = await loadNewestHistoryWindow(server.loadPage, 1502n);
    expect(newest.hasOlder).toBe(true);

    const page = withFlowStartOnOldestRetainedPage(newest, [events[0], events[1]]);
    expect(eventIds(page.events)).toEqual([1, ...range(1001, 1502)]);
    expect(page.hasOlder).toBe(false);
    expect(withFlowStartOnOldestRetainedPage(newest, [events[0], events[2]])).toBe(newest);
  });

  it('numbers the pages that Older page reaches from the newest page', () => {
    const [flowStart] = sequentialStepHistory(1);
    const page = (first: number, last: number, extraEventIds: number[] = []): HistoryWindow => ({
      events: [...extraEventIds, ...range(first, last)].map((eventId) => ({ ...flowStart, eventId: BigInt(eventId) })),
      hasOlder: false,
      hasNewer: false,
      nextInternalEventId: BigInt(last + 1),
    });
    const newest = page(9506, 10_505);
    expect(timelinePagePositionOf(newest, newest, undefined)).toEqual({
      pageNumber: 1,
      pageCount: 11,
      oldestPageLastEventId: 505n,
    });
    expect(timelinePagePositionOf(page(1, 505), newest, undefined)?.pageNumber).toBe(11);
    expect(timelinePagePositionOf(page(8506, 9505), newest, undefined)?.pageNumber).toBe(2);
    expect(timelinePagePositionOf(page(8000, 8999), newest, undefined)?.pageNumber).toBeNull();

    // A Older page that starts in the pruned range reads from FlowStart.
    const pruned = { firstEventId: 2n, lastEventId: 8000n };
    expect(timelinePagePositionOf(newest, newest, pruned)).toMatchObject({ pageCount: 3, oldestPageLastEventId: 8505n });
    expect(timelinePagePositionOf(page(8001, 8505, [1]), newest, pruned)?.pageNumber).toBe(3);
    // A page that starts at the oldest retained event shows FlowStart and is the oldest page.
    expect(timelinePagePositionOf(newest, newest, { firstEventId: 2n, lastEventId: 7505n })?.pageCount).toBe(3);
    expect(timelinePagePositionOf(page(1001, 1502, [1]), page(1001, 1502, [1]), { firstEventId: 2n, lastEventId: 1000n }))
      .toEqual({ pageNumber: 1, pageCount: 1, oldestPageLastEventId: 1502n });
    // Event IDs that skip more than the pruned range give no position.
    expect(timelinePagePositionOf(newest, page(9001, 10_000, [1]), pruned)).toBeNull();
  });

  it('skips event IDs that time travel left out of the lineage', async () => {
    const events = [
      ...sequentialStepHistory(300),
      ...sequentialStepHistory(5300).filter((event) => event.eventId > 5000n).map((event) => ({ ...event, runAttempt: 2 })),
    ];
    const server = historyTestServer(events);

    const older = await loadOlderHistoryWindow(server.loadPage, 5001n, undefined);

    expect(eventIds(older.events)).toEqual(range(1, 300));
  });

  it('follows page tokens when a Server returns short pages for an older window', async () => {
    const server = historyTestServer(sequentialStepHistory(2500));
    const shortPages: typeof server.loadPage = (request) => server.loadPage({
      ...request,
      estimatePageSize: Math.min(request.estimatePageSize, 300),
    });

    const older = await loadOlderHistoryWindow(shortPages, 1501n, undefined);

    expect(eventIds(older.events)).toEqual(range(501, 1500));
    expect(requestedStarts(server.requests)).toEqual([501, 801, 1101, 1401]);
  });

  it('loads a window around a jump target', async () => {
    const server = historyTestServer(sequentialStepHistory(20_000));

    const window = await loadHistoryWindowAround(server.loadPage, 7000n);

    expect(window.events.some((event) => event.eventId === 7000n)).toBe(true);
    expect(window.events).toHaveLength(1000);
  });

  it('appends Live events to the newest window without rereading it', async () => {
    const server = historyTestServer(sequentialStepHistory(1500));
    const newest = await loadNewestHistoryWindow(server.loadPage, 1500n);
    server.events.push(stepEvent(1501, 'StepWaitForCompleted', { stepExecutionId: 'Step-751' }));
    server.requests.length = 0;

    const appended = await appendToNewestHistoryWindow(server.loadPage, newest, 1501n);

    expect(eventIds(appended.events)).toEqual(range(502, 1501));
    expect(appended.nextInternalEventId).toBe(1502n);
    expect(server.requests).toEqual([{ startInternalEventId: 1501n, estimatePageSize: 1000, nextPageToken: '' }]);
  });

  it('reloads the newest window when Live falls more than one window behind', async () => {
    const server = historyTestServer(sequentialStepHistory(5000));
    const stale = await loadHistoryWindowFrom(server.loadPage, 1n);
    server.requests.length = 0;

    const appended = await appendToNewestHistoryWindow(server.loadPage, { ...stale, hasNewer: false }, 5000n);

    expect(eventIds(appended.events)).toEqual(range(4001, 5000));
    expect(requestedStarts(server.requests)).toEqual([4001]);
  });

  it('keeps adjacent event IDs above 2^53 apart while paging', async () => {
    const flowStart = stepEvent(1, 'FlowStartedOrContinued', {});
    const largeIds = [9007199254740993n, 9007199254740992n, 9007199254740994n];
    const server = historyTestServer([
      flowStart,
      ...[...largeIds].sort((left, right) => (left < right ? -1 : 1)).map((eventId) => ({ ...flowStart, eventId })),
    ]);

    const window = await loadHistoryWindowFrom(server.loadPage, 9007199254740992n);

    expect(window.events.map((event) => event.eventId)).toEqual([9007199254740992n, 9007199254740993n, 9007199254740994n]);
    expect(window.nextInternalEventId).toBe(9007199254740995n);
    expect(server.requests[0].startInternalEventId).toBe(9007199254740992n);
  });

  it('rejects a repeated page token', async () => {
    await expect(loadNewestHistoryWindow(async () => ({
      events: [],
      nextPageToken: 'repeated',
      nextInternalEventId: 1n,
    }), 0n)).rejects.toThrow('repeated page token');
  });

  it('reads the newest event ID from protojson and numeric wait responses', () => {
    expect(latestEventIdOfWait({ eventAvailable: true, availableInternalEventId: '20000' })).toBe(20_000n);
    expect(latestEventIdOfWait({ eventAvailable: true, availableInternalEventId: '9007199254740993' })).toBe(9007199254740993n);
    expect(latestEventIdOfWait({ availableInternalEventId: 42 })).toBe(42n);
    expect(latestEventIdOfWait({ eventAvailable: true })).toBe(0n);
    expect(latestEventIdOfWait(null)).toBe(0n);
  });

  it('puts FlowStart before a window that does not hold it', () => {
    const [flowStart, ...rest] = sequentialStepHistory(5);
    expect(eventIds(withFlowStart(rest.slice(2), flowStart))).toEqual([1, 4, 5]);
    expect(eventIds(withFlowStart([flowStart, ...rest], flowStart))).toEqual([1, 2, 3, 4, 5]);
  });
});
