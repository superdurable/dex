// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSameCalendarDay } from '@/lib/format';
import type { TimelineRelatedEvent, TimelineSelectedRelations } from '@/lib/timeline';
import { timelineEventFilterStorageKey } from './timelineEventFilter';
import type { FlowHistoryEvent } from '@/lib/types';
import {
  HorizontalTimeline,
  horizontalTimelineLayout,
  labelLineCount,
  labelWithBreakHints,
  labelWidthUnits,
  denseStripHeight,
  endNoteRunWidth,
  tidyStripHeight,
  tidyWordSlotWidth,
  timelineLabelText,
} from './HorizontalTimeline';
import { timelineSlotWidth } from './timelineOverview';
import { timelineLabelModeIntroStorageKey, timelineLabelModeStorageKey } from './timelineLabelModeStorage';

/** Dense lane width at the 1200 px jsdom fallback width, before any event. */
const denseAvailableWidth = 1200 - horizontalTimelineLayout.labelRunWidth.dense;

/** Events in view in Dense mode at the 1200 px jsdom fallback width, for a page of eventCount events. */
function visibleCountFor(eventCount: number): number {
  return Math.floor(denseAvailableWidth / timelineSlotWidth(eventCount, denseAvailableWidth, 'dense'));
}
/** A 1000- or 2000-event page is dense. */
const visibleCount = visibleCountFor(1000);
const visibleCount100 = visibleCountFor(100);

function memoryStorage(entries: Record<string, string> = {}): Storage {
  const values = new Map(Object.entries(entries));
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => { values.delete(key); },
    setItem: (key: string, value: string) => { values.set(key, String(value)); },
  };
}

beforeEach(() => {
  // The intro is dismissed in most tests, so it never covers what they check.
  // Most layout tests measure Dense geometry, so they save Dense.
  vi.stubGlobal('localStorage', memoryStorage({
    [timelineLabelModeIntroStorageKey]: 'true',
    [timelineLabelModeStorageKey]: 'dense',
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function events(count: number): FlowHistoryEvent[] {
  return Array.from({ length: count }, (_, index) => ({
    eventId: BigInt(index + 1),
    eventTime: '2026-10-24T17:00:00Z',
    type: 'StepExecuteCompleted',
    payload: { context: { stepType: 'Charge', stepExecutionId: `Charge-${index + 1}` } },
  }));
}

/** Holds the selection like the Run page does. */
function Harness({
  pageEvents,
  initialEventId,
  relations,
  flowType,
}: {
  pageEvents: FlowHistoryEvent[];
  initialEventId?: number;
  relations?: TimelineSelectedRelations;
  flowType?: string;
}) {
  const [selected, setSelected] = useState<FlowHistoryEvent | null>(
    pageEvents.find((event) => initialEventId !== undefined && event.eventId === BigInt(initialEventId)) ?? null,
  );
  return (
    <HorizontalTimeline
      events={pageEvents}
      selectedEvent={selected}
      onSelectEvent={setSelected}
      relations={relations}
      flowType={flowType}
    />
  );
}

/** A loaded event the panel lists under From (older) or To (newer). */
function loadedRelatedEvent(
  eventId: number,
  relation: TimelineRelatedEvent['relation'],
  kind: TimelineRelatedEvent['kind'] = 'lineage',
): TimelineRelatedEvent {
  return {
    id: `${relation}-${eventId}`,
    kind,
    relation,
    direction: relation === 'wait-for' || relation === 'source' ? 'older' : 'newer',
    stepExecutionId: `Charge-${eventId}`,
    description: `Charge-${eventId} · ${relation}`,
    eventId: BigInt(eventId),
    location: 'loaded',
    elapsedDurationMs: null,
  };
}

/** A Step whose first event the given event decided, so the real relations link the two. */
function startedEvent(eventId: number, sourceEventId: number): FlowHistoryEvent {
  return {
    eventId: BigInt(eventId),
    eventTime: '2026-10-24T17:00:00Z',
    type: 'StepExecuteCompleted',
    payload: {
      context: {
        stepType: 'Ship',
        stepExecutionId: `Ship-${eventId}`,
        fromStepExecutionId: `Charge-${sourceEventId}`,
        fromEventId: sourceEventId,
      },
    },
  };
}

/** A matchMedia stub whose reduced motion answer can change after render. */
function reducedMotionMedia(initialMatches: boolean) {
  const listeners = new Set<() => void>();
  const media = {
    matches: initialMatches,
    media: '(prefers-reduced-motion: reduce)',
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  };
  vi.stubGlobal('matchMedia', () => media);
  return {
    change(matches: boolean) {
      media.matches = matches;
      act(() => listeners.forEach((listener) => listener()));
    },
  };
}

/** A link line's first and last points as [x, y], from its d attribute. */
function linkLineEnds(group: Element): { start: [number, number]; end: [number, number] } {
  const numbers = (group.querySelector('.htl-arc-line')?.getAttribute('d') ?? '').match(/-?\d+(\.\d+)?/g)!.map(Number);
  return { start: [numbers[0], numbers[1]], end: [numbers[numbers.length - 2], numbers[numbers.length - 1]] };
}

function arrowTip(group: Element): [number, number] {
  const [tip] = (group.querySelector('.htl-arc-arrow')?.getAttribute('points') ?? '').split(' ');
  const [x, y] = tip.split(',').map(Number);
  return [x, y];
}

function option(eventId: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[role="option"][data-event-id="${eventId}"]`);
}

describe('horizontal Timeline', () => {
  it('opens on the newest events and renders only the events in view', () => {
    render(<Harness pageEvents={events(1000)} />);
    expect(option(1000)).not.toBeNull();
    expect(option(1)).toBeNull();
    expect(document.querySelectorAll('[role="option"]').length).toBeLessThan(60);
    expect(option(1000)?.getAttribute('aria-label')).toBe('Execute completed, Charge, #1000');
  });

  it('selects an event by click and moves the selection with the keyboard', () => {
    render(<Harness pageEvents={events(100)} />);
    fireEvent.click(option(100)!);
    expect(option(100)?.getAttribute('aria-selected')).toBe('true');

    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    fireEvent.keyDown(strip, { key: 'ArrowLeft' });
    expect(option(99)?.getAttribute('aria-selected')).toBe('true');
    expect(strip.getAttribute('aria-activedescendant')).toBe('htl-event-99');

    fireEvent.keyDown(strip, { key: 'PageUp' });
    expect(option(99 - visibleCount100)?.getAttribute('aria-selected')).toBe('true');

    fireEvent.keyDown(strip, { key: 'Home' });
    expect(option(1)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(strip, { key: 'End' });
    expect(option(100)?.getAttribute('aria-selected')).toBe('true');
  });

  it('moves the view from the overview by keyboard and by pointer', () => {
    render(<Harness pageEvents={events(1000)} />);
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    expect(Number(overview.getAttribute('aria-valuenow'))).toBe(1000 - visibleCount);

    fireEvent.keyDown(overview, { key: 'Home' });
    expect(overview.getAttribute('aria-valuenow')).toBe('0');
    expect(option(1)).not.toBeNull();
    expect(option(1000)).toBeNull();

    // jsdom has no PointerEvent, so give pointer events the mouse event fields they carry.
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1;
    });
    // The plot sits 10 px in from both ends of the 1200 px chart.
    overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
    const clientXAt = (ratio: number) => 10 + ratio * 1180;
    fireEvent.pointerDown(overview, { button: 0, clientX: clientXAt(0.5), pointerId: 1 });
    expect(option(500)).not.toBeNull();
    const first = Math.round(500 - visibleCount / 2) + 1;
    const moved = Math.round(600 - visibleCount / 2) + 1;
    expect(overview.getAttribute('aria-valuetext')).toBe(`Events #${first} to #${first + visibleCount - 1}`);
    fireEvent.pointerUp(overview, { clientX: clientXAt(0.5), pointerId: 1 });

    // Pressing inside the brush keeps where it was grabbed, so the view moves with the pointer without jumping.
    fireEvent.pointerDown(overview, { button: 0, clientX: clientXAt(0.5), pointerId: 1 });
    expect(overview.getAttribute('aria-valuetext')).toBe(`Events #${first} to #${first + visibleCount - 1}`);
    fireEvent.pointerMove(overview, { clientX: clientXAt(0.6), pointerId: 1 });
    expect(overview.getAttribute('aria-valuetext')).toBe(`Events #${moved} to #${moved + visibleCount - 1}`);
    fireEvent.pointerUp(overview, { clientX: clientXAt(0.6), pointerId: 1 });
    fireEvent.pointerMove(overview, { clientX: clientXAt(0.9), pointerId: 1 });
    expect(overview.getAttribute('aria-valuetext')).toBe(`Events #${moved} to #${moved + visibleCount - 1}`);

    fireEvent.keyDown(overview, { key: 'ArrowRight' });
    expect(Number(overview.getAttribute('aria-valuenow'))).toBe(Math.round(601 - visibleCount / 2));
    fireEvent.keyDown(overview, { key: 'End' });
    expect(Number(overview.getAttribute('aria-valuenow'))).toBe(1000 - visibleCount);
  });

  it('marks linked events and leaves related events on other pages to the event panel', () => {
    const relations: TimelineSelectedRelations = {
      links: [{
        kind: 'lineage',
        stepExecutionId: 'Charge-50',
        fromEventId: 46n,
        toEventId: 50n,
        label: 'Charge-50',
        elapsedDurationMs: null,
        lane: 0,
      }],
      stubs: [{
        id: 'stub-older',
        kind: 'lineage',
        relation: 'source',
        direction: 'older',
        stepExecutionId: 'Charge-50',
        description: 'Review-1 WaitFor completed',
        eventId: 2n,
        location: 'other-page',
        elapsedDurationMs: null,
      }],
      related: [],
    };
    render(<Harness pageEvents={events(60).slice(10)} initialEventId={50} relations={relations} />);
    expect(option(46)?.className).toContain('linked');
    expect(document.querySelectorAll('.htl-arc')).toHaveLength(1);

    expect(screen.queryByRole('button', { name: /Review-1 WaitFor completed/ })).toBeNull();
  });

  it('keeps the selection and a link across the window marked on the whole-page overview after the lane scrolls away', () => {
    const relations: TimelineSelectedRelations = {
      links: [{
        kind: 'lineage',
        stepExecutionId: 'Charge-1000',
        fromEventId: 5n,
        toEventId: 1000n,
        label: 'Charge-1000',
        elapsedDurationMs: null,
        lane: 0,
      }],
      stubs: [],
      related: [],
    };
    render(<Harness pageEvents={events(1000)} initialEventId={1000} relations={relations} />);
    expect(document.querySelector('.htl-overview-selection')).not.toBeNull();
    expect(document.querySelectorAll('.htl-overview-linked')).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    expect(option(1000)).toBeNull();
    expect(document.querySelector('.htl-overview-selection')).not.toBeNull();
    expect(document.querySelectorAll('.htl-overview-linked')).toHaveLength(1);
  });

  it('draws a flowing line in from the event the selection came from and out to the event it started', () => {
    const relations: TimelineSelectedRelations = {
      // The page link and the panel's From entry name the same WaitFor, so one line comes in.
      links: [{
        kind: 'condition-wait',
        stepExecutionId: 'Charge-10',
        fromEventId: 8n,
        toEventId: 10n,
        label: 'Charge-10',
        elapsedDurationMs: null,
        lane: 0,
      }],
      stubs: [],
      related: [loadedRelatedEvent(8, 'wait-for', 'condition-wait'), loadedRelatedEvent(12, 'started')],
    };
    render(<Harness pageEvents={events(20)} initialEventId={10} relations={relations} />);
    expect(document.querySelectorAll('.htl-arc')).toHaveLength(2);
    expect(option(8)?.className).toContain('linked');
    expect(option(12)?.className).toContain('linked');

    const incoming = document.querySelector('.htl-arc.is-incoming')!;
    expect(incoming.getAttribute('data-from-event-id')).toBe('8');
    expect(incoming.getAttribute('data-to-event-id')).toBe('10');
    const outgoing = document.querySelector('.htl-arc.is-outgoing')!;
    expect(outgoing.getAttribute('data-from-event-id')).toBe('10');
    expect(outgoing.getAttribute('data-to-event-id')).toBe('12');

    // Each line starts at its source; the arrow sits at its target.
    for (const line of [incoming, outgoing]) {
      const { start, end } = linkLineEnds(line);
      expect(start[0]).toBeLessThan(end[0]);
      expect(arrowTip(line)).toEqual(end);
      expect(line.classList.contains('is-flowing')).toBe(true);
    }
    // Incoming ends left of the selection's center and outgoing starts right of it.
    expect(linkLineEnds(incoming).end[0]).toBeLessThan(linkLineEnds(outgoing).start[0]);
  });

  it('runs a line to the lane edge for a linked event out of view, and its marker scrolls to that event', () => {
    const relations: TimelineSelectedRelations = {
      links: [],
      stubs: [],
      related: [loadedRelatedEvent(5, 'source')],
    };
    render(<Harness pageEvents={events(1000)} initialEventId={1000} relations={relations} />);
    expect(option(5)).toBeNull();
    const line = document.querySelector('.htl-arc.is-incoming')!;
    const { start, end } = linkLineEnds(line);
    // The source end lies flat at the left edge and the arrow points up into the selection.
    expect(start[0]).toBeLessThan(10);
    expect(start[1]).toBeGreaterThan(10);
    expect(arrowTip(line)).toEqual(end);

    const marker = screen.getByRole('button', { name: 'Show linked event #5' });
    expect(marker.className).toContain('is-left');
    expect(marker.className).toContain('is-incoming');
    fireEvent.click(marker);
    expect(option(5)).not.toBeNull();
    expect(option(1000)).toBeNull();
    expect(screen.queryByRole('button', { name: /Show linked event/ })).toBeNull();
  });

  it('shows a linked event the filter hides, faded, with its line end faded too', () => {
    vi.stubGlobal('localStorage', memoryStorage({
      [timelineLabelModeIntroStorageKey]: 'true',
      [timelineEventFilterStorageKey('ChargeFlow')]: JSON.stringify({ hiddenKinds: ['execute'], nameSelections: {} }),
    }));
    const relations: TimelineSelectedRelations = {
      links: [],
      stubs: [],
      related: [loadedRelatedEvent(8, 'source'), loadedRelatedEvent(12, 'started')],
    };
    render(<Harness pageEvents={events(20)} initialEventId={10} relations={relations} flowType="ChargeFlow" />);
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(3);
    expect(option(8)?.className).toContain('is-filtered-out');
    expect(option(8)?.getAttribute('aria-label')).toContain('shown because it is linked to the selected event');
    expect(document.querySelectorAll('.htl-arc.is-filtered-out')).toHaveLength(2);
  });

  it('moves the selection past a linked event the filter hides, by key', () => {
    vi.stubGlobal('localStorage', memoryStorage({
      [timelineLabelModeIntroStorageKey]: 'true',
      [timelineEventFilterStorageKey('ChargeFlow')]: JSON.stringify({ hiddenKinds: ['execute'], nameSelections: {} }),
    }));
    // Even events are WaitFor, which the filter shows; odd events are Execute, which it hides.
    const pageEvents = events(20).map((event) => (
      event.eventId % 2n === 0n ? { ...event, type: 'StepWaitForCompleted' as const } : event
    ));
    const relations: TimelineSelectedRelations = { links: [], stubs: [], related: [loadedRelatedEvent(11, 'started')] };
    render(<Harness pageEvents={pageEvents} initialEventId={10} relations={relations} flowType="ChargeFlow" />);
    expect(option(11)?.className).toContain('is-filtered-out');

    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    fireEvent.keyDown(strip, { key: 'ArrowRight' });
    expect(option(12)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(option(10)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(option(12)?.getAttribute('aria-selected')).toBe('true');
  });

  it('draws one line per edge for a wide fan-out, and the right marker counts every target and scrolls to the nearest', () => {
    const pageEvents = [events(1)[0], ...Array.from({ length: 299 }, (_, offset) => startedEvent(offset + 2, 1))];
    render(<Harness pageEvents={pageEvents} initialEventId={1} />);
    const renderedIds = [...document.querySelectorAll('[role="option"]')].map((node) => Number(node.getAttribute('data-event-id')));
    const lines = document.querySelectorAll('.htl-arc');
    // In-view targets each get a line; the off-window ones share one.
    expect(lines.length).toBeLessThan(renderedIds.length + 2);
    expect(document.querySelectorAll('.htl-arc.is-outgoing').length).toBe(lines.length);

    const marker = document.querySelector<HTMLButtonElement>('.htl-link-edge.is-right')!;
    expect(marker.className).toContain('is-outgoing');
    const nearest = Number(marker.getAttribute('aria-label')!.match(/#(\d+)/)![1]);
    const inViewTargets = document.querySelectorAll('.htl-arc.is-outgoing').length - 1;
    expect(nearest).toBe(inViewTargets + 2);
    expect(marker.querySelector('.htl-link-edge-more')?.textContent).toBe(`+${300 - nearest}`);
    fireEvent.click(marker);
    expect(option(nearest)).not.toBeNull();
    expect(option(nearest)?.getAttribute('aria-selected')).toBe('false');
    expect(document.querySelector('.htl-arc')?.getAttribute('data-from-event-id')).toBe('1');
  });

  it('draws no line when both ends are past one edge, and a flat line when they are past opposite edges', () => {
    const relations: TimelineSelectedRelations = {
      links: [],
      stubs: [],
      related: [loadedRelatedEvent(990, 'source'), loadedRelatedEvent(5, 'source')],
    };
    render(<Harness pageEvents={events(1000)} initialEventId={1000} relations={relations} />);
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    fireEvent.keyDown(overview, { key: 'Home' });
    fireEvent.keyDown(overview, { key: 'PageDown' });
    expect(option(5)).toBeNull();
    expect(option(990)).toBeNull();
    expect(option(1000)).toBeNull();
    const lines = document.querySelectorAll('.htl-arc');
    expect(lines).toHaveLength(1);
    expect(lines[0].getAttribute('data-from-event-id')).toBe('5');
    const { start, end } = linkLineEnds(lines[0]);
    expect(start[1]).toBe(end[1]);
    expect(start[0]).toBeLessThan(end[0]);
    expect(screen.getByRole('button', { name: 'Show linked event #5' }).className).toContain('is-left');
  });

  it('draws the link lines in Tidy mode', () => {
    vi.stubGlobal('localStorage', memoryStorage({
      [timelineLabelModeIntroStorageKey]: 'true',
      [timelineLabelModeStorageKey]: 'tidy',
    }));
    const relations: TimelineSelectedRelations = {
      links: [],
      stubs: [],
      related: [loadedRelatedEvent(8, 'source'), loadedRelatedEvent(12, 'started')],
    };
    render(<Harness pageEvents={events(20)} initialEventId={10} relations={relations} />);
    expect(document.querySelector('.htl-strip')?.getAttribute('data-label-mode')).toBe('tidy');
    expect(document.querySelector('.htl-arc.is-incoming')?.getAttribute('data-from-event-id')).toBe('8');
    expect(document.querySelector('.htl-arc.is-outgoing')?.getAttribute('data-to-event-id')).toBe('12');
  });

  it('skips linked events the filter hides on Page Up, Page Down, Home, and End', () => {
    vi.stubGlobal('localStorage', memoryStorage({
      [timelineLabelModeIntroStorageKey]: 'true',
      [timelineEventFilterStorageKey('ChargeFlow')]: JSON.stringify({ hiddenKinds: ['execute'], nameSelections: {} }),
    }));
    // Odd events are hidden Executes; the first and last are among them.
    const pageEvents = events(19).map((event) => (
      event.eventId % 2n === 0n ? { ...event, type: 'StepWaitForCompleted' as const } : event
    ));
    const relations: TimelineSelectedRelations = {
      links: [],
      stubs: [],
      related: [loadedRelatedEvent(1, 'source'), loadedRelatedEvent(11, 'started'), loadedRelatedEvent(19, 'started')],
    };
    render(<Harness pageEvents={pageEvents} initialEventId={10} relations={relations} flowType="ChargeFlow" />);
    expect(option(1)).not.toBeNull();
    expect(option(19)).not.toBeNull();
    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    fireEvent.keyDown(strip, { key: 'Home' });
    expect(option(2)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(strip, { key: 'End' });
    expect(option(18)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(strip, { key: 'PageUp' });
    expect(option(2)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(strip, { key: 'PageDown' });
    expect(option(18)?.getAttribute('aria-selected')).toBe('true');
  });

  it('starts and stops the flow when the reduced motion setting changes', () => {
    const media = reducedMotionMedia(false);
    const relations: TimelineSelectedRelations = { links: [], stubs: [], related: [loadedRelatedEvent(12, 'started')] };
    render(<Harness pageEvents={events(20)} initialEventId={10} relations={relations} />);
    expect(document.querySelector('.htl-arc')?.classList.contains('is-flowing')).toBe(true);
    media.change(true);
    expect(document.querySelector('.htl-arc')?.classList.contains('is-flowing')).toBe(false);
    media.change(false);
    expect(document.querySelector('.htl-arc')?.classList.contains('is-flowing')).toBe(true);
  });

  it('clears the old lines when the selection moves to an event without links', () => {
    const pageEvents = [events(1)[0], startedEvent(2, 1), events(3)[2]];
    render(<Harness pageEvents={pageEvents} initialEventId={2} />);
    expect(document.querySelector('.htl-arc.is-incoming')?.getAttribute('data-from-event-id')).toBe('1');
    fireEvent.click(option(3)!.querySelector('.htl-dot')!);
    expect(option(3)?.getAttribute('aria-selected')).toBe('true');
    expect(document.querySelectorAll('.htl-arc')).toHaveLength(0);
  });

  it('adds a To line when Live appends a Step the selection started', () => {
    const firstEvents = [events(1)[0], events(2)[1]];
    const { rerender } = render(<Harness pageEvents={firstEvents} initialEventId={1} />);
    expect(document.querySelectorAll('.htl-arc')).toHaveLength(0);
    rerender(<Harness pageEvents={[...firstEvents, startedEvent(3, 1)]} initialEventId={1} />);
    const line = document.querySelector('.htl-arc.is-outgoing')!;
    expect(line.getAttribute('data-from-event-id')).toBe('1');
    expect(line.getAttribute('data-to-event-id')).toBe('3');
  });

  it('keeps link lines static under the reduced motion setting', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('prefers-reduced-motion'),
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }));
    const relations: TimelineSelectedRelations = { links: [], stubs: [], related: [loadedRelatedEvent(12, 'started')] };
    render(<Harness pageEvents={events(20)} initialEventId={10} relations={relations} />);
    const line = document.querySelector('.htl-arc.is-outgoing')!;
    expect(line.classList.contains('is-flowing')).toBe(false);
  });

  it('brings a jumped-to event into view and highlights it', () => {
    const pageEvents = events(1000);
    const { rerender } = render(
      <HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />,
    );
    expect(option(20)).toBeNull();
    rerender(
      <HorizontalTimeline
        events={pageEvents}
        selectedEvent={pageEvents[19]}
        onSelectEvent={() => {}}
        highlightedEventId={20n}
      />,
    );
    expect(option(20)?.className).toContain('jump-highlighted');
    expect(option(20)?.getAttribute('aria-selected')).toBe('true');
  });

  it('labels events with their subject and numbers every tenth event on the axis', () => {
    render(<Harness pageEvents={events(100)} initialEventId={97} />);
    // Each event has its own slanted label; the selected one is emphasized through its event.
    const labels = [...document.querySelectorAll('.htl-event .htl-label')].map((label) => label.textContent);
    expect(labels.length).toBeGreaterThan(1);
    expect(labels.every((label) => label === 'Charge')).toBe(true);
    expect(option(97)?.className).toContain('selected');
    expect(option(97)?.querySelector('.htl-label')?.textContent).toBe('Charge');
    expect(option(97)?.getAttribute('title')).toBe('Charge · #97');
    const axis = [...document.querySelectorAll('.htl-axis-label')].map((label) => label.textContent);
    expect(axis).toContain('#90');
    expect(axis).toContain('#100');
    expect(axis).toContain('#97');
    expect(axis).not.toContain('#96');
  });

  it('keeps a selected older event in view while Live adds newer events', () => {
    const { rerender } = render(
      <HorizontalTimeline events={events(100)} selectedEvent={events(100)[94]} onSelectEvent={() => {}} />,
    );
    expect(option(95)).not.toBeNull();
    rerender(<HorizontalTimeline events={events(160)} selectedEvent={events(160)[94]} onSelectEvent={() => {}} />);
    expect(option(95)).not.toBeNull();
    expect(option(160)).toBeNull();
  });

  it('draws the page as a histogram, by event time when the times spread the events', () => {
    const bars = () => [...document.querySelectorAll('.htl-bar')];
    const total = () => bars().reduce((sum, bar) => sum + Number(bar.getAttribute('data-count')), 0);
    const { rerender } = render(<HorizontalTimeline events={events(1000)} selectedEvent={null} onSelectEvent={() => {}} />);
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    // The fixtures share one timestamp, so the bars follow event order and say so.
    expect(overview.getAttribute('data-axis')).toBe('index');
    expect(total()).toBe(1000);
    expect(bars().length).toBe(Math.floor((1200 - 20) / 7));
    expect(document.querySelector('.htl-head')?.textContent).toContain('#1 · ');
    expect(document.querySelector('.htl-head')?.textContent).toContain(' · #1000');
    expect(document.querySelector('.htl-head')?.textContent).toContain('spaced by event order');
    expect(document.querySelector('.htl-overview-brush')).not.toBeNull();

    // A burst of 900 events, a quiet minute, then 100 more: the gap shows as empty buckets.
    const timed = events(1000).map((event, index) => ({
      ...event,
      eventTime: new Date(Date.parse('2026-10-24T17:00:00Z') + (index < 900 ? index * 10 : 60_000 + index * 10)).toISOString(),
    }));
    rerender(<HorizontalTimeline events={timed} selectedEvent={null} onSelectEvent={() => {}} />);
    expect(overview.getAttribute('data-axis')).toBe('time');
    expect(total()).toBe(1000);
    expect(bars().length).toBeLessThan(Math.floor((1200 - 20) / 7) / 2);
    expect(document.querySelector('.htl-head')?.textContent).toContain('1m 10s');
    expect(document.querySelector('.htl-head')?.textContent).not.toContain('spaced by event order');
  });

  it('gives each event its own wide bar on a short page, by event order when times would crowd them', () => {
    const at = (offsetMs: number) => new Date(Date.parse('2026-10-24T17:00:00Z') + offsetMs).toISOString();
    const bars = () => [...document.querySelectorAll('.htl-bar')];
    // Seven events within 300 ms and one 9 s later would crowd seven bars at the left edge.
    const crowded = events(8).map((event, index) => ({ ...event, eventTime: at(index < 7 ? index * 50 : 9300) }));
    const { rerender } = render(<HorizontalTimeline events={crowded} selectedEvent={null} onSelectEvent={() => {}} />);
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    expect(overview.getAttribute('data-axis')).toBe('index');
    expect(bars()).toHaveLength(8);
    expect(bars().every((bar) => bar.querySelector('rect')?.getAttribute('width') === '20')).toBe(true);
    expect(document.querySelector('.htl-head')?.textContent).toContain('9.3s · spaced by event order');
    // Every event is in view, so there is no brush to move.
    expect(document.querySelector('.htl-overview-brush')).toBeNull();

    // A page that fits the lane draws each bar under its own dot, whatever the event times.
    const spread = events(8).map((event, index) => ({ ...event, eventTime: at(index * 1000) }));
    rerender(<HorizontalTimeline events={spread} selectedEvent={null} onSelectEvent={() => {}} />);
    expect(overview.getAttribute('data-axis')).toBe('index');
    expect(bars()).toHaveLength(8);
    expect(bars().every((bar) => bar.querySelector('rect')?.getAttribute('width') === '20')).toBe(true);
  });

  it('marks failed and retried Steps in red, even in a bar crowded with normal events', () => {
    const pageEvents = events(1000);
    pageEvents[9] = { ...pageEvents[9], type: 'StepExecuteFailed' };
    pageEvents[499] = {
      ...pageEvents[499],
      payload: { context: { stepType: 'Charge', stepExecutionId: 'Charge-500', finalAttempt: 2, lastFailureInfo: { attempt: 1 } } },
    };
    render(<HorizontalTimeline events={pageEvents} selectedEvent={pageEvents[899]} onSelectEvent={() => {}} />);
    const failureBars = [...document.querySelectorAll('.htl-bar.has-failure')];
    expect(failureBars).toHaveLength(2);
    for (const bar of failureBars) {
      expect(Number(bar.getAttribute('data-count'))).toBeGreaterThan(4);
      expect(Number(bar.querySelector('.htl-bar-segment.htl-status-failed')?.getAttribute('height'))).toBeGreaterThanOrEqual(3);
      expect(bar.querySelector('.htl-bar-marker.htl-status-failed')).not.toBeNull();
    }
    expect(document.querySelector('.htl-overview-summary')?.textContent).toMatch(/^#\d+–#\d+ in view · spaced by event order · 2 failures$/);
    expect(document.querySelector('.htl-overview-selection')).not.toBeNull();

    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    expect(option(10)?.querySelector('.htl-dot-badge-retried')).toBeNull();
    expect(screen.getByRole('list', { name: 'Status colors' }).textContent).toContain('Retried after failure');
  });

  it('shows a retried Step in the strip and says which attempt succeeded', () => {
    const pageEvents = events(20);
    pageEvents[14] = {
      ...pageEvents[14],
      payload: { context: { stepType: 'Charge', stepExecutionId: 'Charge-15', finalAttempt: 3 } },
    };
    render(<HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />);
    expect(option(15)?.querySelector('.htl-dot-badge-retried')).not.toBeNull();
    expect(option(15)?.getAttribute('aria-label')).toBe('Execute completed, Charge, succeeded on attempt 3, #15');
    expect(option(14)?.querySelector('.htl-dot-badge-retried')).toBeNull();
  });

  it('describes a bar on hover with its time range, event count, and failures', () => {
    const start = Date.parse('2026-10-24T17:00:00Z');
    const pageEvents = events(40).map((event, index) => ({ ...event, eventTime: new Date(start + index * 1000).toISOString() }));
    pageEvents[0] = {
      ...pageEvents[0],
      payload: { context: { stepType: 'Charge', stepExecutionId: 'Charge-1', finalAttempt: 2 } },
    };
    render(<HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />);
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1;
    });
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.pointerMove(overview, { clientX: 2, pointerId: 1 });
    const tooltip = document.querySelector('.htl-overview-tooltip');
    expect(tooltip?.textContent).toContain('#1 · Charge');
    expect(tooltip?.textContent).toContain('1 retried after a failed attempt');
    expect(tooltip?.querySelector('strong')?.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);
    fireEvent.pointerLeave(overview);
    expect(document.querySelector('.htl-overview-tooltip')).toBeNull();
  });

  it('leaves the view where the reader moved it while the default selection follows Live', () => {
    const { rerender } = render(
      <HorizontalTimeline events={events(100)} selectedEvent={events(100)[99]} isFollowingLatest onSelectEvent={() => {}} />,
    );
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    rerender(
      <HorizontalTimeline events={events(101)} selectedEvent={events(101)[100]} isFollowingLatest onSelectEvent={() => {}} />,
    );
    expect(option(1)).not.toBeNull();
    expect(option(101)).toBeNull();
  });
  it('tints icons by kind family and colors only waiting, failed, and canceled events', () => {
    const at = (second: number) => `2026-10-24T17:00:${String(second).padStart(2, '0')}Z`;
    const step = (stepType: string, id: string) => ({ context: { stepType, stepExecutionId: id } });
    const pageEvents: FlowHistoryEvent[] = [
      { eventId: 1n, eventTime: at(0), type: 'FlowStartedOrContinued', payload: {} },
      { eventId: 2n, eventTime: at(1), type: 'StepWaitForCompleted', payload: step('Review', 'Review-1') },
      { eventId: 3n, eventTime: at(2), type: 'ChannelExternalPublish', payload: { messages: [{ channelName: 'approvals' }] } },
      { eventId: 4n, eventTime: at(3), type: 'StepExecuteCompleted', payload: step('Review', 'Review-1') },
      { eventId: 5n, eventTime: at(4), type: 'StepExecuteFailed', payload: step('Charge', 'Charge-1') },
      { eventId: 6n, eventTime: at(5), type: 'RpcExecutionCompleted', payload: { rpcName: 'getOrder' } },
      { eventId: 7n, eventTime: at(6), type: 'StepWaitForCompleted', payload: step('Ship', 'Ship-1') },
    ];
    render(<HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />);
    const dot = (eventId: number) => option(eventId)?.querySelector('.htl-dot');
    const label = (eventId: number) => option(eventId)?.querySelector('.htl-label')?.textContent;

    // Review-1 moved on to Execute, so its wait is normal; Ship-1 is still waiting.
    expect(dot(2)?.className).toContain('htl-family-step htl-status-normal');
    expect(dot(2)?.querySelector('svg')?.getAttribute('class')).toContain('lucide-hourglass');
    expect(option(2)?.getAttribute('aria-label')).toBe('Waiting for conditions, Review, conditions met, #2');
    expect(option(7)?.getAttribute('aria-label')).toBe('Waiting for conditions, Ship, still waiting, #7');
    expect(dot(7)?.className).toContain('htl-status-waiting');
    expect(dot(3)?.className).toContain('htl-family-input htl-status-normal');
    expect(dot(3)?.querySelector('svg')?.getAttribute('class')).toContain('lucide-send');
    expect(label(3)).toBe('approvals');
    expect(dot(1)?.className).toContain('htl-family-lifecycle');
    expect(dot(5)?.className).toContain('htl-status-failed');
    expect(dot(5)?.querySelector('.htl-dot-badge')).not.toBeNull();
    expect(option(5)?.getAttribute('aria-label')).toBe('Execute failed, Charge, #5');
    expect(label(6)).toBe('getOrder');
    expect(dot(7)?.querySelector('.htl-dot-badge')).toBeNull();
    expect(screen.getByRole('list', { name: 'Event kinds' })).not.toBeNull();
    expect(screen.getByRole('list', { name: 'Status colors' }).textContent).toBe('WaitingFailedCanceledRetried after failure');
  });

  it('marks a wait canceled when the Flow closes, and leaves it uncolored when newer pages exist', () => {
    const wait: FlowHistoryEvent = {
      eventId: 1n,
      eventTime: '2026-10-24T17:00:00Z',
      type: 'StepWaitForCompleted',
      payload: { context: { stepType: 'Ship', stepExecutionId: 'Ship-1' } },
    };
    const closed: FlowHistoryEvent = { eventId: 2n, eventTime: '2026-10-24T17:00:01Z', type: 'FlowClosed', payload: { flowStatus: 6 } };
    const { rerender } = render(<HorizontalTimeline events={[wait, closed]} selectedEvent={null} onSelectEvent={() => {}} />);
    expect(option(1)?.querySelector('.htl-dot')?.className).toContain('htl-status-canceled');
    expect(option(2)?.querySelector('.htl-dot')?.className).toContain('htl-status-canceled');

    rerender(
      <HorizontalTimeline
        events={[wait]}
        selectedEvent={null}
        onSelectEvent={() => {}}
        paging={{ hasOlder: false, hasNewer: true, isLoading: false }}
      />,
    );
    expect(option(1)?.querySelector('.htl-dot')?.className).toContain('htl-status-normal');
  });

  it('keeps the keyboard hint out of sight as the strip description', () => {
    render(<Harness pageEvents={events(100)} />);
    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    const hint = document.getElementById(strip.getAttribute('aria-describedby') ?? '');
    expect(hint?.className).toBe('sr-only');
    expect(hint?.textContent).toContain('Page Up and Page Down move by a screen');
    expect(screen.queryByText('100 events')).toBeNull();
  });

  it('scrolls the lane with sideways swipes and Shift+wheel, and leaves a vertical wheel to the page', () => {
    const onPageWheel = vi.fn();
    render(<div onWheel={onPageWheel}><Harness pageEvents={events(1000)} /></div>);
    document.addEventListener('wheel', onPageWheel);
    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    const wheel = (deltaX: number, deltaY: number, shiftKey = false) => {
      const event = new WheelEvent('wheel', { deltaX, deltaY, shiftKey, bubbles: true, cancelable: true });
      strip.dispatchEvent(event);
      return event;
    };

    // The page scrolls past the lane, so a vertical wheel never gets stuck on it.
    expect(wheel(0, 300).defaultPrevented).toBe(false);
    expect(overview.getAttribute('aria-valuenow')).toBe(String(1000 - visibleCount));
    expect(onPageWheel).toHaveBeenCalled();
    onPageWheel.mockClear();

    // Newest end: scrolling further right is a no-op but still must not reach the page.
    expect(wheel(300, 0).defaultPrevented).toBe(true);
    expect(overview.getAttribute('aria-valuenow')).toBe(String(1000 - visibleCount));

    fireEvent.keyDown(overview, { key: 'Home' });
    expect(wheel(-300, 0).defaultPrevented).toBe(true);
    expect(wheel(0, -300, true).defaultPrevented).toBe(true);
    expect(overview.getAttribute('aria-valuenow')).toBe('0');

    const denseSlotWidth = timelineSlotWidth(1000, denseAvailableWidth, 'dense');
    act(() => { wheel(denseSlotWidth * 5, 0); });
    expect(overview.getAttribute('aria-valuenow')).toBe('5');
    act(() => { wheel(0, denseSlotWidth * 5, true); });
    expect(overview.getAttribute('aria-valuenow')).toBe('10');
    expect(onPageWheel).not.toHaveBeenCalled();
    document.removeEventListener('wheel', onPageWheel);
  });
  it('lets only the dot of each event take clicks, so the space around it never selects its neighbor', () => {
    const designCss = readFileSync('app/v1-design.css', 'utf8');
    const block = (selector: string) => {
      const start = designCss.indexOf(`${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      return designCss.slice(start, designCss.indexOf('}', start));
    };
    expect(block('.htl-event')).toContain('pointer-events: none');
    expect(block('.htl-event .htl-dot')).toContain('pointer-events: auto');

    render(<Harness pageEvents={events(100)} />);
    fireEvent.click(option(94)!.querySelector('.htl-dot')!);
    expect(option(94)?.getAttribute('aria-selected')).toBe('true');
    expect(option(95)?.getAttribute('aria-selected')).toBe('false');
  });

  it('cancels waits that a Step or RPC decision cancels, and Pending records a Flow close interrupted', () => {
    const at = (second: number) => `2026-10-24T17:00:${String(second).padStart(2, '0')}Z`;
    const step = (stepType: string, id: string, from: string) => ({ context: { stepType, stepExecutionId: id, fromStepExecutionId: from } });
    const decide = (eventId: number, id: string, from: string, decision: Record<string, unknown>): FlowHistoryEvent => ({
      eventId: BigInt(eventId),
      eventTime: at(eventId),
      type: 'StepExecuteCompleted',
      payload: { ...step('Decide', id, from), output: { stepDecision: decision } },
    });
    const pageEvents: FlowHistoryEvent[] = [
      { eventId: 1n, eventTime: at(1), type: 'StepWaitForCompleted', payload: step('Ship', 'Ship-1', 'Root-1') },
      { eventId: 2n, eventTime: at(2), type: 'StepWaitForCompleted', payload: step('Notify', 'Notify-1', 'Root-1') },
      { eventId: 3n, eventTime: at(3), type: 'StepWaitForCompleted', payload: step('Notify', 'Notify-2', 'Other-1') },
      { eventId: 4n, eventTime: at(4), type: 'StepWaitForCompleted', payload: step('Audit', 'Audit-1', 'Root-1') },
      decide(5, 'Decide-1', 'Root-1', { cancelStepTypes: ['Ship'], cancelSiblingStepTypes: ['Notify'] }),
      { eventId: 6n, eventTime: at(6), type: 'RpcExecutionCompleted', payload: { rpcName: 'cancelAudit', stepDecision: { cancelStepTypes: ['Audit'] } } },
    ];
    const { rerender } = render(<HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />);
    const dotClass = (eventId: number) => option(eventId)?.querySelector('.htl-dot')?.className;
    expect(dotClass(1)).toContain('htl-status-canceled');
    expect(option(1)?.getAttribute('aria-label')).toBe('Waiting for conditions, Ship, canceled, #1');
    expect(dotClass(2)).toContain('htl-status-canceled');
    // Notify-2 has another parent, so the sibling selector leaves it waiting.
    expect(dotClass(3)).toContain('htl-status-waiting');
    expect(dotClass(4)).toContain('htl-status-canceled');

    const closing: FlowHistoryEvent[] = [
      { eventId: 1n, eventTime: at(1), type: 'StepExecutePending', payload: { ...step('Charge', 'Charge-1', 'Root-1'), phase: 2 } },
      { eventId: 2n, eventTime: at(2), type: 'FlowClosed', payload: { flowStatus: 6 } },
    ];
    rerender(<HorizontalTimeline events={closing} selectedEvent={null} onSelectEvent={() => {}} />);
    expect(dotClass(1)).toContain('htl-status-canceled');
    expect(option(1)?.getAttribute('aria-label')).toBe('Execute running, Charge, interrupted by the Flow close, #1');
    expect(option(2)?.getAttribute('aria-label')).toBe('Flow closed, canceled, #2');
  });

  it('centers a jump once and keeps the reader\'s view across later data refreshes', () => {
    const pageEvents = events(1000);
    const { rerender } = render(
      <HorizontalTimeline events={pageEvents} selectedEvent={pageEvents[49]} highlightedEventId={50n} onSelectEvent={() => {}} />,
    );
    expect(option(50)).not.toBeNull();
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'End' });
    expect(option(1000)).not.toBeNull();

    const refreshed = events(1000);
    rerender(<HorizontalTimeline events={refreshed} selectedEvent={refreshed[49]} highlightedEventId={50n} onSelectEvent={() => {}} />);
    expect(option(1000)).not.toBeNull();
    expect(option(50)).toBeNull();
  });

  it('points the listbox only at a rendered active option', () => {
    render(<Harness pageEvents={events(1000)} initialEventId={1000} />);
    const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
    expect(strip.getAttribute('aria-activedescendant')).toBe('htl-event-1000');

    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    expect(option(1000)).toBeNull();
    expect(strip.getAttribute('aria-activedescendant')).toBeNull();
  });

  it('lists the Channel message deleted kind in the legend', () => {
    render(<Harness pageEvents={events(10)} />);
    expect(screen.getByRole('list', { name: 'Event kinds' }).textContent).toContain('Channel message deleted');
  });
  it('brings an explicit selection into view even when it is the same event the default selection followed', () => {
    function FollowingHarness() {
      const pageEvents = events(1000);
      const [selected, setSelected] = useState<FlowHistoryEvent | null>(null);
      return (
        <HorizontalTimeline
          events={pageEvents}
          selectedEvent={selected ?? pageEvents[999]}
          isFollowingLatest={selected === null}
          onSelectEvent={setSelected}
        />
      );
    }
    render(<FollowingHarness />);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    expect(option(1000)).toBeNull();

    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' }), { key: 'End' });
    expect(option(1000)?.getAttribute('aria-selected')).toBe('true');
    expect(option(1)).toBeNull();
  });

  it('grabs the brush by a grip outside its edge without jumping, and shows the grab cursor there', () => {
    render(<Harness pageEvents={events(1000)} />);
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1;
    });
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    // Client pixels equal chart pixels at the 1200 px fallback width.
    overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
    const brushFill = () => document.querySelector('.htl-overview-brush-fill')!;
    const brushLeft = () => Number(brushFill().getAttribute('x'));
    const brushRight = () => brushLeft() + Number(brushFill().getAttribute('width'));
    // Move the brush mid-track first, so a grip press is not clamped into the brush at either end.
    fireEvent.pointerDown(overview, { button: 0, clientX: 600, pointerId: 1 });
    fireEvent.pointerUp(overview, { clientX: 600, pointerId: 1 });
    const viewText = overview.getAttribute('aria-valuetext');
    const left = brushLeft();
    const right = brushRight();

    for (const gripX of [left - 3, right + 3]) {
      fireEvent.pointerMove(overview, { clientX: gripX, pointerId: 1 });
      expect(overview.classList.contains('is-over-brush')).toBe(true);
      fireEvent.pointerDown(overview, { button: 0, clientX: gripX, pointerId: 1 });
      expect(overview.getAttribute('aria-valuetext')).toBe(viewText);
      fireEvent.pointerMove(overview, { clientX: gripX, pointerId: 1 });
      expect(brushLeft()).toBeCloseTo(left);
      fireEvent.pointerMove(overview, { clientX: gripX + 40, pointerId: 1 });
      expect(brushLeft()).toBeCloseTo(left + 40);
      fireEvent.pointerMove(overview, { clientX: gripX, pointerId: 1 });
      fireEvent.pointerUp(overview, { clientX: gripX, pointerId: 1 });
    }
    fireEvent.pointerMove(overview, { clientX: left - 20, pointerId: 1 });
    expect(overview.classList.contains('is-over-brush')).toBe(false);
  });

  it('never moves a widened brush on press, even when pressed outside the real window', () => {
    render(<Harness pageEvents={events(4000)} />);
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1;
    });
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
    const brushFill = () => document.querySelector('.htl-overview-brush-fill')!;
    const brushLeft = () => Number(brushFill().getAttribute('x'));
    fireEvent.pointerDown(overview, { button: 0, clientX: 600, pointerId: 1 });
    fireEvent.pointerUp(overview, { clientX: 600, pointerId: 1 });
    // The real window spans about 12 px of the 1180 px plot, so the brush is widened to 24 px.
    expect(Number(brushFill().getAttribute('width'))).toBe(24);
    const left = brushLeft();
    const viewText = overview.getAttribute('aria-valuetext');

    const pressX = left + 1;
    fireEvent.pointerDown(overview, { button: 0, clientX: pressX, pointerId: 1 });
    fireEvent.pointerMove(overview, { clientX: pressX, pointerId: 1 });
    expect(overview.getAttribute('aria-valuetext')).toBe(viewText);
    expect(brushLeft()).toBeCloseTo(left);
    fireEvent.pointerMove(overview, { clientX: pressX + 10, pointerId: 1 });
    expect(brushLeft()).toBeCloseTo(left + 10);
    fireEvent.pointerUp(overview, { clientX: pressX + 10, pointerId: 1 });
  });

  it('marks a waiting Step that had a failed attempt as a failure without hiding its status', () => {
    const pageEvents = events(1000);
    pageEvents[500] = {
      ...pageEvents[500],
      type: 'StepWaitForCompleted',
      payload: { context: { stepType: 'Charge', stepExecutionId: 'Charge-501', finalAttempt: 2 } },
    };
    render(<HorizontalTimeline events={pageEvents} selectedEvent={pageEvents[500]} onSelectEvent={() => {}} />);
    const failureBars = [...document.querySelectorAll('.htl-bar.has-failure')];
    expect(failureBars).toHaveLength(1);
    const [bar] = failureBars;
    expect(bar.querySelector('.htl-bar-marker.htl-status-failed')).not.toBeNull();
    // The status color keeps precedence in the bar, and the normal events keep their segment.
    expect(bar.querySelector('.htl-bar-segment.htl-status-waiting')).not.toBeNull();
    expect(bar.querySelector('.htl-bar-segment.htl-status-failed')).toBeNull();
    expect(bar.querySelector('.htl-bar-segment.htl-status-normal')).not.toBeNull();
    expect(document.querySelector('.htl-overview-summary')?.textContent).toMatch(/^#\d+–#\d+ in view · spaced by event order · 1 failure$/);

    const dot = option(501)?.querySelector('.htl-dot');
    expect(dot?.classList.contains('htl-status-waiting')).toBe(true);
    expect(option(501)?.querySelector('.htl-dot-badge-retried')).not.toBeNull();
    expect(option(501)?.getAttribute('aria-label')).toBe('Waiting for conditions, Charge, still waiting, after a failed attempt, #501');
  });

  it('compares the axis ends by the day in the selected timezone', () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = 'America/Los_Angeles';
    try {
      // Both instants share a UTC day, but 01:00 UTC is still the previous day in Los Angeles.
      const morning = Date.parse('2026-11-09T01:00:00Z');
      const evening = Date.parse('2026-11-09T20:00:00Z');
      expect(isSameCalendarDay(morning, evening, 'UTC')).toBe(true);
      expect(isSameCalendarDay(morning, evening, 'local')).toBe(false);
      expect(isSameCalendarDay(Date.parse('2026-11-09T23:30:00Z'), Date.parse('2026-11-10T00:30:00Z'), 'UTC')).toBe(false);
      expect(isSameCalendarDay(Date.parse('2026-11-09T23:30:00Z'), Date.parse('2026-11-10T00:30:00Z'), 'local')).toBe(true);
    } finally {
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it('gives a bar a clock range from monotonic times, even when its event has no timestamp', () => {
    const at = (offsetMs: number) => new Date(Date.parse('2026-10-24T17:00:00Z') + offsetMs).toISOString();
    // Seven events within 300 ms and one 9 s later put the short page on the event-order axis.
    const pageEvents = events(8).map((event, index) => ({ ...event, eventTime: at(index < 7 ? index * 50 : 9300) }));
    pageEvents[2] = { ...pageEvents[2], eventTime: '' };
    render(<HorizontalTimeline events={pageEvents} selectedEvent={null} onSelectEvent={() => {}} />);
    vi.stubGlobal('PointerEvent', class extends MouseEvent {
      pointerId = 1;
    });
    const overview = screen.getByRole('slider', { name: 'Timeline overview' });
    expect(overview.getAttribute('data-axis')).toBe('index');
    overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
    // The page fits the lane, so event #3's bar sits under its dot, at the center of the third slot.
    const slot = timelineSlotWidth(8, denseAvailableWidth, 'dense');
    fireEvent.pointerMove(overview, { clientX: 2.5 * slot, pointerId: 1 });
    const tooltip = document.querySelector('.htl-overview-tooltip');
    expect(tooltip?.textContent).toContain('#3 · Charge');
    expect(tooltip?.querySelector('strong')?.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  describe('selecting from the overview', () => {
    /** Client pixels equal chart pixels at the 1200 px fallback width; the plot is inset 10 px. */
    const clientXAt = (ratio: number) => 10 + ratio * 1180;
    const selectedOptions = () => document.querySelectorAll('[role="option"][aria-selected="true"]');

    function renderOverview(pageEvents: FlowHistoryEvent[]): HTMLElement {
      render(<Harness pageEvents={pageEvents} />);
      vi.stubGlobal('PointerEvent', class extends MouseEvent {
        pointerId = 1;
      });
      const overview = screen.getByRole('slider', { name: 'Timeline overview' });
      overview.getBoundingClientRect = () => ({ left: 0, width: 1200, top: 0, height: 80, right: 1200, bottom: 80, x: 0, y: 0, toJSON: () => ({}) });
      return overview;
    }

    function click(overview: HTMLElement, clientX: number) {
      fireEvent.pointerDown(overview, { button: 0, clientX, pointerId: 1 });
      fireEvent.pointerUp(overview, { clientX, pointerId: 1 });
    }

    it('selects the event of a single-event bar and centers it in the strip', () => {
      // A short page draws one bar per event; event #20 sits at the center of the twentieth of 100 slots.
      const overview = renderOverview(events(100));
      const barX = clientXAt(19.5 / 100);
      fireEvent.pointerMove(overview, { clientX: barX, pointerId: 1 });
      expect(document.querySelector('.htl-overview-tooltip-hint')?.textContent).toBe('Click to select #20');
      expect(overview.classList.contains('is-over-brush')).toBe(false);

      click(overview, barX);
      expect(option(20)?.getAttribute('aria-selected')).toBe('true');
      expect(Number(overview.getAttribute('aria-valuenow'))).toBe(Math.round(19 - visibleCount100 / 2));

      // A bar inside the brush selects too, and the view recenters on the new event.
      const insideX = clientXAt(23.5 / 100);
      fireEvent.pointerMove(overview, { clientX: insideX, pointerId: 1 });
      expect(overview.classList.contains('is-over-brush')).toBe(false);
      click(overview, insideX);
      expect(option(24)?.getAttribute('aria-selected')).toBe('true');
      expect(selectedOptions()).toHaveLength(1);
      expect(Number(overview.getAttribute('aria-valuenow'))).toBe(Math.round(23 - visibleCount100 / 2));
    });

    it('selects the failed event of a multi-event bar', () => {
      // 1,000 events fill 168 bars by event order; the bar holding index 500 holds indexes 500 to 505.
      const pageEvents = events(1000);
      pageEvents[503] = { ...pageEvents[503], type: 'StepExecuteFailed' };
      const overview = renderOverview(pageEvents);
      click(overview, clientXAt(500.5 / 1000));
      expect(option(504)?.getAttribute('aria-selected')).toBe('true');
      expect(selectedOptions()).toHaveLength(1);
      expect(Number(overview.getAttribute('aria-valuenow'))).toBe(Math.round(503 - visibleCount / 2));
    });

    it('moves the view without selecting when the press becomes a drag', () => {
      const overview = renderOverview(events(1000));
      fireEvent.pointerDown(overview, { button: 0, clientX: clientXAt(0.5), pointerId: 1 });
      fireEvent.pointerMove(overview, { clientX: clientXAt(0.6), pointerId: 1 });
      fireEvent.pointerUp(overview, { clientX: clientXAt(0.6), pointerId: 1 });
      expect(selectedOptions()).toHaveLength(0);
      const moved = Math.round(600 - visibleCount / 2) + 1;
      expect(overview.getAttribute('aria-valuetext')).toBe(`Events #${moved} to #${moved + visibleCount - 1}`);

      // A press inside the brush that drags past the click slop is a drag, even if it returns near the press.
      fireEvent.pointerDown(overview, { button: 0, clientX: clientXAt(0.6), pointerId: 1 });
      fireEvent.pointerMove(overview, { clientX: clientXAt(0.6) + 10, pointerId: 1 });
      fireEvent.pointerMove(overview, { clientX: clientXAt(0.6) + 1, pointerId: 1 });
      fireEvent.pointerUp(overview, { clientX: clientXAt(0.6) + 1, pointerId: 1 });
      expect(selectedOptions()).toHaveLength(0);
    });

    it('jumps without selecting when the click lands on empty plot space', () => {
      // A quiet gap in the middle of the time axis leaves bars missing there.
      const start = Date.parse('2026-10-24T17:00:00Z');
      const pageEvents = events(1000).map((event, index) => ({
        ...event,
        eventTime: new Date(start + (index < 500 ? index : index + 500) * 1000).toISOString(),
      }));
      const overview = renderOverview(pageEvents);
      expect(overview.getAttribute('data-axis')).toBe('time');
      const before = overview.getAttribute('aria-valuenow');
      fireEvent.pointerMove(overview, { clientX: clientXAt(0.55), pointerId: 1 });
      expect(document.querySelector('.htl-overview-tooltip')).toBeNull();
      click(overview, clientXAt(0.55));
      expect(selectedOptions()).toHaveLength(0);
      expect(overview.getAttribute('aria-valuenow')).not.toBe(before);
    });

    it('selects the event at the brush center with Enter', () => {
      const overview = renderOverview(events(1000));
      fireEvent.keyDown(overview, { key: 'Home' });
      fireEvent.keyDown(overview, { key: 'Enter' });
      expect(option(Math.floor(visibleCount / 2) + 1)?.getAttribute('aria-selected')).toBe('true');
    });

    it('selects the middle event with Enter when the whole page fits without a brush', () => {
      const overview = renderOverview(events(10));
      expect(document.querySelector('.htl-overview-brush-fill')).toBeNull();
      fireEvent.keyDown(overview, { key: 'Enter' });
      expect(option(6)?.getAttribute('aria-selected')).toBe('true');
      expect(selectedOptions()).toHaveLength(1);
      const description = document.getElementById(overview.getAttribute('aria-describedby') ?? '');
      expect(description?.className).toBe('sr-only');
      expect(description?.textContent).toContain('Enter selects the event at the center of the brush');
    });

    it('never selects or moves the view on a grip press over a bar released without moving', () => {
      // 100 events draw one bar each, so every grip sits over a bar.
      const overview = renderOverview(events(100));
      const brushFill = () => document.querySelector('.htl-overview-brush-fill')!;
      // Move the brush mid-track by keyboard, so neither grip is clamped at an end.
      fireEvent.keyDown(overview, { key: 'Home' });
      fireEvent.keyDown(overview, { key: 'PageDown' });
      const left = Number(brushFill().getAttribute('x'));
      const right = left + Number(brushFill().getAttribute('width'));
      const viewText = overview.getAttribute('aria-valuetext');

      for (const gripX of [left - 2, right + 2]) {
        fireEvent.pointerMove(overview, { clientX: gripX, pointerId: 1 });
        expect(overview.classList.contains('is-over-brush')).toBe(true);
        expect(document.querySelector('.htl-overview-tooltip')).not.toBeNull();
        expect(document.querySelector('.htl-overview-tooltip-hint')).toBeNull();
        fireEvent.pointerDown(overview, { button: 0, clientX: gripX, pointerId: 1 });
        fireEvent.pointerMove(overview, { clientX: gripX + 2, pointerId: 1 });
        fireEvent.pointerUp(overview, { clientX: gripX + 2, pointerId: 1 });
        expect(overview.getAttribute('aria-valuetext')).toBe(viewText);
        expect(selectedOptions()).toHaveLength(0);
      }
    });
  });

  it('says what the run does now at the lane\'s newest end, and selects that event on click', () => {
    const onShowEndNoteEvent = vi.fn();
    const endNote = { label: 'Now · waiting · fires in 2d 6h', eventId: 100n, isOpen: true };
    const { rerender } = render(
      <HorizontalTimeline endNote={endNote} events={events(100)} onSelectEvent={() => {}} onShowEndNoteEvent={onShowEndNoteEvent} selectedEvent={null} />,
    );
    // The note is the link: one click selects the event it describes.
    const note = screen.getByRole('button', { name: 'Now · waiting · fires in 2d 6h' });
    expect(note.getAttribute('title')).toBe('Show event #100');
    fireEvent.click(note);
    expect(onShowEndNoteEvent).toHaveBeenCalledWith(100n);

    // A page that stops before the newest event has no "now" to point at.
    rerender(
      <HorizontalTimeline endNote={endNote} events={events(100)} onSelectEvent={() => {}} paging={{ hasNewer: true, hasOlder: false, isLoading: false }} selectedEvent={null} />,
    );
    expect(document.querySelector('.htl-end-note')).toBeNull();
  });

  it('offers Now, with the live dot, to go back to the newest event of an open run', () => {
    const endNote = { label: 'Now · waiting', eventId: 1000n, isOpen: true };
    render(<HorizontalTimeline endNote={endNote} events={events(1000)} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(screen.queryByRole('button', { name: 'Go to the newest event' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    const now = screen.getByRole('button', { name: 'Go to the newest event' });
    expect(now.textContent).toBe('Now');
    expect(now.querySelector('.live-status-dot')).not.toBeNull();
    fireEvent.click(now);
    expect(option(1000)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Now · waiting' })).not.toBeNull();
  });

  it('draws no end note, no Now button, and reserves no end note room for a closed run', () => {
    window.localStorage.setItem(timelineLabelModeStorageKey, 'tidy');
    const endNote = { label: 'Ended', eventId: 18n, isOpen: false };
    // 18 Tidy slots of 64 px fit 1200 px only when no end note room is reserved.
    expect(18 * 64).toBeLessThanOrEqual(1200);
    expect(18 * 64 + endNoteRunWidth(endNote.label)).toBeGreaterThan(1200);
    const { unmount } = render(<HorizontalTimeline endNote={endNote} events={events(18)} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(option(1)).not.toBeNull();
    expect(screen.getByRole('slider', { name: 'Timeline overview' }).getAttribute('aria-valuemax')).toBe('0');
    expect(document.querySelector('.htl-end-note')).toBeNull();
    unmount();

    render(<HorizontalTimeline endNote={{ ...endNote, eventId: 1000n }} events={events(1000)} onSelectEvent={() => {}} selectedEvent={null} />);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
    expect(screen.queryByRole('button', { name: 'Go to the newest event' })).toBeNull();
    expect(document.querySelector('.htl-end-jump')).toBeNull();
  });

  it.each(['dense', 'tidy'])('shows a page that fits from #1, leaving only the end note\'s own width at the right, in %s mode', (labelMode) => {
    window.localStorage.setItem(timelineLabelModeStorageKey, labelMode);
    const endNote = { label: 'Now · waiting', eventId: 16n, isOpen: true };
    // 16 Tidy slots of 64 px fit 1200 px beside this short note, though not beside a fixed 240 px room.
    expect(16 * 64 + endNoteRunWidth(endNote.label)).toBeLessThanOrEqual(1200);
    render(<HorizontalTimeline endNote={endNote} events={events(16)} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(option(1)).not.toBeNull();
    expect(screen.getByRole('slider', { name: 'Timeline overview' }).getAttribute('aria-valuemax')).toBe('0');
    expect(document.querySelector('.htl-in-view')).toBeNull();
  });

  const labelModeEvents: FlowHistoryEvent[] = [
    ...events(3),
    { eventId: 4n, eventTime: '2026-10-24T17:00:00Z', type: 'StepWaitForCompleted', payload: { context: { stepType: 'AwaitNextWindow', stepExecutionId: 'Await-1' } } },
  ];
  const labelTexts = () => [...document.querySelectorAll('.htl-event .htl-label')].map((label) => label.textContent);
  const timelineStrip = () => screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });

  it('opens in Tidy mode when the browser has no saved choice', () => {
    window.localStorage.removeItem(timelineLabelModeStorageKey);
    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('tidy');
    expect(screen.getByRole('button', { name: 'Tidy' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a saved Dense choice and gives every event its own label slanted at 30 degrees', () => {
    window.localStorage.setItem(timelineLabelModeStorageKey, 'dense');
    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(labelTexts()).toEqual(['Charge', 'Charge', 'Charge', 'AwaitNextWindow']);
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('dense');
    expect(timelineStrip().style.getPropertyValue('--htl-label-angle')).toBe('-30deg');
    expect(screen.getByRole('button', { name: 'Dense' }).getAttribute('aria-pressed')).toBe('true');
    expect(readFileSync('app/v1-design.css', 'utf8')).toContain('rotate(var(--htl-label-angle, -30deg))');
    // The mode tabs sit in the head row just before Filter and Legend, so the lane keeps its full width.
    const modeTabs = screen.getByRole('group', { name: 'Timeline labels' });
    expect(modeTabs.closest('.htl-head')).not.toBeNull();
    expect(modeTabs.closest('.htl-lane')).toBeNull();
    expect(modeTabs.nextElementSibling?.classList.contains('htl-filter')).toBe(true);
    expect(modeTabs.nextElementSibling?.nextElementSibling?.classList.contains('htl-legend-fold')).toBe(true);
  });

  it.each(['dense', 'tidy'])('shows no cut label for an event scrolled past the left edge in %s mode', (labelMode) => {
    window.localStorage.setItem(timelineLabelModeStorageKey, labelMode);
    render(<Harness pageEvents={events(1000)} />);
    const rendered = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const slotWidth = Number.parseFloat(timelineStrip().style.getPropertyValue('--htl-slot-width'));
    const pastLeftEdge = rendered.filter((option) => Number.parseFloat(option.style.left) + slotWidth / 2 < 0);
    expect(pastLeftEdge.length).toBeGreaterThan(0);
    pastLeftEdge.forEach((option) => expect(option.querySelector('.htl-label')).toBeNull());
    expect(option(1000)?.querySelector('.htl-label')?.textContent).toBe('Charge');
  });

  it('gives every event its own straight label in words in Tidy mode', () => {
    window.localStorage.setItem(timelineLabelModeStorageKey, 'tidy');
    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(labelTexts()).toEqual(['Charge', 'Charge', 'Charge', 'Await Next Window']);
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('tidy');
    expect(timelineStrip().style.getPropertyValue('--htl-label-angle')).toBe('');
    expect(document.querySelector('[data-event-id="4"]')?.getAttribute('title')).toBe('AwaitNextWindow · #4');
  });

  it('switches between Dense and Tidy from the mode tabs and remembers the choice', () => {
    window.localStorage.setItem(timelineLabelModeStorageKey, 'dense');
    const { unmount } = render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tidy' }));
    expect(labelTexts()).toEqual(['Charge', 'Charge', 'Charge', 'Await Next Window']);
    expect(screen.getByRole('button', { name: 'Tidy' }).getAttribute('aria-pressed')).toBe('true');
    expect(window.localStorage.getItem(timelineLabelModeStorageKey)).toBe('tidy');
    unmount();

    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('tidy');
    fireEvent.click(screen.getByRole('button', { name: 'Dense' }));
    expect(labelTexts()).toEqual(['Charge', 'Charge', 'Charge', 'AwaitNextWindow']);
    expect(window.localStorage.getItem(timelineLabelModeStorageKey)).toBe('dense');
  });

  it('introduces the label modes once, until the reader dismisses the note', () => {
    window.localStorage.removeItem(timelineLabelModeIntroStorageKey);
    const onSelectEvent = vi.fn();
    const { unmount } = render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={onSelectEvent} selectedEvent={null} />);
    const intro = screen.getByRole('note', { name: 'Timeline label modes' });
    expect(intro.textContent).toContain('Dense');
    expect(intro.textContent).toContain('Tidy');
    // The note sits above the overview and the lane, in the page flow, so it covers no event.
    expect(intro.closest('.htl-lane')).toBeNull();
    expect(intro.compareDocumentPosition(screen.getByRole('slider', { name: 'Timeline overview' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Timeline labels' }).getAttribute('aria-describedby')).toBe(intro.id);
    fireEvent.click(option(2)!);
    expect(onSelectEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: 2n }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('note', { name: 'Timeline label modes' })).toBeNull();
    expect(window.localStorage.getItem(timelineLabelModeIntroStorageKey)).toBe('true');
    unmount();

    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(screen.queryByRole('note', { name: 'Timeline label modes' })).toBeNull();
  });

  it('closes the intro when the reader picks a mode', () => {
    window.localStorage.removeItem(timelineLabelModeIntroStorageKey);
    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Tidy' }));
    expect(screen.queryByRole('note', { name: 'Timeline label modes' })).toBeNull();
    expect(window.localStorage.getItem(timelineLabelModeIntroStorageKey)).toBe('true');
  });

  it('opens in Tidy mode without the intro when storage fails', () => {
    const failingStorage = memoryStorage();
    failingStorage.getItem = () => { throw new Error('storage blocked'); };
    failingStorage.setItem = () => { throw new Error('storage blocked'); };
    vi.stubGlobal('localStorage', failingStorage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<HorizontalTimeline events={labelModeEvents} onSelectEvent={() => {}} selectedEvent={null} />);
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('tidy');
    expect(screen.queryByRole('note', { name: 'Timeline label modes' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Dense' }));
    expect(timelineStrip().getAttribute('data-label-mode')).toBe('dense');
    warn.mockRestore();
  });

  it('moves the selection with J and K and time travels with T from anywhere on the page', () => {
    const onTimeTravelFromEvent = vi.fn();
    render(<div><input aria-label="Notes" /><HarnessWithTimeTravel onTimeTravelFromEvent={onTimeTravelFromEvent} /></div>);
    fireEvent.keyDown(document.body, { key: 'j' });
    expect(option(9)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.body, { key: 'k' });
    expect(option(10)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(document.body, { key: 't' });
    expect(onTimeTravelFromEvent).toHaveBeenCalledWith(expect.objectContaining({ eventId: 10n }));
    // Typing in a field keeps its letters.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Notes' }), { key: 'j' });
    expect(option(10)?.getAttribute('aria-selected')).toBe('true');
  });
});

/** Holds the selection, starting on the newest event, and passes time travel through. */
function HarnessWithTimeTravel({ onTimeTravelFromEvent }: { onTimeTravelFromEvent: (event: FlowHistoryEvent) => void }) {
  const pageEvents = events(10);
  const [selected, setSelected] = useState<FlowHistoryEvent | null>(pageEvents[9]);
  return (
    <HorizontalTimeline
      events={pageEvents}
      onSelectEvent={setSelected}
      onTimeTravelFromEvent={onTimeTravelFromEvent}
      selectedEvent={selected}
    />
  );
}

describe('horizontal Timeline layout', () => {
  describe('one x mapping for the lane, its labels, and its overview', () => {
    const laneCenter = (eventId: number) => {
      const dot = option(eventId)!;
      return Number.parseFloat(dot.style.left) + Number.parseFloat(dot.parentElement!.style.getPropertyValue('--htl-slot-width')) / 2;
    };

    it('draws each overview bar of a page that fits under its own dot, with no window to move', () => {
      render(<Harness pageEvents={events(12)} />);
      const bars = [...document.querySelectorAll('.htl-bar')];
      expect(bars).toHaveLength(12);
      bars.forEach((bar, index) => {
        const rect = bar.querySelector('rect:last-of-type')!;
        const center = Number(rect.getAttribute('x')) + Number(rect.getAttribute('width')) / 2;
        expect(center).toBeCloseTo(laneCenter(index + 1), 0);
      });
      expect(document.querySelector('.htl-overview-brush')).toBeNull();
    });

    it('draws the overview above the lane', () => {
      render(<Harness pageEvents={events(12)} />);
      const overview = screen.getByRole('slider', { name: 'Timeline overview' });
      const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
      expect(overview.compareDocumentPosition(strip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('dims the page outside the window of a lane that scrolls', () => {
      render(<Harness pageEvents={events(1000)} />);
      const fill = document.querySelector('.htl-overview-brush-fill')!;
      const outside = [...document.querySelectorAll('.htl-overview-outside')];
      expect(outside).toHaveLength(2);
      expect(Number(outside[0].getAttribute('width'))).toBeCloseTo(Number(fill.getAttribute('x')), 0);
    });
  });

  describe('lane density', () => {
    it('sizes the Dense label band to the longest label on the page, up to the widest label', () => {
      const short = denseStripHeight(['SyncBatch', 'Checkpoint']);
      const long = denseStripHeight(['StoreGeneratedCustomerMessageStep']);
      expect(short).toBeLessThan(long);
      expect(denseStripHeight(['x'.repeat(200)])).toBe(denseStripHeight(['x'.repeat(100)]));
      // At 30 degrees a label rises half as far as its length: 280 / 2 for the widest, 8 / 2 for an empty one.
      expect(denseStripHeight(['x'.repeat(100)]) - denseStripHeight([])).toBe(280 / 2 - 8 / 2);
      render(<Harness pageEvents={events(1000)} />);
      const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
      expect(strip.style.height).toBe(`${denseStripHeight(['Charge'])}px`);
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
      expect(strip.style.height).toBe(`${denseStripHeight(['Charge'])}px`);
    });

    it('sizes the Tidy label band to the page\'s tallest wrapped label, up to three lines', () => {
      const oneLine = tidyStripHeight(['Sync Batch', 'Checkpoint'], 120);
      const twoLines = tidyStripHeight(['Call Single Attempt Tool'], 120);
      expect(oneLine).toBeLessThan(twoLines);
      expect(tidyStripHeight(['x'.repeat(200)], 88)).toBe(tidyStripHeight(['x'.repeat(100)], 88));
      window.localStorage.setItem(timelineLabelModeStorageKey, 'tidy');
      render(<Harness pageEvents={events(1000)} />);
      const strip = screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
      const height = strip.style.height;
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
      expect(strip.style.height).toBe(height);
    });

    it('counts each East Asian wide or fullwidth character as two label characters', () => {
      expect(labelWidthUnits('Review')).toBe(6);
      expect(labelWidthUnits('审核步骤')).toBe(8);
      expect(labelWidthUnits('Ｒｅｖｉｅｗ')).toBe(12);
      expect(labelWidthUnits('\uAC80\uD1A0-1')).toBe(6);
      expect(labelWidthUnits('𠀀')).toBe(2);
      expect(labelLineCount('审核步骤审核步骤', 80)).toBe(2);
      expect(labelLineCount('Review', 80)).toBe(1);
    });

    it('wraps labels word by word and breaks a word wider than its column', () => {
      expect(labelLineCount('Run Model', 80)).toBe(1);
      expect(labelLineCount('Lookup Order', 80)).toBe(1);
      expect(labelLineCount('Lookup Payment', 80)).toBe(2);
      expect(labelLineCount('Lookup Payment Intent', 80)).toBe(3);
      expect(labelLineCount('Send To Quanzhenglong', 80)).toBe(3);
      expect(labelLineCount('Issue Payment Processor Refund Now', 80)).toBe(3);
    });

    it('splits a word wider than its column into even parts with soft hyphens', () => {
      expect(labelWithBreakHints('Send To Quanzhenglong', 96)).toBe('Send To Quanzhenglong');
      expect(labelWithBreakHints('Send To Quanzhenglong', 72)).toBe('Send To Quanzhe\u00ADnglong');
      expect(labelWithBreakHints('NotifyQuanzhenglongWorkspaceAdmins', 88)).toBe('NotifyQuanzh\u00ADenglongWorks\u00ADpaceAdmins');
      expect(labelWithBreakHints('审核步骤审核步骤审核步骤', 88)).toBe('审核步骤审核步骤审核步骤');
    });

    it('shows identifiers as words and keeps text that already has spaces', () => {
      expect(timelineLabelText('send_user_message')).toBe('Send User Message');
      expect(timelineLabelText('lookup_payment_intent')).toBe('Lookup Payment Intent');
      expect(timelineLabelText('CallSingleAttemptTool')).toBe('Call Single Attempt Tool');
      expect(timelineLabelText('SendToQuanzhenglong')).toBe('Send To Quanzhenglong');
      expect(timelineLabelText('HTTPRequestStep')).toBe('HTTP Request Step');
      expect(timelineLabelText('order-sync')).toBe('Order Sync');
      expect(timelineLabelText('RunModel')).toBe('Run Model');
      expect(timelineLabelText('Charge')).toBe('Charge');
      expect(timelineLabelText('Flow started')).toBe('Flow started');
      expect(timelineLabelText('审核步骤')).toBe('审核步骤');
      expect(timelineLabelText('order_total, customer_id')).toBe('Order Total, Customer Id');
    });

    it('spreads a short Dense page and packs a long one to the narrowest slot that keeps slanted labels apart', () => {
      expect(timelineSlotWidth(5, 1000, 'dense')).toBe(120);
      expect(timelineSlotWidth(12, 1000, 'dense')).toBe(83);
      expect(timelineSlotWidth(25, 1000, 'dense')).toBe(40);
      expect(timelineSlotWidth(100, 1000, 'dense')).toBe(36);
      expect(timelineSlotWidth(1000, 1000, 'dense')).toBe(36);
    });

    it('widens a Tidy page\'s slot so its longest word stays whole, up to the Tidy max', () => {
      const wordSlot = tidyWordSlotWidth(['Checkpoint', 'Sync Batch']);
      const slot = timelineSlotWidth(1000, 1000, 'tidy', wordSlot);
      expect(slot).toBeGreaterThan(64);
      expect(labelWithBreakHints('Checkpoint', slot - 6)).toBe('Checkpoint');
      // Dense ignores the Tidy word width.
      expect(timelineSlotWidth(1000, 1000, 'dense')).toBe(36);
      // A word past the 160 px cap still breaks with soft hyphens.
      const longWord = 'NotifyQuanzhenglongWorkspaceAdministrators';
      const cappedSlot = timelineSlotWidth(1000, 1000, 'tidy', tidyWordSlotWidth([longWord]));
      expect(cappedSlot).toBe(160);
      expect(labelWithBreakHints(longWord, cappedSlot - 6)).toContain('­');
      // Wide-character words wrap anywhere and never widen the slot.
      expect(tidyWordSlotWidth(['审核步骤审核步骤审核步骤'])).toBe(6);
    });

    it('keeps "Checkpoint" whole in a long Tidy page and keeps the slot while scrolling', () => {
      window.localStorage.setItem(timelineLabelModeStorageKey, 'tidy');
      const pageEvents = events(1000).map((event) => (event.eventId % 10n === 0n
        ? { ...event, payload: { context: { stepType: 'Checkpoint', stepExecutionId: `Checkpoint-${event.eventId}` } } }
        : { ...event, payload: { context: { stepType: 'SyncBatch', stepExecutionId: `SyncBatch-${event.eventId}` } } }));
      render(<Harness pageEvents={pageEvents} />);
      const timelineStrip = () => screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' });
      expect(option(1000)?.querySelector('.htl-label')?.textContent).toBe('Checkpoint');
      const slotWidth = timelineStrip().style.getPropertyValue('--htl-slot-width');
      fireEvent.keyDown(screen.getByRole('slider', { name: 'Timeline overview' }), { key: 'Home' });
      expect(timelineStrip().style.getPropertyValue('--htl-slot-width')).toBe(slotWidth);
      expect(option(10)?.querySelector('.htl-label')?.textContent).toBe('Checkpoint');
    });

    it('spreads a short Tidy page and packs a long one to the narrowest slot that keeps label columns readable', () => {
      expect(timelineSlotWidth(5, 1000, 'tidy')).toBe(160);
      expect(timelineSlotWidth(8, 1000, 'tidy')).toBe(125);
      expect(timelineSlotWidth(25, 1000, 'tidy')).toBe(64);
      expect(timelineSlotWidth(1000, 1000, 'tidy')).toBe(64);
    });
  });
});
