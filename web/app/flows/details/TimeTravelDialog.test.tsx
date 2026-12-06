// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreferencesProvider } from '@/app/providers';
import { historyPageOf } from '@/lib/historyEventId';
import type { FlowHistoryEvent, FlowSummary } from '@/lib/types';
import { FlowStatePanel } from './FlowStatePanel';
import { TimeTravelDialog } from './TimeTravelDialog';

const event: FlowHistoryEvent = {
  eventId: 42n,
  eventTime: '2026-08-15T12:00:00Z',
  type: 'StepExecuteCompleted',
  payload: { context: { stepExecutionId: 'ChargeOrder-2' } },
};

const summary: FlowSummary = {
  flowId: 'order-1',
  runId: 'run-1',
  firstRunId: 'run-1',
  requestId: 'request-1',
  flowType: 'OrderFlow',
  flowStatus: 'Running',
  flowStatusCode: 1,
  startTime: '2026-08-15T11:00:00Z',
  closeTime: null,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('selected event time travel', () => {
  it('does not duplicate the toolbar action in the selected event panel', () => {
    const markup = renderToStaticMarkup(
      <PreferencesProvider>
        <FlowStatePanel
          selectedEvent={event}
          history={[event]}
          parentFlowId="order-1"
        />
      </PreferencesProvider>,
    );

    expect(markup).not.toContain('Critical action');
    expect(markup).not.toContain('Review time travel');
  });

  it('opens with the selected Step execution and method prefilled', () => {
    const markup = renderToStaticMarkup(
      <MemoryRouter>
        <TimeTravelDialog
          open
          summary={summary}
          events={[event]}
          initialEvent={event}
          runAttempt={0}
          timezone="local"
          supportsRunHistoryForks
          onClose={() => {}}
          onTimeTraveled={() => {}}
        />
      </MemoryRouter>,
    );

    expect(markup).toContain('<option value="4" selected="">Step execution ID</option>');
    expect(markup).toContain('value="ChargeOrder-2"');
    expect(markup).toContain('<option value="2" selected="">Execute</option>');
    expect(markup).toContain('creates a new run from');
  });

  it('describes a new run attempt when the Server keeps the run ID', () => {
    const markup = renderToStaticMarkup(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 2 }}
        events={[event]}
        initialEvent={null}
        runAttempt={1}
        timezone="UTC"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={() => {}}
      />,
    );

    expect(markup).toContain('Time travel to a new run attempt');
    expect(markup).toContain('Searching the history of run attempt 1.');
  });
});

describe('time travel requests', () => {
  it('sends the event time in RFC 3339 UTC and the viewed run attempt', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 3 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    const onClose = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 2 }}
        events={[event]}
        initialEvent={null}
        runAttempt={1}
        timezone="UTC"
        supportsRunHistoryForks
        onClose={onClose}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Time travel point' }), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Target (UTC)'), { target: { value: '2026-10-24T17:30:05' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'replay the fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalledWith({ runId: 'run-1', runAttempt: 3 }));
    expect(onClose).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/flows/time-travel');
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      flowId: 'order-1',
      runId: 'run-1',
      timeTravelType: 2,
      reason: 'replay the fix',
      historyEventTime: '2026-10-24T17:30:05.000Z',
      skipWritesReapply: true,
      subFlowResetPolicy: 4,
      runAttempt: 1,
    });
  });

  it('shows only the common fields until Advanced is opened', () => {
    render(
      <TimeTravelDialog
        open
        summary={summary}
        events={[event]}
        initialEvent={event}
        runAttempt={0}
        timezone="local"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={() => {}}
      />,
    );

    const advanced = screen.getByRole('button', { name: 'Advanced' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('checkbox', { name: 'Apply later writes again' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Time travel point' })).toBeTruthy();
    expect(screen.getByLabelText('Target')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Step method' })).toBeTruthy();
    expect(screen.getByLabelText('Reason')).toBeTruthy();

    fireEvent.click(advanced);

    expect(advanced.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(advanced.getAttribute('aria-controls') ?? '')?.hidden).toBe(false);
    const reapply = screen.getByRole('checkbox', { name: 'Apply later writes again' }) as HTMLInputElement;
    expect(reapply.checked).toBe(false);
    const help = document.getElementById(reapply.getAttribute('aria-describedby') ?? '');
    expect(help?.textContent).toMatch(/^Off: RPC calls, Channel messages, and Attribute writes that came after this point are not applied again/);
    expect(screen.getByRole('combobox', { name: /^SubFlow reset policy/ })).toBeTruthy();
  });

  it('collapses Advanced and skips write reapply again when the same dialog reopens', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 2 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    const props = {
      summary: { ...summary, runAttempt: 1 },
      events: [event],
      initialEvent: event,
      runAttempt: 0,
      timezone: 'UTC' as const,
      supportsRunHistoryForks: true,
      onClose: () => {},
      onTimeTraveled,
    };
    const { rerender } = render(<TimeTravelDialog open {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Apply later writes again' }));
    expect((screen.getByRole('checkbox', { name: 'Apply later writes again' }) as HTMLInputElement).checked).toBe(true);

    rerender(<TimeTravelDialog open={false} {...props} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<TimeTravelDialog open {...props} />);

    const advanced = screen.getByRole('button', { name: 'Advanced' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('checkbox', { name: 'Apply later writes again' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'wait for a new approval' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toMatchObject({
      skipWritesReapply: true,
    });
  });

  it('applies later writes again only when Advanced turns it on', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 2 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 1 }}
        events={[event]}
        initialEvent={event}
        runAttempt={0}
        timezone="UTC"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Apply later writes again' }));
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'apply the approvals again' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      flowId: 'order-1',
      runId: 'run-1',
      timeTravelType: 4,
      reason: 'apply the approvals again',
      stepExecutionId: 'ChargeOrder-2',
      stepMethod: 2,
      skipWritesReapply: false,
      subFlowResetPolicy: 4,
    });
  });

  it('sends the event ID of a history event above 2^53 unchanged', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 2 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const [largeEvent] = historyPageOf(JSON.parse(
      '{"events":[{"eventId":"9007199254740993","eventTime":null,"type":"StepExecuteCompleted","payload":{}}]}',
    )).events;
    const onTimeTraveled = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 1 }}
        events={[largeEvent]}
        initialEvent={null}
        runAttempt={0}
        timezone="UTC"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Time travel point' }), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'replay' } });
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: String(largeEvent.eventId) } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string))
      .toMatchObject({ timeTravelType: 6, eventId: '9007199254740993' });
  });

  it('sends an event ID point and the chosen SubFlow reset policy', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 2 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 1 }}
        events={[event]}
        initialEvent={null}
        runAttempt={0}
        timezone="UTC"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Time travel point' }), { target: { value: '6' } });
    const button = screen.getByRole('button', { name: 'Time travel' });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'replay' } });
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: '0' } });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: '42' } });
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    fireEvent.change(screen.getByRole('combobox', { name: /^SubFlow reset policy/ }), { target: { value: '3' } });
    fireEvent.click(button);

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      flowId: 'order-1',
      runId: 'run-1',
      timeTravelType: 6,
      reason: 'replay',
      eventId: '42',
      skipWritesReapply: true,
      subFlowResetPolicy: 3,
    });
  });

  it('reports a new run ID from a Server without run attempts', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-2', runAttempt: 0 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={summary}
        events={[event]}
        initialEvent={event}
        runAttempt={0}
        timezone="local"
        supportsRunHistoryForks
        onClose={() => {}}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'retry' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalledWith({ runId: 'run-2', runAttempt: 0 }));
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.runAttempt).toBeUndefined();
    expect(body.stepExecutionId).toBe('ChargeOrder-2');
  });

  it('offers neither the event ID point nor a SubFlow reset policy before server protocol 6', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ runId: 'run-1', runAttempt: 2 }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onTimeTraveled = vi.fn();
    render(
      <TimeTravelDialog
        open
        summary={{ ...summary, runAttempt: 1 }}
        events={[event]}
        initialEvent={null}
        runAttempt={0}
        timezone="UTC"
        supportsRunHistoryForks={false}
        onClose={() => {}}
        onTimeTraveled={onTimeTraveled}
      />,
    );

    const points = screen.getByRole('combobox', { name: 'Time travel point' }) as HTMLSelectElement;
    expect([...points.options].map((option) => option.textContent)).not.toContain('Event ID');
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByRole('checkbox', { name: 'Apply later writes again' })).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'replay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Time travel' }));

    await waitFor(() => expect(onTimeTraveled).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)).toEqual({
      flowId: 'order-1',
      runId: 'run-1',
      timeTravelType: 1,
      reason: 'replay',
      skipWritesReapply: true,
    });
  });
});
