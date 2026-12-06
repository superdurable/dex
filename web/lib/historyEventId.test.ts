// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHistoryPageLoader, loadNewestHistoryWindow } from './history';
import {
  compareHistoryEventIds,
  formatHistoryEventId,
  historyEventIdOf,
  historyPageOf,
  positiveHistoryEventIdOf,
  UnsafeHistoryEventIdError,
} from './historyEventId';
import { reportedRetainedHistoryOf } from './historyRelations';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('history event IDs', () => {
  it('reads decimal text exactly and safe numbers from older Servers', () => {
    expect(historyEventIdOf('9007199254740993')).toBe(9007199254740993n);
    expect(historyEventIdOf('9223372036854775807')).toBe(9223372036854775807n);
    expect(historyEventIdOf(17)).toBe(17n);
    expect(historyEventIdOf('0')).toBe(0n);
    expect(positiveHistoryEventIdOf('0')).toBeUndefined();
    for (const invalid of ['9223372036854775808', '-1', '1.5', '', 'abc', 2 ** 53, -1, 1.5, null, undefined]) {
      expect(historyEventIdOf(invalid)).toBeUndefined();
    }
  });

  it('orders and formats IDs above 2^53 without rounding', () => {
    expect(compareHistoryEventIds(9007199254740993n, 9007199254740992n)).toBeGreaterThan(0);
    expect(compareHistoryEventIds(9007199254740993n, 9007199254740993n)).toBe(0);
    expect(formatHistoryEventId(9007199254740993n)).toBe('9,007,199,254,740,993');
    expect(formatHistoryEventId(1234n)).toBe('1,234');
  });

  it('reads a history page whose int64 fields are text or numbers', () => {
    const page = historyPageOf(JSON.parse(`{
      "events": [
        {"eventId": "9007199254740993", "eventTime": null, "type": "StepWaitForCompleted", "payload": {}},
        {"eventId": 12, "eventTime": null, "type": "StepWaitForCompleted", "payload": {}}
      ],
      "nextPageToken": "token",
      "nextInternalEventId": "9007199254740994",
      "prunedEventIdRange": {"startEventId": "2", "endEventId": "9007199254740992"}
    }`));
    expect(page.events.map((event) => event.eventId)).toEqual([9007199254740993n, 12n]);
    expect(page.nextInternalEventId).toBe(9007199254740994n);
    expect(page.nextPageToken).toBe('token');
    expect(reportedRetainedHistoryOf(page)).toEqual({
      prunedEventIdRange: { firstEventId: 2n, lastEventId: 9007199254740992n },
    });
    expect(historyPageOf({ events: [] }).nextInternalEventId).toBe(0n);
    expect(() => historyPageOf({ events: [{ type: 'StepWaitForCompleted' }] })).toThrow(/not a valid event ID/);
  });

  it('pages across two responses with the exact cursor and token, keeping adjacent IDs above 2^53', async () => {
    const fetchHistory = stubHistoryResponses([
      `{"events":[${event('"1"')},${event('"9007199254740992"')}],`
        + '"nextPageToken":"cGFnZS0y","nextInternalEventId":"9007199254740993"}',
      `{"events":[${event('"9007199254740993"')},${event('"9007199254740994"')}],`
        + '"nextPageToken":"","nextInternalEventId":"9007199254740995"}',
    ]);

    const window = await loadNewestHistoryWindow(createHistoryPageLoader('order-1', 'run-1', 0), 0n);

    expect(window.events.map((entry) => entry.eventId))
      .toEqual([1n, 9007199254740992n, 9007199254740993n, 9007199254740994n]);
    expect(window.nextInternalEventId).toBe(9007199254740995n);
    const [first, second] = requestedHistoryURLs(fetchHistory);
    expect(first.searchParams.get('historyEventIdFormat')).toBe('string');
    expect(second.searchParams.get('startInternalEventId')).toBe('9007199254740993');
    expect(second.searchParams.get('nextPageToken')).toBe('cGFnZS0y');
    expect(second.searchParams.get('historyEventIdFormat')).toBe('string');
  });

  it('fails the history load when an older server sends an event ID above 2^53 as a JSON number', async () => {
    const fetchHistory = stubHistoryResponses([
      `{"events":[${event('1')}],"nextPageToken":"cGFnZS0y","nextInternalEventId":9007199254740993}`,
      `{"events":[${event('9007199254740993')},${event('9007199254740994')}],`
        + '"nextPageToken":"","nextInternalEventId":9007199254740995}',
    ]);

    await expect(loadNewestHistoryWindow(createHistoryPageLoader('order-1', 'run-1', 0), 0n))
      .rejects.toThrow(/nextInternalEventId .* above 2\^53/);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
    expect(() => historyPageOf(JSON.parse(`{"events":[${event('9007199254740993')}]}`)))
      .toThrow(UnsafeHistoryEventIdError);
  });

  it.each([
    ['missing', ''],
    ['null', ',"nextInternalEventId":null'],
    ['zero', ',"nextInternalEventId":"0"'],
  ])('fails a page whose next page token comes with a %s cursor, after one request', async (_case, cursorJSON) => {
    const fetchHistory = stubHistoryResponses([
      `{"events":[${event('"1"')}],"nextPageToken":"cGFnZS0y"${cursorJSON}}`,
      `{"events":[${event('"2"')}],"nextPageToken":"","nextInternalEventId":"3"}`,
    ]);

    await expect(loadNewestHistoryWindow(createHistoryPageLoader('order-1', 'run-1', 0), 0n))
      .rejects.toThrow(/next page token .*nextInternalEventId/);
    expect(fetchHistory).toHaveBeenCalledTimes(1);
  });

  it('reads a missing or null cursor as 0 only on the last page', () => {
    expect(historyPageOf({ events: [], nextPageToken: '' }).nextInternalEventId).toBe(0n);
    expect(historyPageOf({ events: [], nextInternalEventId: null }).nextInternalEventId).toBe(0n);
  });
});

function event(eventIdJSON: string): string {
  return `{"eventId":${eventIdJSON},"eventTime":null,"type":"StepWaitForCompleted","payload":{}}`;
}

function stubHistoryResponses(bodies: string[]) {
  const pending = [...bodies];
  const fetchHistory = vi.fn(async (_url: string) => new Response(pending.shift() ?? '{"events":[]}'));
  vi.stubGlobal('fetch', fetchHistory);
  return fetchHistory;
}

function requestedHistoryURLs(fetchHistory: ReturnType<typeof stubHistoryResponses>): URL[] {
  return fetchHistory.mock.calls.map(([url]) => new URL(String(url), 'http://dex.test'));
}
