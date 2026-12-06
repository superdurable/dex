// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// The only reader of optional retained-history and related-event history fields.

import { positiveHistoryEventIdOf, type HistoryEventId } from './historyEventId';
import { positiveRunAttempt } from './timeTravel';
import type { FlowHistoryEvent } from './types';

/** An inclusive range of event IDs. */
export interface EventIdRange {
  firstEventId: HistoryEventId;
  lastEventId: HistoryEventId;
}

/** What a history page response reports about the retained history window. */
export interface ReportedRetainedHistory {
  /** The pruned event IDs, or undefined when the Server reports no gap. */
  prunedEventIdRange?: EventIdRange;
}

/**
 * Chooses the pruned range: a reported range is authoritative, and the inference fills in otherwise.
 *
 * Returns undefined when neither the Server nor the oldest retained events show a gap.
 */
export function prunedEventIdRangeOf(
  reported: ReportedRetainedHistory | undefined,
  oldestRetainedEvents: FlowHistoryEvent[],
): EventIdRange | undefined {
  // A report of no gap does not hide a gap the oldest retained events show.
  return reported?.prunedEventIdRange ?? inferPrunedEventIdRange(oldestRetainedEvents);
}

/**
 * Reads the retained-history boundary of a history page response.
 *
 * Returns undefined unless the response carries a positive **firstRetainedEventId** or a valid
 * **prunedEventIdRange**, so zero values from a Server without the fields keep the inference.
 */
export function reportedRetainedHistoryOf(page: unknown): ReportedRetainedHistory | undefined {
  const response = record(page);
  const range = record(response.prunedEventIdRange);
  const firstEventId = positiveHistoryEventIdOf(range.startEventId ?? range.start);
  const lastEventId = positiveHistoryEventIdOf(range.endEventId ?? range.end);
  if (firstEventId !== undefined && lastEventId !== undefined && firstEventId <= lastEventId) {
    return { prunedEventIdRange: { firstEventId, lastEventId } };
  }
  const firstRetainedEventId = positiveHistoryEventIdOf(response.firstRetainedEventId);
  if (firstRetainedEventId === undefined) return undefined;
  // FlowStart (event 1) is always retained, so only a later first event implies a gap.
  return firstRetainedEventId > 2n
    ? { prunedEventIdRange: { firstEventId: 2n, lastEventId: firstRetainedEventId - 1n } }
    : {};
}

/** The event ID of the WaitFor completion that an Execute event consumed. */
export function waitForCompletedEventIdOf(event: FlowHistoryEvent): HistoryEventId | undefined {
  return positiveHistoryEventIdOf(record(event.payload.context).waitForCompletedEventId);
}

/** The time of the WaitFor completion that an Execute event consumed. */
export function waitForCompletedTimeOf(event: FlowHistoryEvent): string | undefined {
  const value = record(event.payload.context).waitForCompletedTime;
  return typeof value === 'string' && value ? value : undefined;
}

/** The event ID of the decision that started the Step execution of its first event. */
export function decidingEventIdOf(event: FlowHistoryEvent): HistoryEventId | undefined {
  return positiveHistoryEventIdOf(record(event.payload.context).fromEventId);
}

/**
 * Heuristic: server-zd keeps FlowStart and numbers events contiguously,
 * so a gap after FlowStart means pruning.
 *
 * Returns undefined for a gap before a Time Travel fork or another run attempt's event, and for
 * Servers without run attempts, whose event IDs are not contiguous.
 */
export function inferPrunedEventIdRange(oldestEvents: FlowHistoryEvent[]): EventIdRange | undefined {
  const [flowStart, nextEvent] = oldestEvents;
  if (!flowStart || !nextEvent) return undefined;
  if (flowStart.eventId !== 1n || flowStart.type !== 'FlowStartedOrContinued') return undefined;
  const flowStartRunAttempt = positiveRunAttempt(flowStart.runAttempt);
  if (flowStartRunAttempt === 0 || positiveRunAttempt(nextEvent.runAttempt) !== flowStartRunAttempt) {
    return undefined;
  }
  if (nextEvent.type === 'TimeTravelFork' || nextEvent.eventId <= 2n) return undefined;
  return { firstEventId: 2n, lastEventId: nextEvent.eventId - 1n };
}

export function isEventIdInRange(range: EventIdRange | undefined, eventId: HistoryEventId): boolean {
  return range !== undefined && eventId >= range.firstEventId && eventId <= range.lastEventId;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}
