// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, configure, within, fireEvent, getConfig, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreferencesProvider } from '@/app/providers';
import { useWebCatalog, WebCatalogProvider } from '@/app/catalog/WebCatalogProvider';
import {
  historyPageResponseJSON,
  historyTestServer,
  historyTestServerResponse,
  sequentialStepHistory,
  stepEvent,
  type HistoryTestServer,
} from '@/lib/historyTestServer';
import type { ActiveStepExecution, FlowHistoryEvent, FlowState, FlowSummary, HistoryPage } from '@/lib/types';
import { sessionTaskQueue } from '../agents/sessionFork';
import { RUN_COPY } from '../workspace/runCopy';
import { RunDetailsPage } from './RunDetailsPage';

// React Flow needs layout APIs that jsdom lacks, so the graph reports the events it receives.
vi.mock('./details/ExecutionGraph', () => ({
  ExecutionGraph: ({ events, hasEarlierEvents }: { events: FlowHistoryEvent[]; hasEarlierEvents?: boolean }) => (
    <div
      data-testid="execution-graph"
      data-event-ids={`${events[0]?.eventId}..${events.at(-1)?.eventId}`}
      data-has-earlier-events={String(hasEarlierEvents ?? false)}
    />
  ),
}));

const emptyState: FlowState = {
  flowConfig: {},
  attributes: [],
  activeStepExecutions: [],
  queuedSteps: [],
  pendingChannelMessages: {},
  completedSteps: [],
};

function summary(runAttempt: number): FlowSummary {
  return {
    flowId: 'order-1',
    runId: 'run-1',
    firstRunId: 'run-1',
    requestId: 'request-1',
    flowType: 'OrderFlow',
    flowStatus: 'Running',
    flowStatusCode: 1,
    startTime: '2026-10-24T17:00:00Z',
    closeTime: null,
    runAttempt,
  };
}

function historyEvent(eventId: number, runAttempt: number, type: FlowHistoryEvent['type']): FlowHistoryEvent {
  return { eventId: BigInt(eventId), eventTime: '2026-10-24T17:00:00Z', type, payload: {}, runAttempt };
}

const firstAttemptLineage = [
  historyEvent(1, 1, 'FlowStartedOrContinued'),
  stepEvent(2, 'StepWaitForCompleted', { stepExecutionId: 'Charge-1' }),
  historyEvent(3, 1, 'ChannelExternalDelete'),
];
const secondAttemptLineage = [
  historyEvent(1, 1, 'FlowStartedOrContinued'),
  historyEvent(4, 2, 'TimeTravelFork'),
];

interface FakeDex {
  fetch: ReturnType<typeof vi.fn>;
  historyRequests: URLSearchParams[];
  /** Live long polls; the newest-event probe waits from event 1 and is not counted. */
  waitRequests: URLSearchParams[];
  timeTravelRequests: Record<string, unknown>[];
  timeTravel: () => void;
}

/** Serves a lineage with server-zd paging: events at or after the cursor, at most one page. */
function lineagePage(lineage: FlowHistoryEvent[], params: URLSearchParams): unknown {
  const requested = BigInt(params.get('startInternalEventId') ?? '0');
  const start = requested > 1n ? requested : 1n;
  const size = Number(params.get('estimatePageSize') || '100');
  const matching = lineage.filter((event) => event.eventId >= start);
  const events = matching.slice(0, size);
  const page: HistoryPage = {
    events,
    nextPageToken: matching.length > size ? String(events[events.length - 1].eventId) : '',
    nextInternalEventId: events.length > 0 ? events[events.length - 1].eventId + 1n : start,
  };
  return historyPageResponseJSON(page);
}

function isNewestEventProbe(url: URL): boolean {
  return url.pathname === '/api/flows/wait' && url.searchParams.get('nextInternalEventId') === '1';
}

function fakeDex(): FakeDex {
  let currentRunAttempt = 1;
  let releaseWait: (() => void) | null = null;
  const historyRequests: URLSearchParams[] = [];
  const waitRequests: URLSearchParams[] = [];
  const timeTravelRequests: Record<string, unknown>[] = [];
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://dex.test');
    if (url.pathname === '/api/flows/summary') return json(summary(currentRunAttempt));
    if (url.pathname === '/api/flows/state') return json(emptyState);
    if (url.pathname === '/api/flows/time-travel') {
      timeTravelRequests.push(JSON.parse(String(init?.body)));
      return json({ runId: 'run-1', runAttempt: 3 });
    }
    if (url.pathname === '/api/flows/history') {
      historyRequests.push(url.searchParams);
      const requestedRunAttempt = Number(url.searchParams.get('runAttempt') ?? '0');
      const lineage = requestedRunAttempt === 1 || currentRunAttempt === 1 ? firstAttemptLineage : secondAttemptLineage;
      return json(lineagePage(lineage, url.searchParams));
    }
    if (isNewestEventProbe(url)) {
      const lineage = currentRunAttempt === 1 ? firstAttemptLineage : secondAttemptLineage;
      return json({ eventAvailable: true, availableInternalEventId: String(lineage.at(-1)?.eventId) });
    }
    if (url.pathname === '/api/flows/wait') {
      waitRequests.push(url.searchParams);
      await new Promise<void>((resolve, reject) => {
        releaseWait = resolve;
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
      return json({ eventAvailable: true });
    }
    throw new Error(`unexpected request ${input}`);
  });
  return {
    fetch: fetchMock,
    historyRequests,
    waitRequests,
    timeTravelRequests,
    timeTravel: () => {
      currentRunAttempt = 2;
      releaseWait?.();
    },
  };
}

function renderRun(initialEntry = '/v1/flows/order-1/run-1') {
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <PreferencesProvider>
        <RunDetailsPage
         
          flowId="order-1"
          runId="run-1"
          runPath={(runID) => `/v1/flows/order-1/${runID}`}
        />
      </PreferencesProvider>
    </MemoryRouter>,
  );
}

/** Reads the latest event number from the run's details popover, opening it when closed. */
function latestEventNumber(): string {
  if (!document.querySelector('[data-fact="events"]')) {
    const button = screen.queryByRole('button', { name: /^Run details for / });
    if (button) fireEvent.click(button);
  }
  const value = document.querySelector('[data-fact="events"] dd')?.textContent ?? '';
  return value === 'None yet' ? '' : value;
}

/** Pausing and resuming Live reads the run again, which replaced the Refresh button. */
function refreshByResumingLive() {
  toggleLive();
  toggleLive();
}

/** Pauses Live when it is on, or resumes it when updates are paused. */
function toggleLive() {
  fireEvent.click(screen.getByRole('button', { name: /^Live: |^Updates paused/ }));
}

/** Opens the run's details popover, where the run facts and ID copy buttons live. */
async function openRunFacts() {
  fireEvent.click(await screen.findByRole('button', { name: /^Run details for / }));
  return screen.findByRole('dialog', { name: 'Run details' });
}

function eventsRange(): string {
  return document.querySelector('.run-events-range')?.textContent ?? '';
}

function pageButton(name: 'Back' | 'Latest page' | 'Newer page' | 'Older page' | 'Oldest page'): HTMLButtonElement {
  return screen.getByRole('button', { name }) as HTMLButtonElement;
}

/** Each entry is [Latest page, Newer page, Older page, Oldest page] disabled. */
function pageButtonsDisabled(): boolean[] {
  return (['Latest page', 'Newer page', 'Older page', 'Oldest page'] as const).map((name) => pageButton(name).disabled);
}

/** Each pair is [startInternalEventId, estimatePageSize]. */
function historyReads(requests: URLSearchParams[]): Array<[string | null, string | null]> {
  return requests.map((params) => [params.get('startInternalEventId'), params.get('estimatePageSize')]);
}

function memoryStorage(entries: Record<string, string>): Storage {
  const values = new Map(Object.entries(entries));
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

beforeEach(() => {
  // The overview tab avoids layout APIs that jsdom does not implement.
  vi.stubGlobal('localStorage', memoryStorage({ 'dex.run.selected-tab': 'overview' }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('run attempts on the run page', () => {
  it('reloads the newest history window when time travel creates a new run attempt with the same run ID', async () => {
    const dex = fakeDex();
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    // A run on its first attempt offers no attempt picker.
    await waitFor(() => expect(latestEventNumber()).toBe('#3'));
    expect(screen.queryByRole('combobox', { name: 'Run attempt' })).toBeNull();
    await waitFor(() => expect(dex.waitRequests).toHaveLength(1));

    dex.timeTravel();

    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Run attempt' }) as HTMLSelectElement).value).toBe('2'));
    await waitFor(() => expect(latestEventNumber()).toBe('#4'));
    // Each load reads FlowStart and one newest page; none rereads the history from event 0.
    expect(historyReads(dex.historyRequests)).toEqual([['1', '2'], ['1', '1000'], ['1', '2'], ['1', '1000']]);
    expect(dex.historyRequests.every((params) => !params.has('runAttempt'))).toBe(true);
    const barAttempts = within(screen.getByRole('combobox', { name: 'Run attempt' }));
    expect(barAttempts.getByRole('option', { name: 'Attempt 2 of 2' })).toBeTruthy();
    expect(barAttempts.getByRole('option', { name: 'Attempt 1 of 2' })).toBeTruthy();
  });

  it('discards the Time Travel draft when Live replaces the run attempt', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    const dex = fakeDex();
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    fireEvent.click(await screen.findByRole('tab', { name: 'Events' }));
    const event = await waitFor(() => {
      const row = document.querySelector<HTMLElement>('.timeline-row[data-event-id="2"]');
      expect(row).not.toBeNull();
      return row!;
    });
    fireEvent.click(event);
    fireEvent.click(await screen.findByRole('button', { name: 'Time travel from here…' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect((dialog.getByRole('textbox', { name: 'Target' }) as HTMLInputElement).value).toBe('Charge-1');
    fireEvent.click(dialog.getByRole('button', { name: 'Advanced' }));
    const reapply = dialog.getByRole('checkbox', { name: 'Apply later writes again' }) as HTMLInputElement;
    fireEvent.click(reapply);
    expect(reapply.checked).toBe(true);
    fireEvent.change(dialog.getByRole('textbox', { name: 'Reason' }), { target: { value: 'old draft' } });

    await waitFor(() => expect(dex.waitRequests).toHaveLength(1));
    dex.timeTravel();

    await screen.findByRole('option', { name: 'Attempt 2 of 2' });
    expect(screen.queryByRole('heading', { name: 'Time travel to a new run attempt' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'State' }));
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    const reopened = within(await screen.findByRole('dialog'));
    const point = reopened.getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect(point.selectedOptions[0].textContent).toBe('Beginning');
    const advanced = reopened.getByRole('button', { name: 'Advanced' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(advanced);
    expect((reopened.getByRole('checkbox', { name: 'Apply later writes again' }) as HTMLInputElement).checked).toBe(false);
    const reason = reopened.getByRole('textbox', { name: 'Reason' }) as HTMLTextAreaElement;
    expect(reason.value).toBe('');
    fireEvent.change(reason, { target: { value: 'new attempt' } });
    fireEvent.click(reopened.getByRole('button', { name: 'Time travel' }));
    await waitFor(() => expect(dex.timeTravelRequests).toEqual([{
      flowId: 'order-1', runId: 'run-1', timeTravelType: 1, reason: 'new attempt', skipWritesReapply: true,
    }]));
  });

  it('shows an earlier run attempt lineage without following live history', async () => {
    const dex = fakeDex();
    vi.stubGlobal('fetch', dex.fetch);
    dex.timeTravel();
    renderRun();

    const attemptSelect = await screen.findByRole('combobox', { name: 'Run attempt' });
    await waitFor(() => expect(dex.waitRequests).toHaveLength(1));
    fireEvent.change(attemptSelect, { target: { value: '1' } });

    await screen.findByText(/Showing the history of run attempt 1/);
    await waitFor(() => expect(latestEventNumber()).toBe('#3'));
    expect(dex.historyRequests.at(-1)?.get('runAttempt')).toBe('1');
    expect(dex.waitRequests).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'View current attempt' }));
    await waitFor(() => expect(screen.queryByText(/Showing the history of run attempt 1/)).toBeNull());
    await waitFor(() => expect(latestEventNumber()).toBe('#4'));
    expect(dex.historyRequests.at(-1)?.has('runAttempt')).toBe(false);
  });

  it('replaces the lineage on resuming Live after another client time traveled while Live was off', async () => {
    const dex = fakeDex();
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    await waitFor(() => expect(latestEventNumber()).toBe('#3'));
    toggleLive();
    dex.timeTravel();
    toggleLive();

    await waitFor(() => expect((screen.getByRole('combobox', { name: 'Run attempt' }) as HTMLSelectElement).value).toBe('2'));
    await waitFor(() => expect(latestEventNumber()).toBe('#4'));
    expect(historyReads(dex.historyRequests)).toEqual([['1', '2'], ['1', '1000'], ['1', '2'], ['1', '1000']]);
  });

  it('follows the current run attempt when the requested attempt does not exist', async () => {
    const dex = fakeDex();
    vi.stubGlobal('fetch', dex.fetch);
    dex.timeTravel();
    renderRun('/v1/flows/order-1/run-1?runAttempt=7');

    await waitFor(() => expect(latestEventNumber()).toBe('#4'));
    expect(screen.queryByText(/Showing the history of run attempt/)).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Run attempt' }) as HTMLSelectElement).value).toBe('2');
    expect(dex.historyRequests.every((params) => !params.has('runAttempt'))).toBe(true);
  });

  it('keeps the run chain and reads history from the start for Servers without run attempts', async () => {
    const dex = fakeDex();
    const historyRequests: URLSearchParams[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    dex.fetch.mockImplementation(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flows/summary') return new Response(JSON.stringify({ ...summary(0), runAttempt: undefined }));
      if (url.pathname === '/api/flows/state') return new Response(JSON.stringify(emptyState));
      if (url.pathname === '/api/flows/history') {
        historyRequests.push(url.searchParams);
        return new Response(JSON.stringify(historyPageResponseJSON({ events: firstAttemptLineage.map((event) => ({ ...event, runAttempt: 0 })), nextPageToken: '', nextInternalEventId: 0n })));
      }
      // This Server cannot report the newest event, so the page falls back to reading forward.
      if (isNewestEventProbe(url)) return new Response(JSON.stringify({ error: 'wait is not supported' }), { status: 501 });
      throw new Error(`unexpected request ${input}`);
    });
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    const facts = await openRunFacts();
    await within(facts).findByText('Run chain');
    expect(screen.queryByRole('combobox', { name: 'Run attempt' })).toBeNull();
    // A running run shows no Closed fact, one hidden page heading, and copy buttons for its IDs.
    expect(within(facts).queryByText('Closed')).toBeNull();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(within(facts).getByRole('button', { name: 'Copy Flow ID' })).toBeTruthy();
    // The ID copy buttons announce their result.
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    const copyRunID = within(facts).getByRole('button', { name: 'Copy run ID' });
    fireEvent.click(copyRunID);
    await waitFor(() => expect(copyRunID.className).toContain('is-copied'));
    expect(writeText).toHaveBeenCalledWith('run-1');
    expect(copyRunID.querySelector('[aria-live="polite"]')?.textContent).toBe('Copied');
    await waitFor(() => expect(latestEventNumber()).toBe('#3'));
    expect(historyReads(historyRequests)).toEqual([['1', '2'], ['1', '1000']]);
    expect(warn).toHaveBeenCalledWith(
      'Unable to locate the newest history event; reading history from the start.',
      expect.any(Error),
    );
    warn.mockRestore();
  });
});

describe('live Step state without new History events', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-24T17:00:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  function mockLiveStepState(step: ActiveStepExecution) {
    const lineage = [
      firstAttemptLineage[0],
      stepEvent(2, 'StepWaitForCompleted', { stepExecutionId: step.stepExecutionId, stepType: step.stepType }),
    ];
    let state = { ...emptyState, activeStepExecutions: [step] };
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flows/summary') return Response.json(summary(1));
      if (url.pathname === '/api/flows/state') return Response.json(state);
      if (url.pathname === '/api/flows/history') return Response.json(lineagePage(lineage, url.searchParams));
      if (isNewestEventProbe(url)) return Response.json({ eventAvailable: true, availableInternalEventId: '2' });
      if (url.pathname === '/api/flows/wait') return new Promise<Response>(() => {});
      throw new Error(`unexpected request ${input}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return {
      setStep: (activeStep: ActiveStepExecution) => { state = { ...state, activeStepExecutions: [activeStep] }; },
      stateRequests: () => fetchMock.mock.calls.filter(([url]) => url.startsWith('/api/flows/state?')).length,
      nonStateRequests: () => fetchMock.mock.calls.filter(([url]) => !url.startsWith('/api/flows/state?')).length,
    };
  }

  const charge: ActiveStepExecution = {
    stepExecutionId: 'Charge-1',
    fromStepExecutionId: '',
    stepType: 'Charge',
    phase: 'Active',
    stepExecutionLocals: [],
    timers: [],
    executeInvocation: { phase: 1, attempt: 1, pendingReason: 1 },
  };

  it('follows known retry deadlines while History is unchanged', async () => {
    const backoff: ActiveStepExecution = {
      ...charge,
      executeInvocation: { phase: 3, attempt: 2, backoffFiresAtTime: '2026-10-24T17:00:05Z' },
      lastFailureInfo: { details: { originalWorkerErrorDetail: 'payment provider unavailable' } },
    };
    const dex = mockLiveStepState(backoff);
    await act(async () => { renderRun('/v1/flows/order-1/run-1?view=overview'); });
    expect(screen.getByText('Backoff')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Last failure' })).toBeTruthy();
    expect(screen.getByText('payment provider unavailable')).toBeTruthy();

    dex.setStep({
      ...backoff,
      executeInvocation: { phase: 3, attempt: 3, backoffFiresAtTime: '2026-10-24T17:00:12Z' },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(5249); });
    expect(dex.stateRequests()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(dex.stateRequests()).toBe(2);
    expect(screen.getByText('Attempt').closest('dt')?.nextElementSibling?.textContent).toBe('3');
    expect(screen.getByText('Backoff ends')).toBeTruthy();

    dex.setStep({ ...charge, executeInvocation: { phase: 2, attempt: 3 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect(dex.stateRequests()).toBe(3);
    expect(screen.getByText('Phase').closest('dt')?.nextElementSibling?.textContent).toBe('Running');
    expect(screen.queryByText('Backoff ends')).toBeNull();
  });

  it('reads state once at the Timer deadline and replaces the Timeline countdown', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 761px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const dex = mockLiveStepState({
      ...charge,
      phase: 'Waiting',
      executeInvocation: undefined,
      timers: [{ conditionId: 'deadline', status: 'INTERNAL_TIMER_STATUS_PENDING', firingUnixTimestampSeconds: Date.now() / 1000 + 8 }],
    });
    await act(async () => { renderRun('/v1/flows/order-1/run-1?view=timeline'); });
    expect(screen.getByRole('button', { name: /^Now · waiting · fires in/ })).toBeTruthy();
    const nonStateRequests = dex.nonStateRequests();
    await act(async () => { await vi.advanceTimersByTimeAsync(8249); });
    expect(dex.stateRequests()).toBe(1);
    dex.setStep(charge);

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByRole('button', { name: 'Now · waiting for a Worker' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Now · waiting · fires in/ })).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(dex.stateRequests()).toBe(2);
    expect(dex.nonStateRequests()).toBe(nonStateRequests);
  });

  it('does not schedule state reads when no transition time is known', async () => {
    const dex = mockLiveStepState(charge);
    await act(async () => { renderRun('/v1/flows/order-1/run-1?view=overview'); });
    expect(screen.getByText('Waiting for a Worker')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(dex.stateRequests()).toBe(1);
  });

  it('does not reread the same deadline when the returned state is unchanged', async () => {
    const dex = mockLiveStepState({
      ...charge,
      executeInvocation: { phase: 3, attempt: 2, backoffFiresAtTime: '2026-10-24T17:00:02Z' },
    });
    await act(async () => { renderRun('/v1/flows/order-1/run-1?view=overview'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2250); });
    expect(dex.stateRequests()).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(dex.stateRequests()).toBe(2);
  });
});

describe('run state size on the run page', () => {
  it('reads the summary again when a Live wait times out, so freed state shows without a new event', async () => {
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const megabyte = 1024 * 1024;
    let stateBytes = 60 * megabyte;
    let liveWaits = 0;
    let timeOutFirstWait: (() => void) | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flows/summary') {
        return json({ ...summary(1), stateBytes, maxStateBytes: 64 * megabyte });
      }
      if (url.pathname === '/api/flows/state') return json(emptyState);
      if (url.pathname === '/api/flows/history') return json(lineagePage(firstAttemptLineage, url.searchParams));
      if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '3' });
      if (url.pathname === '/api/flows/wait') {
        liveWaits += 1;
        // The first Live wait times out after an Attribute Sync acknowledgement freed state.
        if (liveWaits === 1) {
          await new Promise<void>((resolve) => { timeOutFirstWait = resolve; });
          return json({}, 408);
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      throw new Error(`unexpected request ${input}`);
    }));
    renderRun();

    const stateSize = () => screen.queryByText('State size', { selector: 'dt > span' })?.closest('dt')?.nextElementSibling;
    await waitFor(() => expect(stateSize()?.textContent).toBe('60 / 64 MB'));
    expect(stateSize()?.querySelector('.state-size')?.className).toContain('is-near');
    await waitFor(() => expect(timeOutFirstWait).not.toBeNull());

    stateBytes = 10 * megabyte;
    await act(async () => timeOutFirstWait?.());
    await waitFor(() => expect(stateSize()?.textContent).toBe('10 / 64 MB'));
    expect(stateSize()?.querySelector('.state-size')?.className).not.toContain('is-near');
    await waitFor(() => expect(liveWaits).toBe(2));
  });
});

describe('time travel on the run page', () => {
  it('navigates to the new run when the Go Server returns a new run ID', async () => {
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    const timeTravelRequests: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flows/summary') return json({ ...summary(0), runAttempt: undefined });
      if (url.pathname === '/api/flows/state') return json(emptyState);
      if (url.pathname === '/api/flows/history') {
        return json(historyPageResponseJSON({ events: firstAttemptLineage.map((event) => ({ ...event, runAttempt: 0 })), nextPageToken: '', nextInternalEventId: 4n }));
      }
      if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '3' });
      if (url.pathname === '/api/flows/wait') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.pathname === '/api/flows/time-travel') {
        timeTravelRequests.push(JSON.parse(String(init?.body)));
        return json({ runId: 'run-2' });
      }
      throw new Error(`unexpected request ${input}`);
    }));
    const runPath = vi.fn((runID: string) => `/v1/flows/order-1/${runID}`);
    render(
      <MemoryRouter initialEntries={['/v1/flows/order-1/run-1']}>
        <PreferencesProvider>
          <Routes>
            <Route
              path="/v1/flows/order-1/run-1"
              element={<RunDetailsPage flowId="order-1" runId="run-1" runPath={runPath} />}
            />
            <Route path="/v1/flows/order-1/run-2" element={<p>Run page for run-2</p>} />
          </Routes>
        </PreferencesProvider>
      </MemoryRouter>,
    );

    // A running run leads with Stop, so Time travel sits under More run actions.
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Reason' }), { target: { value: 'replay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await screen.findByText('Run page for run-2');
    expect(runPath).toHaveBeenCalledWith('run-2');
    // Without a catalog the server protocol is unknown, so no SubFlow reset policy is sent.
    expect(timeTravelRequests).toEqual([{
      flowId: 'order-1', runId: 'run-1', timeTravelType: 1, reason: 'replay', skipWritesReapply: true,
    }]);
  });
});

describe('Flow definition of the run', () => {
  it('shows the error and keeps the older definition, sending nothing, when a newer revision fails to load', async () => {
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const listed = { revision: 's1' };
    const lineage = [historyEvent(1, 1, 'FlowStartedOrContinued')];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        return json({ configured: true, operatorAPI: true, flowTypes: [{ flowType: 'OrderFlow', source: 'uploaded', revision: listed.revision }] });
      }
      if (url.pathname === '/api/flow-definitions/by-type') {
        const revision = url.searchParams.get('revision') ?? '';
        if (revision === 's2') return json({ error: 'storage unavailable' }, 503);
        const definition = { actions: [{ rpcName: 'Approve', label: 'Approve', input: { fields: [] } }], display: { fields: [] } };
        return json({
          flowType: 'OrderFlow', definitionRevision: 'd1', revision, definitions: [],
          v2: { flowType: 'OrderFlow', definition, definitionRevision: 'd1' },
        });
      }
      if (url.pathname === '/api/server-info') return json({ serverEngine: 'zd', currentProtocolVersion: 6 });
      if (url.pathname === '/api/flows/summary') return json(summary(1));
      if (url.pathname === '/api/flows/state') return json(emptyState);
      if (url.pathname === '/api/flows/history') return json(lineagePage(lineage, url.searchParams));
      if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '1' });
      if (url.pathname === '/api/flows/wait') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.pathname.startsWith('/api/v2/')) return json({ flowId: 'order-1', flowType: 'OrderFlow', display: {}, attributeSnapshot: {}, eligibleActions: ['Approve'] });
      throw new Error(`unexpected request ${input}`);
    }));
    function ListRefresh() {
      const { refreshFlowTypes } = useWebCatalog();
      return <button onClick={() => void refreshFlowTypes()} type="button">Reread the list</button>;
    }
    render(
      <MemoryRouter initialEntries={['/v1/flows/order-1/run-1?view=actions']}>
        <PreferencesProvider>
          <WebCatalogProvider>
            <RunDetailsPage flowId="order-1" runId="run-1" runPath={(runID) => `/v1/flows/order-1/${runID}`} />
            <ListRefresh />
          </WebCatalogProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('button', { name: 'Approve' })).toBeTruthy();

    listed.revision = 's2';
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    expect((await screen.findByRole('alert')).textContent)
      .toBe('The Flow definition of OrderFlow failed to load: storage unavailable');
    // The Actions tab stays, but its Approve sends nothing until the definition loads again.
    const approve = screen.getByRole('button', { name: 'Approve' });
    expect(approve.getAttribute('aria-disabled')).toBe('true');
    expect(approve.getAttribute('title')).toBe(RUN_COPY.definitionUnavailable);
  });

  it('keeps a definition the server returns while a partial list leaves its Flow type out', async () => {
    const dex = renderChangingRunPage();
    dex.isListPartial = true;
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.getByRole('button', { name: 'Approve' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('shows the run page when its first list is partial and its definition reads', async () => {
    const dex = renderChangingRunPage({ isListPartial: true });
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve.getAttribute('aria-disabled')).toBeNull());
    expect(dex.sent).toEqual([]);
  });

  /** A run page whose OrderFlow definition a test can hold, replace, or remove. */
  function renderChangingRunPage({ isListPartial = false } = {}) {
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
    const dex = { revision: 's1', exists: true, isListPartial, isReading: false, release: () => {}, sent: [] as string[] };
    const held = new Promise<void>((resolve) => { dex.release = resolve; });
    const lineage = [historyEvent(1, 1, 'FlowStartedOrContinued')];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') {
        // A partial list, as when ListFlowDefinitions times out, names nothing and reports its source error.
        if (dex.isListPartial) {
          return json({ configured: true, operatorAPI: true, flowTypes: [], sourceErrors: ['list uploaded Flow definitions: deadline exceeded'] });
        }
        return json({
          configured: true,
          operatorAPI: true,
          flowTypes: dex.exists ? [{ flowType: 'OrderFlow', source: 'uploaded', revision: dex.revision }] : [],
        });
      }
      if (url.pathname === '/api/flow-definitions/by-type') {
        const revision = url.searchParams.get('revision') ?? '';
        if (!dex.exists) return json({ error: 'Flow type is missing', code: 'FLOW_DEFINITION_NOT_FOUND' }, 404);
        if (revision === 's2') {
          dex.isReading = true;
          await held;
          return json({ error: 'storage unavailable' }, 503);
        }
        const definition = {
          actions: [{ rpcName: 'Approve', label: 'Approve', requiredPermission: 'review.manage', input: { fields: [] } }],
          display: { fields: [] },
        };
        return json({
          flowType: 'OrderFlow', definitionRevision: 'd1', revision, definitions: [],
          v2: { flowType: 'OrderFlow', definition, definitionRevision: 'd1' },
        });
      }
      if (url.pathname === '/api/server-info') return json({ serverEngine: 'zd', currentProtocolVersion: 6 });
      if (url.pathname === '/api/flows/summary') return json(summary(1));
      if (url.pathname === '/api/flows/state') return json(emptyState);
      if (url.pathname === '/api/flows/history') return json(lineagePage(lineage, url.searchParams));
      if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '1' });
      if (url.pathname === '/api/flows/wait') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.pathname === '/api/v2/actions') {
        dex.sent.push(new Headers(init?.headers).get('X-Dex-Flow-Definition-Revision') ?? '');
        return json({ error: 'changed', code: 'FLOW_DEFINITION_CHANGED' }, 409);
      }
      if (url.pathname.startsWith('/api/v2/')) {
        return json({ isActive: true, flowId: 'order-1', flowType: 'OrderFlow', display: {}, attributeSnapshot: {}, eligibleActions: ['Approve'] });
      }
      throw new Error(`unexpected request ${input}`);
    }));
    function ListRefresh() {
      const { refreshFlowTypes } = useWebCatalog();
      return <button onClick={() => void refreshFlowTypes()} type="button">Reread the list</button>;
    }
    render(
      <MemoryRouter initialEntries={['/v1/flows/order-1/run-1?view=actions']}>
        <PreferencesProvider>
          <WebCatalogProvider>
            <RunDetailsPage flowId="order-1" runId="run-1" runPath={(runID) => `/v1/flows/order-1/${runID}`} />
            <ListRefresh />
          </WebCatalogProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );
    return dex;
  }

  it('keeps the Actions on screen while a newer definition loads, and sends nothing until it does', async () => {
    const dex = renderChangingRunPage();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve.getAttribute('aria-disabled')).toBeNull());

    dex.revision = 's2';
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(dex.isReading).toBe(true));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' }).getAttribute('title'))
      .toBe(RUN_COPY.definitionLoading));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(dex.sent).toEqual([]);
    await act(async () => { dex.release(); });
  });

  it('brings Actions of a Flow type confirmed gone back only from a newly loaded definition', async () => {
    const dex = renderChangingRunPage();
    const approve = await screen.findByRole('button', { name: 'Approve' });
    await waitFor(() => expect(approve.getAttribute('aria-disabled')).toBeNull());

    dex.exists = false;
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull(), { timeout: 3000 });

    // The Flow type returns at a newer revision; while that loads, the old Actions do not come back.
    dex.exists = true;
    dex.revision = 's2';
    fireEvent.click(screen.getByRole('button', { name: 'Reread the list' }));
    await waitFor(() => expect(dex.isReading).toBe(true));
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    await act(async () => { dex.release(); });
  });
});

describe('clone fork on the run page', () => {
  function cloneForkDex(
    startPayload: Record<string, unknown> = {},
    options: {
      closed?: boolean;
      taskQueue?: string | null;
      /** False serves no Flow definition for the Flow type. */
      hasDefinition?: boolean;
      serverProtocolVersion?: number;
      /** A protocol a test changes after the page loads; it overrides serverProtocolVersion. */
      serverProtocol?: { version: number };
      /** While isHolding, each GET /api/server-info waits in pending until a test answers it with a version. */
      heldServerInfoReads?: { isHolding: boolean; pending: ((version: number) => void)[] };
      timeTravelRequests?: Record<string, unknown>[];
    } = {},
  ) {
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    const cloneForkRequests: Record<string, unknown>[] = [];
    const timeTravelRequests = options.timeTravelRequests ?? [];
    const lineage = [
      { ...historyEvent(1, 1, 'FlowStartedOrContinued'), payload: startPayload },
      { ...historyEvent(2, 1, 'StepWaitForCompleted'), payload: { context: { stepExecutionId: 'Charge-1' } } },
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://dex.test');
      if (url.pathname === '/api/flow-definition-types') return json({ configured: true, operatorAPI: true, flowTypes: [{ flowType: 'OrderFlow', source: 'directory' }] });
      if (url.pathname === '/api/server-info') {
        const heldReads = options.heldServerInfoReads;
        if (heldReads?.isHolding) {
          return new Promise<Response>((resolveRead) => {
            heldReads.pending.push((version) => resolveRead(json({ serverEngine: 'zd', currentProtocolVersion: version })));
          });
        }
        return json({ serverEngine: 'zd', currentProtocolVersion: options.serverProtocol?.version ?? options.serverProtocolVersion ?? 6 });
      }
      if (url.pathname === '/api/flow-definitions/by-type' && options.hasDefinition === false) {
        return new Response(JSON.stringify({ code: 'FLOW_DEFINITION_NOT_FOUND', error: 'not found' }), { status: 404 });
      }
      if (url.pathname === '/api/flow-definitions/by-type') return json({ flowType: 'OrderFlow', definitions: [], v2: { flowType: 'OrderFlow', definition: { actions: [], display: { fields: [] } } } });
      if (url.pathname === '/api/flows/time-travel') {
        timeTravelRequests.push(JSON.parse(String(init?.body)));
        return json({ runId: 'run-1', runAttempt: 2 });
      }
      if (url.pathname === '/api/flows/summary') return json(options.closed
        ? { ...summary(1), flowStatus: 'Completed', flowStatusCode: 2, closeTime: '2026-10-24T18:00:00Z' }
        : summary(1));
      if (url.pathname === '/api/flows/state') {
        return json({ ...emptyState, flowConfig: options.taskQueue === null ? {} : { workerTarget: { isPullMode: true, taskQueue: options.taskQueue ?? 'orders' } } });
      }
      if (url.pathname === '/api/flows/history') return json(lineagePage(lineage, url.searchParams));
      if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '2' });
      if (url.pathname === '/api/flows/wait') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
      }
      if (url.pathname === '/api/flows/clone-fork') {
        cloneForkRequests.push(JSON.parse(String(init?.body)));
        return json({ flowId: 'order-1-copy', runId: 'copy-run-1' });
      }
      throw new Error(`unexpected request ${input}`);
    }));
    return cloneForkRequests;
  }

  function renderCloneForkRun() {
    render(
      <MemoryRouter initialEntries={['/v1/flows/order-1/run-1']}>
        <PreferencesProvider>
          <WebCatalogProvider>
            <RunDetailsPage flowId="order-1" runId="run-1" runPath={(runID) => `/v1/flows/order-1/${runID}`} />
          </WebCatalogProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );
  }

  it('clone forks the current state and opens the new Flow', async () => {
    const cloneForkRequests = cloneForkDex();
    render(
      <MemoryRouter initialEntries={['/v1/flows/order-1/run-1']}>
        <PreferencesProvider>
        <WebCatalogProvider>
          <Routes>
            <Route
              path="/v1/flows/order-1/run-1"
              element={<RunDetailsPage flowId="order-1" runId="run-1" runPath={(runID) => `/v1/flows/order-1/${runID}`} />}
            />
            <Route path="/v1/flows/order-1-copy/copy-run-1" element={<p>Run page for the copy</p>} />
          </Routes>
        </WebCatalogProvider>
        </PreferencesProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Clone fork/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Clone fork to a new Flow' });
    expect((within(dialog).getByRole('combobox', { name: 'Clone fork point' }) as HTMLSelectElement).value).toBe('current');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: /^Task queue/ }) as HTMLInputElement).value).toBe('orders'));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'try a fix' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clone fork' }));

    await screen.findByText('Run page for the copy');
    expect(cloneForkRequests).toEqual([{
      sourceFlowId: 'order-1',
      sourceRunId: 'run-1',
      flowId: 'order-1-copy',
      requestId: expect.any(String),
      pointType: 1,
      idReusePolicy: 0,
      subFlowResetPolicy: 4,
      reason: 'try a fix',
    }]);
  });

  it('links a clone forked run to its source point', async () => {
    cloneForkDex({ cloneForkSource: { flowId: 'order-0', runId: 'run-0', runAttempt: 2, eventId: '9007199254740993' } });
    renderRun();

    const link = await screen.findByRole('link', { name: /Clone forked from order-0 at event #9007199254740993/ });
    expect(link.getAttribute('href')).toBe('/v1/flows/order-0/run-0?runAttempt=2&event=9007199254740993');
  });

  it.each([true, false])('offers Clone fork in the selected event panel when a definition exists: %s', async (hasDefinition) => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    cloneForkDex({}, { hasDefinition });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('tab', { name: 'Events' }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('.timeline-row[data-event-id="2"]')).not.toBeNull());
    fireEvent.click(document.querySelector<HTMLElement>('.timeline-row[data-event-id="2"]')!);
    expect(await screen.findByRole('button', { name: 'Clone fork from here…' })).toBeTruthy();
  });

  it('clone forks a Flow without a definition with no session rules', async () => {
    const cloneForkRequests = cloneForkDex({}, { hasDefinition: false });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Clone fork/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Clone fork to a new Flow' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: /^Task queue/ }) as HTMLInputElement).value).toBe('orders'));
    expect(within(dialog).queryByTestId('clone-fork-session-note')).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'try a fix' } });
    const submit = within(dialog).getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(cloneForkRequests).toHaveLength(1));
    expect(cloneForkRequests[0]).toMatchObject({ sourceFlowId: 'order-1', flowId: 'order-1-copy' });
    expect(cloneForkRequests[0]).not.toHaveProperty('taskQueue');
    expect(cloneForkRequests[0]).not.toHaveProperty('deleteAttributeKeys');
  });

  it('moves a session on its own task queue to the new session\'s task queue', async () => {
    const cloneForkRequests = cloneForkDex({}, { hasDefinition: false, taskQueue: await sessionTaskQueue('order-1') });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Clone fork/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Clone fork to a new Flow' });
    await within(dialog).findByTestId('clone-fork-session-note');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    const derivedTaskQueue = await sessionTaskQueue('order-1-copy');
    await waitFor(() => expect((within(dialog).getByRole('textbox', { name: /^Task queue/ }) as HTMLInputElement).value).toBe(derivedTaskQueue));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'try a fix' } });
    const submit = within(dialog).getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(cloneForkRequests).toHaveLength(1));
    expect(cloneForkRequests[0]).toMatchObject({
      flowId: 'order-1-copy',
      taskQueue: derivedTaskQueue,
      deleteAttributeKeys: ['SessionTerminalLease', 'SessionLastTerminalEnvironment'],
    });
  });

  it('hides Clone fork and sends no SubFlow reset policy before server protocol 6', async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    const timeTravelRequests: Record<string, unknown>[] = [];
    cloneForkDex({}, { serverProtocolVersion: 5, timeTravelRequests });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('tab', { name: 'Events' }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('.timeline-row[data-event-id="2"]')).not.toBeNull());
    fireEvent.click(document.querySelector<HTMLElement>('.timeline-row[data-event-id="2"]')!);
    expect(await screen.findByRole('button', { name: 'Time travel from here…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Clone fork from here…' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Clone fork/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    const dialog = await screen.findByRole('dialog');
    const points = within(dialog).getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect([...points.options].map((option) => option.textContent)).not.toContain('Event ID');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    expect(within(dialog).queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'replay' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Time travel' }));
    await waitFor(() => expect(timeTravelRequests).toHaveLength(1));
    expect(timeTravelRequests[0]).not.toHaveProperty('subFlowResetPolicy');
  });

  it('offers the event ID point and sends the SubFlow reset policy from server protocol 6', async () => {
    const timeTravelRequests: Record<string, unknown>[] = [];
    cloneForkDex({}, { timeTravelRequests });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    await screen.findByRole('menuitem', { name: /^Clone fork/ });
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    const dialog = await screen.findByRole('dialog');
    const points = within(dialog).getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect([...points.options].map((option) => option.textContent)).toContain('Event ID');
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'replay' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Time travel' }));
    await waitFor(() => expect(timeTravelRequests).toHaveLength(1));
    expect(timeTravelRequests[0]).toMatchObject({ subFlowResetPolicy: 4 });
  });

  it('opens no Clone fork dialog when an older read of 6 answers after a newer read of 5', async () => {
    const heldServerInfoReads = { isHolding: false, pending: [] as ((version: number) => void)[] };
    cloneForkDex({}, { heldServerInfoReads });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Clone fork/ }));
    // The first dialog proves the page is ready; close it and hold the next reads.
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Clone fork to a new Flow' })).getByRole('button', { name: 'Cancel' }));

    heldServerInfoReads.isHolding = true;
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Clone fork/ }));
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Clone fork/ }));
    await waitFor(() => expect(heldServerInfoReads.pending).toHaveLength(2));
    const [olderRead, newerRead] = heldServerInfoReads.pending;
    await act(async () => {
      newerRead(5);
      await new Promise((settled) => setTimeout(settled, 0));
      olderRead(6);
      await new Promise((settled) => setTimeout(settled, 0));
    });
    expect(screen.queryByRole('dialog', { name: 'Clone fork to a new Flow' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Clone fork/ })).toBeNull();
  });

  it('keeps the Time travel options of the newest read when an older read of 6 answers last', async () => {
    const heldServerInfoReads = { isHolding: false, pending: [] as ((version: number) => void)[] };
    cloneForkDex({}, { heldServerInfoReads });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    await screen.findByRole('menuitem', { name: /^Clone fork/ });

    heldServerInfoReads.isHolding = true;
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    await waitFor(() => expect(heldServerInfoReads.pending).toHaveLength(2));
    const [olderRead, newerRead] = heldServerInfoReads.pending;
    await act(async () => {
      newerRead(5);
      await new Promise((settled) => setTimeout(settled, 0));
      olderRead(6);
      await new Promise((settled) => setTimeout(settled, 0));
    });
    const dialog = await screen.findByRole('dialog');
    const points = within(dialog).getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect([...points.options].map((option) => option.textContent)).not.toContain('Event ID');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    expect(within(dialog).queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
  });

  it('reads the server protocol again when a dialog opens and follows a rollback to 5', async () => {
    const serverProtocol = { version: 6 };
    const timeTravelRequests: Record<string, unknown>[] = [];
    cloneForkDex({}, { serverProtocol, timeTravelRequests });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    const cloneForkItem = await screen.findByRole('menuitem', { name: /^Clone fork/ });

    serverProtocol.version = 5;
    fireEvent.click(cloneForkItem);
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: /^Clone fork/ })).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Clone fork to a new Flow' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More run actions' }));
    expect(screen.queryByRole('menuitem', { name: /^Clone fork/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /^Time travel/ }));
    const dialog = await screen.findByRole('dialog');
    const points = within(dialog).getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect([...points.options].map((option) => option.textContent)).not.toContain('Event ID');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    expect(within(dialog).queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Reason' }), { target: { value: 'replay' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Time travel' }));
    await waitFor(() => expect(timeTravelRequests).toHaveLength(1));
    expect(timeTravelRequests[0]).not.toHaveProperty('subFlowResetPolicy');
  });

  it.each([
    { taskQueue: 'closed-orders', expected: 'closed-orders' },
    { taskQueue: null, expected: '' },
  ])('prefills a closed run task queue when it is $taskQueue', async ({ taskQueue, expected }) => {
    cloneForkDex({ flowConfig: taskQueue === null ? {} : { workerTarget: { taskQueue } } }, { closed: true, taskQueue });
    renderCloneForkRun();
    fireEvent.click(await screen.findByRole('button', { name: 'More run actions' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Clone fork/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Clone fork to a new Flow' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced' }));
    expect((within(dialog).getByRole('textbox', { name: /^Task queue/ }) as HTMLInputElement).value).toBe(expected);
    if (taskQueue === null) expect(within(dialog).getByText(/inherits the source's task queue/)).toBeTruthy();
  });
});

interface PagedDex {
  fetch: ReturnType<typeof vi.fn>;
  liveWaits: URLSearchParams[];
  releaseLiveWait: () => void;
  /** Reads the next history page at once but holds its response until the returned release runs. */
  holdNextHistoryRead: () => () => void;
}

/** Serves a run whose history comes from a history test server, with a blocking Live wait. */
function pagedDex(server: HistoryTestServer, summaryRunAttempt = 1): PagedDex {
  const liveWaits: URLSearchParams[] = [];
  let releaseLiveWait: (() => void) | null = null;
  let heldHistoryRead: Promise<void> | null = null;
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://dex.test');
    if (url.pathname === '/api/flows/summary') return json(summary(summaryRunAttempt));
    if (url.pathname === '/api/flows/state') return json(emptyState);
    if (url.pathname === '/api/flows/history') {
      const page = historyTestServerResponse(server, url);
      const hold = heldHistoryRead;
      heldHistoryRead = null;
      if (hold) await hold;
      return json(page);
    }
    if (isNewestEventProbe(url)) {
      return json({ eventAvailable: true, availableInternalEventId: String(server.latestEventId()) });
    }
    if (url.pathname === '/api/flows/wait') {
      liveWaits.push(url.searchParams);
      await new Promise<void>((resolve, reject) => {
        releaseLiveWait = resolve;
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
      return json({ eventAvailable: true, availableInternalEventId: String(server.latestEventId()) });
    }
    throw new Error(`unexpected request ${input}`);
  });
  return {
    fetch: fetchMock,
    liveWaits,
    releaseLiveWait: () => releaseLiveWait?.(),
    holdNextHistoryRead: () => {
      let release = () => {};
      heldHistoryRead = new Promise<void>((resolve) => { release = resolve; });
      return release;
    },
  };
}

function timelineRowIDs(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.timeline-row')].map((row) => row.dataset.eventId ?? '');
}

function timelineRow(eventId: number): HTMLElement {
  const row = document.querySelector<HTMLElement>(`.timeline-row[data-event-id="${eventId}"]`);
  if (!row) throw new Error(`event #${eventId} is not on the Timeline page`);
  return row;
}

/** FlowStart, filler events, a WaitFor, and an Execute that reports the WaitFor event ID. */
function crossPageHistory(waitForEventId: number, executeEventId: number, lastEventId: number): FlowHistoryEvent[] {
  const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review' };
  return Array.from({ length: lastEventId }, (_, offset): FlowHistoryEvent => {
    const eventId = offset + 1;
    if (eventId === 1) return sequentialStepHistory(1)[0];
    if (eventId === waitForEventId) return stepEvent(eventId, 'StepWaitForCompleted', review);
    if (eventId === executeEventId) {
      return {
        ...stepEvent(eventId, 'StepExecuteCompleted', review),
        payload: { context: { ...review, waitForCompletedEventId: String(waitForEventId) }, input: { conditionResults: {} } },
      };
    }
    return { eventId: BigInt(eventId), eventTime: '2026-10-24T18:00:00Z', type: 'ChannelExternalPublish', payload: { messages: [] }, runAttempt: 1 };
  });
}

// Each page renders up to 1000 rows, which takes about a second on slow CI runners.
describe('paged Timeline on the run page', { timeout: 30_000 }, () => {
  let asyncUtilTimeout = 0;
  beforeAll(() => {
    asyncUtilTimeout = getConfig().asyncUtilTimeout;
    configure({ asyncUtilTimeout: 10_000 });
  });
  afterAll(() => configure({ asyncUtilTimeout }));

  beforeEach(() => {
    vi.stubGlobal('localStorage', memoryStorage({ 'dex.run.selected-tab': 'timeline' }));
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    Element.prototype.scrollIntoView = vi.fn();
  });

  it('renders the newest page of a 20,000-event history within the time budget', { timeout: 60_000 }, async () => {
    const server = historyTestServer(sequentialStepHistory(20_000));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    const startedAt = performance.now();
    renderRun();

    await waitFor(() => expect(timelineRowIDs()).toHaveLength(1000), { timeout: 30_000 });
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeLessThan(8000);
    expect(timelineRowIDs()[0]).toBe('20000');
    expect(timelineRowIDs().at(-1)).toBe('19001');
    expect(timelineRow(19_500).querySelector('.event-id')?.textContent).toBe('#19500');
    expect(server.requests.map((request) => [request.startInternalEventId, request.estimatePageSize]))
      .toEqual([[1n, 2], [19_001n, 1000]]);
  });

  it('pages to older and newer events', async () => {
    // Two full 1000-event pages and a short oldest page.
    const server = historyTestServer(sequentialStepHistory(2100));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('2100'));
    expect(screen.getByRole('group', { name: 'Events' })).toBeTruthy();
    expect(latestEventNumber()).toBe('#2100');
    expect(screen.getByText('Latest #2,100')).toBeTruthy();
    expect(eventsRange()).toBe('Showing #1,101–#2,100');
    expect(pageButtonsDisabled()).toEqual([true, true, false, false]);
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1100'));
    expect(timelineRowIDs().at(-1)).toBe('101');
    expect(eventsRange()).toBe('Showing #101–#1,100');
    expect(pageButtonsDisabled()).toEqual([false, false, false, false]);
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('100'));
    expect(timelineRowIDs().at(-1)).toBe('1');
    expect(eventsRange()).toBe('Showing #1–#100');
    expect(pageButtonsDisabled()).toEqual([false, false, true, true]);

    fireEvent.click(pageButton('Newer page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1100'));
    expect(eventsRange()).toBe('Showing #101–#1,100');
    fireEvent.click(pageButton('Newer page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('2100'));
    // A page that reaches the newest event is the newest page, which Live extends.
    expect(timelineRowIDs().at(-1)).toBe('1101');
    expect(eventsRange()).toBe('Showing #1,101–#2,100');
    expect(pageButtonsDisabled()).toEqual([true, true, false, false]);
  });

  it('jumps to the oldest page with Oldest page and back with Latest page', async () => {
    const server = historyTestServer(sequentialStepHistory(3500));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3500'));
    expect(eventsRange()).toBe('Showing #2,501–#3,500');
    const selectedEventId = () => screen.getByRole('region', { name: 'Selected event details' })
      .querySelector('.selected-event-anchor .event-meta .mono')?.textContent;
    expect(selectedEventId()).toBe('#3500');
    fireEvent.click(timelineRow(3499).querySelector('.event-card')!);
    expect(selectedEventId()).toBe('#3499');
    server.requests.length = 0;
    fireEvent.click(pageButton('Oldest page'));

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('500'));
    expect(timelineRowIDs().at(-1)).toBe('1');
    // Oldest page reads from the window start and stops where Older page would have started page 3.
    expect(server.requests.map((request) => [request.startInternalEventId, request.estimatePageSize])).toEqual([[1n, 1001]]);
    expect(eventsRange()).toBe('Showing #1–#500');
    expect(selectedEventId()).toBe('#500');
    expect(pageButtonsDisabled()).toEqual([false, false, true, true]);

    fireEvent.click(pageButton('Newer page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1500'));
    expect(eventsRange()).toBe('Showing #501–#1,500');
    fireEvent.click(pageButton('Latest page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3500'));
    expect(selectedEventId()).toBe('#3500');
    expect(pageButtonsDisabled()).toEqual([true, true, false, false]);
  });

  it('keeps an older page while Live appends, and Latest page resumes Live', async () => {
    const server = historyTestServer(sequentialStepHistory(1500));
    const dex = pagedDex(server);
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1500'));
    await waitFor(() => expect(dex.liveWaits.at(-1)?.get('nextInternalEventId')).toBe('1501'));
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('500'));
    expect(eventsRange()).toBe('Showing #1–#500');

    server.events.push(stepEvent(1501, 'StepWaitForCompleted', { stepExecutionId: 'Step-751' }));
    dex.releaseLiveWait();
    await waitFor(() => expect(latestEventNumber()).toBe('#1501'));
    await waitFor(() => expect(dex.liveWaits.at(-1)?.get('nextInternalEventId')).toBe('1502'));

    expect(timelineRowIDs()[0]).toBe('500');
    expect(timelineRowIDs().at(-1)).toBe('1');
    // The newest page moved, but the older page still shows the same event range.
    expect(eventsRange()).toBe('Showing #1–#500');
    expect(pageButtonsDisabled()).toEqual([false, false, true, true]);

    fireEvent.click(pageButton('Latest page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1501'));
    expect(eventsRange()).toBe('Showing #502–#1,501');
    server.events.push(stepEvent(1502, 'StepExecuteCompleted', { stepExecutionId: 'Step-751' }));
    dex.releaseLiveWait();
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1502'));
  });

  it('keeps a Newer page that Live passed while it loaded, so no event is skipped', async () => {
    const server = historyTestServer(sequentialStepHistory(1500));
    const dex = pagedDex(server);
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1500'));
    await waitFor(() => expect(dex.liveWaits.at(-1)?.get('nextInternalEventId')).toBe('1501'));
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('500'));

    // The Newer page read sees #501 to #1500 as the end; Live then appends #1501 before it returns.
    const releasePrevPage = dex.holdNextHistoryRead();
    fireEvent.click(pageButton('Newer page'));
    await waitFor(() => expect(server.requests.at(-1)?.startInternalEventId).toBe(501n));
    server.events.push(stepEvent(1501, 'StepWaitForCompleted', { stepExecutionId: 'Step-751' }));
    dex.releaseLiveWait();
    await waitFor(() => expect(latestEventNumber()).toBe('#1501'));
    releasePrevPage();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1500'));
    expect(timelineRowIDs().at(-1)).toBe('501');
    expect(pageButtonsDisabled()).toEqual([false, false, false, false]);
  });

  it('shows event ranges when the Server reports no run attempts', async () => {
    // The gap after FlowStart lies outside the newest page, and these event IDs prove nothing.
    const retained = sequentialStepHistory(5500)
      .filter((event) => event.eventId === 1n || event.eventId >= 4001n)
      .map((event) => ({ ...event, runAttempt: 0 }));
    const server = historyTestServer(retained);
    vi.stubGlobal('fetch', pagedDex(server, 0).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('5500'));
    expect(eventsRange()).toBe('Showing #4,501–#5,500');
    fireEvent.click(pageButton('Older page'));

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('4500'));
    expect(timelineRowIDs().slice(-2)).toEqual(['4001', '1']);
    expect(eventsRange()).toBe('Showing #1–#4,500');
    expect(pageButtonsDisabled()).toEqual([false, false, true, true]);
  });

  it('draws the Execution graph from the selected page', async () => {
    const server = historyTestServer(sequentialStepHistory(2100));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('2100'));
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1100'));
    // Every Events view shares one event panel: switching keeps the same element, its width and its event.
    const runContent = document.querySelector<HTMLElement>('.run-content');
    expect(runContent?.style.getPropertyValue('--run-sidebar-width')).toBe('780px');
    const panel = screen.getByRole('region', { name: 'Selected event details' });
    const selectedTitle = panel.querySelector('[data-selected-event-target]')?.textContent;
    fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
    expect(document.querySelector<HTMLElement>('.run-content')?.style.getPropertyValue('--run-sidebar-width')).toBe('780px');
    expect(screen.getByRole('region', { name: 'Selected event details' })).toBe(panel);
    expect(panel.isConnected).toBe(true);
    expect(panel.querySelector('[data-selected-event-target]')?.textContent).toBe(selectedTitle);
    expect(document.querySelector('.events-picture')?.getAttribute('data-view')).toBe('graph');

    const graph = await screen.findByTestId('execution-graph');
    // FlowStart is added for start details; the page holds events #101 to #1100.
    expect(graph.dataset.eventIds).toBe('1..1100');
    expect(graph.dataset.hasEarlierEvents).toBe('true');
    expect(screen.queryByText(/The graph shows Steps from events/)).toBeNull();
    expect(eventsRange()).toBe('Showing #101–#1,100');

    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(screen.getByTestId('execution-graph').dataset.eventIds).toBe('1..100'));
    expect(screen.getByTestId('execution-graph').dataset.hasEarlierEvents).toBe('false');
  });

  it('shows the whole retained history on one page when it fits', async () => {
    // The manual case: FlowStart and events #1001 to #1502 are retained.
    const retained = sequentialStepHistory(1502).filter((event) => event.eventId === 1n || event.eventId >= 1001n);
    const server = historyTestServer(retained);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()).toHaveLength(503));
    expect(timelineRowIDs()[0]).toBe('1502');
    expect(timelineRowIDs().slice(-2)).toEqual(['1001', '1']);
    expect(screen.getByText('Events #2 to #1000 were removed by the history window; FlowStart is kept.')).toBeTruthy();
    expect(eventsRange()).toBe('Showing #1–#1,502');
    // One page needs no page buttons.
    expect(screen.queryByRole('group', { name: 'Event pages' })).toBeNull();
  });

  it('jumps from a cross-page stub to the far end, highlights it, and goes back', async () => {
    const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review' };
    const filler = Array.from({ length: 2997 }, (_, offset): FlowHistoryEvent => ({
      eventId: BigInt(offset + 3),
      eventTime: '2026-10-24T18:00:00Z',
      type: 'ChannelExternalPublish',
      payload: { messages: [] },
      runAttempt: 1,
    }));
    const reviewWaitFor = stepEvent(2, 'StepWaitForCompleted', review);
    const execute: FlowHistoryEvent = {
      ...stepEvent(3000, 'StepExecuteCompleted', review),
      payload: {
        context: { ...review, waitForCompletedEventId: '2', startedTime: '2026-10-24T19:05:02Z' },
        input: { conditionResults: {} },
      },
    };
    const server = historyTestServer([sequentialStepHistory(1)[0], reviewWaitFor, ...filler, execute]);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3000'));
    fireEvent.click(timelineRow(3000));
    const stub = await screen.findByRole('button', {
      name: '↓ From Review-1 · WaitFor completed · #2 (older page)',
    });
    // The panel's relation line names the event and says which way its page is.
    const jump = await screen.findByRole('button', { name: 'Review-1 · WaitFor completed · #2 (older page)' });
    expect(jump.getAttribute('title')).toBe('Go to #2');
    fireEvent.click(stub);

    await waitFor(() => expect(timelineRow(2).className).toContain('jump-highlighted'));
    expect(timelineRow(2).className).toContain('selected');
    await waitFor(() => expect(Element.prototype.scrollIntoView).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3000'));
    expect(timelineRow(3000).className).toContain('selected');
  });

  it('jumps from a related event on the horizontal Timeline and goes back', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 761px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review' };
    const filler = Array.from({ length: 2997 }, (_, offset): FlowHistoryEvent => ({
      eventId: BigInt(offset + 3),
      eventTime: '2026-10-24T18:00:00Z',
      type: 'ChannelExternalPublish',
      payload: { messages: [] },
      runAttempt: 1,
    }));
    const execute: FlowHistoryEvent = {
      ...stepEvent(3000, 'StepExecuteCompleted', review),
      payload: {
        context: { ...review, waitForCompletedEventId: '2', startedTime: '2026-10-24T19:05:02Z' },
        input: { conditionResults: {} },
      },
    };
    const server = historyTestServer([
      sequentialStepHistory(1)[0],
      stepEvent(2, 'StepWaitForCompleted', review),
      ...filler,
      execute,
    ]);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    const horizontalOption = (eventId: number) => document.querySelector<HTMLElement>(
      `[role="option"][data-event-id="${eventId}"]`,
    );
    await waitFor(() => expect(horizontalOption(3000)).not.toBeNull());
    expect(document.querySelector('.timeline-row')).toBeNull();
    fireEvent.click(horizontalOption(3000)!);
    fireEvent.click(await screen.findByRole('button', { name: 'Review-1 · WaitFor completed · #2 (older page)' }));

    await waitFor(() => expect(horizontalOption(2)?.className).toContain('jump-highlighted'));
    expect(horizontalOption(2)?.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(horizontalOption(3000)?.getAttribute('aria-selected')).toBe('true'));
  });

  it('marks the event the panel shows on the horizontal Timeline, before and after keyboard moves', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 761px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const server = historyTestServer(sequentialStepHistory(30));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    const selectedOption = () => document.querySelector<HTMLElement>('[role="option"][aria-selected="true"]');
    // With no click, the panel shows the newest event, and the strip marks the same one.
    await waitFor(() => expect(selectedOption()).not.toBeNull());
    const newestEventId = Number(selectedOption()!.dataset.eventId);
    expect(selectedOption()!.className).toContain('selected');
    expect(document.querySelector('.sidebar-stack')?.textContent).toContain(`#${newestEventId}`);
    expect([...document.querySelectorAll('.htl-axis-label.selected')].map((label) => label.textContent))
      .toEqual([`#${newestEventId}`]);

    fireEvent.keyDown(screen.getByRole('listbox', { name: 'Timeline events, oldest on the left' }), { key: 'ArrowLeft' });
    await waitFor(() => expect(selectedOption()?.dataset.eventId).toBe(String(newestEventId - 1)));
    expect(selectedOption()!.className).toContain('selected');
    expect(document.querySelector('.htl-axis-label.selected')?.textContent).toBe(`#${newestEventId - 1}`);
  });

  it('renders the whole event panel below the horizontal Timeline, through its last section', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(min-width: 761px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review' };
    const server = historyTestServer([sequentialStepHistory(1)[0], stepEvent(2, 'StepWaitForCompleted', review)]);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    const option = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[role="option"][data-event-id="2"]');
      expect(element).not.toBeNull();
      return element!;
    });
    fireEvent.click(option);
    const panel = document.querySelector<HTMLElement>('.run-content--horizontal-timeline .sidebar-stack');
    expect(panel).not.toBeNull();
    const headings = await waitFor(() => {
      const found = [...panel!.querySelectorAll('h4')].map((heading) => heading.textContent);
      expect(found).toContain('Context');
      return found;
    });
    const lastHeading = [...panel!.querySelectorAll('h4')].at(-1)!;
    expect(lastHeading.textContent).toBe(headings.at(-1));
    expect(lastHeading.closest('[hidden], [aria-hidden="true"]')).toBeNull();
    expect(panel!.style.maxHeight).toBe('');
  });

  it('switches the Events page size, reloads the Latest page, and remembers the choice', async () => {
    const server = historyTestServer(sequentialStepHistory(1505));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1505'));
    expect(eventsRange()).toBe('Showing #506–#1,505');
    const pageSize = screen.getByRole('combobox', { name: 'Page size' }) as HTMLSelectElement;
    expect(pageSize.value).toBe('1000');

    fireEvent.change(pageSize, { target: { value: '100' } });
    await waitFor(() => expect(eventsRange()).toBe('Showing #1,406–#1,505'));
    expect(timelineRowIDs()).toHaveLength(100);
    expect(window.localStorage.getItem('dex.run.events-page-size')).toBe('100');

    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(eventsRange()).toBe('Showing #1,306–#1,405'));

    // The oldest page pairs FlowStart with the events before the next numbered page.
    fireEvent.click(pageButton('Oldest page'));
    await waitFor(() => expect(timelineRowIDs()).toEqual(['5', '4', '3', '2', '1']));
    expect(eventsRange()).toBe('Showing #1–#5');

    fireEvent.change(screen.getByRole('combobox', { name: 'Page size' }), { target: { value: '1000' } });
    await waitFor(() => expect(eventsRange()).toBe('Showing #506–#1,505'));
  });

  it('opens with the stored Events page size', async () => {
    vi.stubGlobal('localStorage', memoryStorage({
      'dex.run.selected-tab': 'timeline',
      'dex.run.events-page-size': '100',
    }));
    const server = historyTestServer(sequentialStepHistory(1505));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(eventsRange()).toBe('Showing #1,406–#1,505'));
    expect((screen.getByRole('combobox', { name: 'Page size' }) as HTMLSelectElement).value).toBe('100');
  });

  it('jumps to a related event and goes back with the 100-event page size', async () => {
    vi.stubGlobal('localStorage', memoryStorage({
      'dex.run.selected-tab': 'timeline',
      'dex.run.events-page-size': '100',
    }));
    const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review' };
    const filler = Array.from({ length: 2997 }, (_, offset): FlowHistoryEvent => ({
      eventId: BigInt(offset + 3),
      eventTime: '2026-10-24T18:00:00Z',
      type: 'ChannelExternalPublish',
      payload: { messages: [] },
      runAttempt: 1,
    }));
    const execute: FlowHistoryEvent = {
      ...stepEvent(3000, 'StepExecuteCompleted', review),
      payload: {
        context: { ...review, waitForCompletedEventId: '2', startedTime: '2026-10-24T19:05:02Z' },
        input: { conditionResults: {} },
      },
    };
    const server = historyTestServer([
      sequentialStepHistory(1)[0],
      stepEvent(2, 'StepWaitForCompleted', review),
      ...filler,
      execute,
    ]);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3000'));
    expect(timelineRowIDs()).toHaveLength(100);
    fireEvent.click(timelineRow(3000));
    fireEvent.click(await screen.findByRole('button', {
      name: '↓ From Review-1 · WaitFor completed · #2 (older page)',
    }));

    await waitFor(() => expect(timelineRow(2).className).toContain('jump-highlighted'));
    expect(timelineRowIDs().length).toBeLessThanOrEqual(100);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3000'));
    expect(timelineRowIDs()).toHaveLength(100);
    expect(timelineRow(3000).className).toContain('selected');
  });

  it('shows the pruned range banner and a muted pruned stub on the oldest retained page', async () => {
    const retained = sequentialStepHistory(5000).filter((event) => event.eventId === 1n || event.eventId >= 4001n);
    const server = historyTestServer(retained);
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('5000'));
    // Only FlowStart precedes the newest 1000 events, so the newest page is also the oldest.
    await screen.findByText('Events #2 to #4000 were removed by the history window; FlowStart is kept.');
    expect(eventsRange()).toBe('Showing #1–#5,000');
    // One page needs no page buttons.
    expect(screen.queryByRole('group', { name: 'Event pages' })).toBeNull();
    expect(timelineRowIDs().at(-1)).toBe('1');
    expect(timelineRowIDs().at(-2)).toBe('4001');
    fireEvent.click(timelineRow(4001));

    const stub = await screen.findByText('↓ From Step-2000 · WaitFor completed (removed by the history window)');
    expect(stub.tagName).toBe('SPAN');
    expect(stub.querySelector('.timeline-pruned-badge')?.textContent).toBe('Pruned');
    expect(stub.getAttribute('title')).toContain('The server keeps only the most recent window of history');
    expect(stub.getAttribute('title')).toContain('Step execution ID: Step-2000.');
  });

  it('appends Live events to the newest page without reloading the history', async () => {
    const server = historyTestServer(sequentialStepHistory(1500));
    const dex = pagedDex(server);
    vi.stubGlobal('fetch', dex.fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1500'));
    await waitFor(() => expect(dex.liveWaits.at(-1)?.get('nextInternalEventId')).toBe('1501'));
    server.requests.length = 0;
    server.events.push(stepEvent(1501, 'StepWaitForCompleted', { stepExecutionId: 'Step-751' }));
    dex.releaseLiveWait();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('1501'));
    expect(timelineRowIDs()).toHaveLength(1000);
    expect(latestEventNumber()).toBe('#1501');
    expect(server.requests).toEqual([{ startInternalEventId: 1501n, estimatePageSize: 1000, nextPageToken: '' }]);
    await waitFor(() => expect(dex.liveWaits.at(-1)?.get('nextInternalEventId')).toBe('1502'));
  });

  it('refreshes a stale pruned range when a window that starts at FlowStart loads', async () => {
    const server = historyTestServer(sequentialStepHistory(6000).filter((event) => event.eventId === 1n || event.eventId >= 4001n));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('6000'));
    // server-zd prunes another chunk after the run page inferred events #2 to #4000.
    server.events = server.events.filter((event) => event.eventId === 1n || event.eventId >= 5001n);
    fireEvent.click(pageButton('Older page'));

    await screen.findByText('Events #2 to #5000 were removed by the history window; FlowStart is kept.');
    expect(timelineRowIDs().at(-2)).toBe('5001');
  });

  it('reclassifies a jump target that was pruned after the page loaded', async () => {
    const server = historyTestServer(crossPageHistory(4500, 6000, 6000).filter((event) => event.eventId === 1n || event.eventId >= 4001n));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('6000'));
    fireEvent.click(timelineRow(6000));
    const stub = await screen.findByRole('button', { name: '↓ From Review-1 · WaitFor completed · #4500 (older page)' });
    server.events = server.events.filter((event) => event.eventId === 1n || event.eventId >= 5001n);
    fireEvent.click(stub);

    const prunedStub = await screen.findByText('↓ From Review-1 · WaitFor completed · #4500 (removed by the history window)');
    expect(prunedStub.tagName).toBe('SPAN');
    expect(screen.queryByText(/is not in the retained history/)).toBeNull();
    expect(timelineRowIDs()[0]).toBe('6000');
  });

  it('reloads the older page on Back after a jump from it', async () => {
    const server = historyTestServer(crossPageHistory(2, 1500, 3000));
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('3000'));
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('2000'));
    fireEvent.click(timelineRow(1500));
    fireEvent.click(await screen.findByRole('button', { name: '↓ From Review-1 · WaitFor completed · #2 (older page)' }));
    await waitFor(() => expect(timelineRow(2).className).toContain('jump-highlighted'));
    server.requests.length = 0;

    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('2000'));
    expect(timelineRow(1500).className).toContain('selected');
    expect(server.requests.map((request) => request.startInternalEventId)).toEqual([1001n]);
  });

  it('reads the reported pruned range, retained boundary, and string context IDs', async () => {
    const events = crossPageHistory(3000, 6000, 6000)
      .filter((event) => event.eventId === 1n || event.eventId >= 4001n)
      .map((event) => {
        const context = event.payload.context as Record<string, unknown> | undefined;
        return context ? { ...event, payload: { ...event.payload, context: { ...context, fromEventId: '1' } } } : event;
      });
    const server = historyTestServer(events);
    server.responseFields = { firstRetainedEventId: 4001, prunedEventIdRange: { startEventId: 2, endEventId: 4000 } };
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('6000'));
    fireEvent.click(timelineRow(6000));
    const stub = await screen.findByText('↓ From Review-1 · WaitFor completed · #3000 (removed by the history window)');
    expect(stub.tagName).toBe('SPAN');
    fireEvent.click(pageButton('Older page'));
    await waitFor(() => expect(timelineRowIDs()[0]).toBe('5000'));

    // The page that starts at the oldest retained event also shows FlowStart, so it is the oldest page.
    await screen.findByText('Events #2 to #4000 were removed by the history window; FlowStart is kept.');
    expect(timelineRowIDs().slice(-2)).toEqual(['4001', '1']);
    expect(eventsRange()).toBe('Showing #1–#5,000');
    expect(pageButtonsDisabled()).toEqual([false, false, true, true]);
  });

  it('uses the reported run-wide pruned range after time travel, where the inference finds none', async () => {
    const review = { stepExecutionId: 'Review-1', fromStepExecutionId: '__start__', stepType: 'Review', fromEventId: '9001' };
    const secondAttempt: FlowHistoryEvent[] = Array.from({ length: 1000 }, (_, offset): FlowHistoryEvent => {
      const eventId = 9001 + offset;
      if (eventId === 9001) {
        return {
          eventId: BigInt(eventId),
          eventTime: '2026-10-24T18:00:00Z',
          type: 'TimeTravelFork',
          payload: { previousRunAttempt: 1, targetRunAttempt: 1, targetEventId: '1' },
          runAttempt: 2,
        };
      }
      if (eventId === 10_000) {
        return {
          ...stepEvent(eventId, 'StepExecuteCompleted', review),
          payload: { context: { ...review, waitForCompletedEventId: '4000' }, input: { conditionResults: {} } },
          runAttempt: 2,
        };
      }
      return { eventId: BigInt(eventId), eventTime: '2026-10-24T18:00:00Z', type: 'ChannelExternalPublish', payload: { messages: [] }, runAttempt: 2 };
    });
    const server = historyTestServer([sequentialStepHistory(1)[0], ...secondAttempt]);
    server.responseFields = { firstRetainedEventId: 5001, prunedEventIdRange: { startEventId: 2, endEventId: 5000 } };
    vi.stubGlobal('fetch', pagedDex(server).fetch);
    renderRun();

    await waitFor(() => expect(timelineRowIDs()[0]).toBe('10000'));
    fireEvent.click(timelineRow(10_000));
    await screen.findByText('↓ From Review-1 · WaitFor completed · #4000 (removed by the history window)');

    await screen.findByText('Events #2 to #5000 were removed by the history window; FlowStart is kept.');
    expect(timelineRowIDs().slice(-2)).toEqual(['9001', '1']);
    // Time travel skips event IDs, so the page count is not exact.
    expect(eventsRange()).toBe('Showing #1–#10,000');
    // One page needs no page buttons.
    expect(screen.queryByRole('group', { name: 'Event pages' })).toBeNull();
  });
});


type StateReply = { historyWindowEvents: number; withBlob?: boolean } | 'fail';

interface HistorySettingsDex {
  /** Answers state reads at once while set; null holds each read until the test replies. */
  immediateStateReply: StateReply | null;
  /** Replies for runs other than run-1. */
  stateReplyByRunId: Record<string, StateReply>;
  runAttempt: number;
  heldStateReads: Array<(reply: StateReply) => void>;
  /** Holds history config updates while set, until the test releases them. */
  shouldHoldConfigUpdates: boolean;
  heldConfigUpdates: Array<() => void>;
  heldBlobLoads: Array<() => void>;
  configUpdates: unknown[];
  /** Fields that replace the summary's, such as a closed status. */
  summaryOverride: Partial<FlowSummary>;
  /** The server info reply; null fails the read. */
  serverInfo: Record<string, unknown> | null;
  /** Holds server info reads while set, until the test answers them; null rejects a read. */
  shouldHoldServerInfo: boolean;
  heldServerInfoReads: Array<(reply: Record<string, unknown> | null) => void>;
}

function historySettingsDex(): HistorySettingsDex {
  const dex: HistorySettingsDex = {
    immediateStateReply: { historyWindowEvents: 500 },
    stateReplyByRunId: {},
    runAttempt: 1,
    heldStateReads: [],
    shouldHoldConfigUpdates: false,
    heldConfigUpdates: [],
    heldBlobLoads: [],
    configUpdates: [],
    summaryOverride: {},
    serverInfo: null,
    shouldHoldServerInfo: false,
    heldServerInfoReads: [],
  };
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  const stateResponse = (reply: StateReply) => {
    if (reply === 'fail') return json({ error: 'GetFlowState failed' }, 502);
    const attributes = reply.withBlob
      ? [{ key: 'note', value: { __dexBlobReference: { id: 'note-blob', kind: 'string' } } }]
      : [];
    return json({ ...emptyState, attributes, flowConfig: { historyWindowEvents: reply.historyWindowEvents } });
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, 'http://dex.test');
    const runId = url.searchParams.get('runId') ?? 'run-1';
    if (url.pathname === '/api/flows/summary') return json({ ...summary(dex.runAttempt), runId, ...dex.summaryOverride });
    if (url.pathname === '/api/flows/state') {
      const runReply = dex.stateReplyByRunId[runId];
      if (runReply) return stateResponse(runReply);
      if (dex.immediateStateReply !== null) return stateResponse(dex.immediateStateReply);
      return new Promise<Response>((resolve) => {
        dex.heldStateReads.push((reply) => resolve(stateResponse(reply)));
      });
    }
    if (url.pathname === '/api/flows/config') {
      dex.configUpdates.push(JSON.parse(init?.body as string));
      if (dex.shouldHoldConfigUpdates) {
        await new Promise<void>((resolve) => dex.heldConfigUpdates.push(resolve));
      }
      return json({ updated: true });
    }
    if (url.pathname === '/api/blobs/load') {
      await new Promise<void>((resolve) => dex.heldBlobLoads.push(resolve));
      return json({ values: { 'string:note-blob': 'note text' } });
    }
    if (url.pathname === '/api/flows/history') return json(lineagePage(firstAttemptLineage, url.searchParams));
    if (isNewestEventProbe(url)) return json({ eventAvailable: true, availableInternalEventId: '3' });
    if (url.pathname === '/api/flows/wait') return new Promise<Response>(() => {});
    if (url.pathname === '/api/server-info') {
      if (dex.shouldHoldServerInfo) {
        return new Promise<Response>((resolve, reject) => {
          dex.heldServerInfoReads.push((reply) => (reply === null
            ? reject(new Error('server info read failed'))
            : resolve(json(reply))));
        });
      }
      if (dex.serverInfo !== null) return json(dex.serverInfo);
    }
    throw new Error(`unexpected request ${input}`);
  }));
  return dex;
}

function runPage(runId: string) {
  return (
    <MemoryRouter initialEntries={['/v1/flows/order-1/run-1']}>
      <PreferencesProvider>
        <RunDetailsPage
         
          flowId="order-1"
          runId={runId}
          runPath={(runID) => `/v1/flows/order-1/${runID}`}
        />
      </PreferencesProvider>
    </MemoryRouter>
  );
}

async function saveHistoryWindow(windowEvents: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Retention window' }));
  fireEvent.change(screen.getByLabelText('Retention window'), { target: { value: windowEvents } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

function settleStateLoads() {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** Answers every held server info read under act; null rejects them. */
async function answerServerInfoReads(dex: HistorySettingsDex, reply: Record<string, unknown> | null) {
  await waitFor(() => expect(dex.heldServerInfoReads.length).toBeGreaterThan(0));
  await act(async () => {
    for (const answer of dex.heldServerInfoReads.splice(0)) answer(reply);
    await new Promise((settled) => setTimeout(settled, 0));
  });
}

describe('history settings on the run page', () => {
  it.each([
    ['0.1.38', 'Whole history'],
    ['0.1.37', 'Last 2,147,483,647 events'],
    ['0.1.0', 'Last 2,147,483,647 events'],
    ['0.1.37-rc.1', 'Last 2,147,483,647 events'],
  ])('shows the window 2147483647 on server-zd %s as %s', async (serverVersion, label) => {
    const dex = historySettingsDex();
    dex.immediateStateReply = { historyWindowEvents: 2147483647 };
    dex.shouldHoldServerInfo = true;
    renderRun();
    const card = (await screen.findByRole('heading', { name: 'Configuration' })).closest('section')!;
    expect(await within(card).findByText('Last 2,147,483,647 events')).toBeTruthy();
    await answerServerInfoReads(dex, { serverEngine: 'zd', serverVersion, currentProtocolVersion: 7 });
    expect(within(card).getByText(label)).toBeTruthy();
  });

  it('keeps the numeric window while the server version loads or cannot be read', async () => {
    const dex = historySettingsDex();
    dex.immediateStateReply = { historyWindowEvents: 2147483647 };
    dex.shouldHoldServerInfo = true;
    renderRun();
    const card = (await screen.findByRole('heading', { name: 'Configuration' })).closest('section')!;
    await waitFor(() => expect(dex.heldServerInfoReads.length).toBeGreaterThan(0));
    expect(await within(card).findByText('Last 2,147,483,647 events')).toBeTruthy();
    await answerServerInfoReads(dex, { serverEngine: 'zd', serverVersion: '0.1.38', currentProtocolVersion: 7 });
    expect(within(card).getByText('Whole history')).toBeTruthy();

    cleanup();
    const failing = historySettingsDex();
    failing.immediateStateReply = { historyWindowEvents: 2147483647 };
    failing.shouldHoldServerInfo = true;
    renderRun();
    const failedCard = (await screen.findByRole('heading', { name: 'Configuration' })).closest('section')!;
    expect(await within(failedCard).findByText('Last 2,147,483,647 events')).toBeTruthy();
    await answerServerInfoReads(failing, null);
    expect(within(failedCard).getByText('Last 2,147,483,647 events')).toBeTruthy();
  });

  it('reads the server version again when the window editor opens after a rollback', async () => {
    const dex = historySettingsDex();
    dex.immediateStateReply = { historyWindowEvents: 2147483647 };
    dex.serverInfo = { serverEngine: 'zd', serverVersion: '0.1.38', currentProtocolVersion: 7 };
    renderRun();
    const card = (await screen.findByRole('heading', { name: 'Configuration' })).closest('section')!;
    expect(await within(card).findByText('Whole history')).toBeTruthy();

    dex.serverInfo = { serverEngine: 'zd', serverVersion: '0.1.37', currentProtocolVersion: 7 };
    fireEvent.click(within(card).getByRole('button', { name: 'Edit Retention window' }));
    expect(await within(card).findByText('Enter a positive whole number of events.')).toBeTruthy();
    expect((within(card).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(within(card).getByText(/Current value: Last 2,147,483,647 events\./)).toBeTruthy();
    expect(dex.configUpdates).toEqual([]);
  });

  it('shows a closed run\'s config read failure in the Configuration card and retries it', async () => {
    const dex = historySettingsDex();
    dex.summaryOverride = { flowStatus: 'Completed', flowStatusCode: 2, closeTime: '2026-10-24T18:00:00Z' };
    dex.immediateStateReply = 'fail';
    renderRun();
    const card = (await screen.findByRole('heading', { name: 'Configuration' })).closest('section')!;
    expect((await within(card).findByRole('alert')).textContent).toBe('GetFlowState failed');

    dex.immediateStateReply = { historyWindowEvents: 300 };
    fireEvent.click(within(card).getByRole('button', { name: 'Retry' }));
    expect(await within(card).findByText('Last 300 events')).toBeTruthy();
    expect(within(card).queryByRole('alert')).toBeNull();
  });

  it('keeps saved values when a state load started before the save resolves after it', async () => {
    const dex = historySettingsDex();
    renderRun();
    await screen.findByText('Last 500 events');

    dex.immediateStateReply = null;
    refreshByResumingLive();
    await waitFor(() => expect(dex.heldStateReads).toHaveLength(1));
    await saveHistoryWindow('800');
    await waitFor(() => expect(dex.heldStateReads).toHaveLength(2));
    expect(dex.configUpdates).toEqual([{ flowId: 'order-1', runId: 'run-1', historyWindowEvents: 800 }]);

    dex.heldStateReads[1]('fail');
    await screen.findByText('GetFlowState failed');
    dex.heldStateReads[0]({ historyWindowEvents: 500 });
    await settleStateLoads();

    expect(screen.getByText('Last 800 events')).toBeTruthy();
    expect(screen.queryByText('Last 500 events')).toBeNull();
  });

  it('keeps saved values across a tab switch while the refresh fails', async () => {
    const dex = historySettingsDex();
    renderRun();
    await screen.findByText('Last 500 events');

    dex.immediateStateReply = 'fail';
    await saveHistoryWindow('800');
    await screen.findByText('GetFlowState failed');
    expect(screen.getByText('Last 800 events')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: 'Streams' }));
    await waitFor(() => expect(screen.queryByText('Last 800 events')).toBeNull());
    fireEvent.click(screen.getByRole('tab', { name: 'State' }));
    expect(await screen.findByText('Last 800 events')).toBeTruthy();
    expect(screen.queryByText('Last 500 events')).toBeNull();
  });

  it('shows the server values from a state load started after the save', async () => {
    const dex = historySettingsDex();
    renderRun();
    await screen.findByText('Last 500 events');

    // Another client wrote 1200 after this save, so the server value must replace the saved one.
    dex.immediateStateReply = { historyWindowEvents: 1200 };
    await saveHistoryWindow('800');

    expect(await screen.findByText('Last 1,200 events')).toBeTruthy();
    expect(screen.queryByText('Last 800 events')).toBeNull();
  });

  it('never lets an older state load overwrite a newer one', async () => {
    const dex = historySettingsDex();
    renderRun();
    await screen.findByText('Last 500 events');

    dex.immediateStateReply = null;
    refreshByResumingLive();
    await waitFor(() => expect(dex.heldStateReads).toHaveLength(1));
    refreshByResumingLive();
    await waitFor(() => expect(dex.heldStateReads).toHaveLength(2));

    dex.heldStateReads[1]({ historyWindowEvents: 900 });
    await screen.findByText('Last 900 events');
    dex.heldStateReads[0]({ historyWindowEvents: 700 });
    await settleStateLoads();

    expect(screen.getByText('Last 900 events')).toBeTruthy();
    expect(screen.queryByText('Last 700 events')).toBeNull();
  });

  it('ignores a save on one run that finishes after the page moved to another run', async () => {
    const dex = historySettingsDex();
    dex.stateReplyByRunId['run-2'] = { historyWindowEvents: 1500 };
    const { rerender } = render(runPage('run-1'));
    await screen.findByText('Last 500 events');

    dex.shouldHoldConfigUpdates = true;
    await saveHistoryWindow('800');
    await waitFor(() => expect(dex.heldConfigUpdates).toHaveLength(1));
    rerender(runPage('run-2'));
    await screen.findByText('Last 1,500 events');

    dex.immediateStateReply = 'fail';
    dex.heldConfigUpdates[0]();
    await settleStateLoads();

    expect(screen.getByText('Last 1,500 events')).toBeTruthy();
    expect(screen.queryByText('Last 800 events')).toBeNull();
  });

  it('ignores a save that finishes after the run attempt changed', async () => {
    const dex = historySettingsDex();
    renderRun();
    await screen.findByText('Last 500 events');

    dex.shouldHoldConfigUpdates = true;
    await saveHistoryWindow('800');
    await waitFor(() => expect(dex.heldConfigUpdates).toHaveLength(1));
    dex.runAttempt = 2;
    dex.immediateStateReply = { historyWindowEvents: 1500 };
    refreshByResumingLive();
    // The card stays in edit mode while its save is pending, so the editor names the new current value.
    await screen.findByText(/Current value: Last 1,500 events\./);

    dex.immediateStateReply = 'fail';
    dex.heldConfigUpdates[0]();
    await settleStateLoads();

    expect(screen.getByText('Last 1,500 events')).toBeTruthy();
    expect(screen.queryByText('Last 800 events')).toBeNull();
  });

  it('keeps saved values when a pre-save load finishes blob hydration after the save', async () => {
    const dex = historySettingsDex();
    dex.immediateStateReply = { historyWindowEvents: 500, withBlob: true };
    renderRun();
    await screen.findByText('Last 500 events');
    await waitFor(() => expect(dex.heldBlobLoads).toHaveLength(1));

    dex.immediateStateReply = 'fail';
    await saveHistoryWindow('800');
    await screen.findByText('GetFlowState failed');
    dex.heldBlobLoads[0]();
    await settleStateLoads();

    expect(screen.getByText('Last 800 events')).toBeTruthy();
    expect(screen.queryByText('Last 500 events')).toBeNull();
  });
});
