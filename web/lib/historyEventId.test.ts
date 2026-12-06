// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHistoryPageLoader } from './history';
import {
  compareHistoryEventIds,
  formatHistoryEventId,
  historyEventIdOf,
  historyPageOf,
  positiveHistoryEventIdOf,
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
        {"eventId": 12, "eventTime": null, "type": "StepWaitForCompleted", "payload": {}},
        {"eventTime": null, "type": "StepWaitForCompleted", "payload": {}}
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
  });

  it('loads a history page and sends the next start event ID unchanged', async () => {
    const fetchHistory = vi.fn(async () => new Response(
      '{"events":[{"eventId":"9007199254740993","eventTime":null,"type":"StepWaitForCompleted","payload":{}}],'
      + '"nextPageToken":"","nextInternalEventId":"9007199254740994"}',
    ));
    vi.stubGlobal('fetch', fetchHistory);

    const page = await createHistoryPageLoader('order-1', 'run-1', 0)({
      startInternalEventId: 9007199254740993n,
      estimatePageSize: 10,
      nextPageToken: '',
    });

    expect(page.events[0].eventId).toBe(9007199254740993n);
    expect(page.nextInternalEventId).toBe(9007199254740994n);
    const url = new URL(String((fetchHistory.mock.calls[0] as unknown[])[0]), 'http://dex.test');
    expect(url.searchParams.get('startInternalEventId')).toBe('9007199254740993');
  });
});
