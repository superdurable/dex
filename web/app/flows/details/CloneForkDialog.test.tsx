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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PreferencesProvider } from '@/app/providers';
import { historyPageOf } from '@/lib/historyEventId';
import type { FlowHistoryEvent, FlowSummary } from '@/lib/types';
import { sessionTaskQueue } from '../../agents/sessionFork';
import { CloneForkDialog } from './CloneForkDialog';
import { FlowStatePanel } from './FlowStatePanel';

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
  runAttempt: 2,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDialog(overrides: Partial<Parameters<typeof CloneForkDialog>[0]> = {}) {
  const onCloneForked = vi.fn();
  const onClose = vi.fn();
  render(
    <CloneForkDialog
      open
      summary={summary}
      events={[event]}
      initialEvent={event}
      runAttempt={0}
      sourceTaskQueue="orders"
      sourceTaskQueueStatus="loaded"
      isAgentSessionDefinition={false}
      isSourceRunning
      timezone="UTC"
      onClose={onClose}
      onCloneForked={onCloneForked}
      {...overrides}
    />,
  );
  return { onCloneForked, onClose };
}

function stubCloneFork() {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
    JSON.stringify({ flowId: 'order-1-copy', runId: 'copy-run', sourceRunId: 'run-1', sourceRunAttempt: 1, sourceEventId: '42' }),
    { status: 200 },
  ));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function requestBody(fetchMock: ReturnType<typeof stubCloneFork>): Record<string, unknown> {
  return JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
}

function openAdvanced() {
  fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
}

describe('Clone fork Advanced section', () => {
  it('shows only the point, new Flow ID, and reason until Advanced is opened', () => {
    renderDialog();

    const advanced = screen.getByRole('button', { name: 'Advanced' });
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('textbox', { name: /^Task queue/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^ID reuse policy/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^SubFlow reset policy/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Clone fork point' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: /^New Flow ID/ })).toBeTruthy();
    expect(screen.getByLabelText('Reason')).toBeTruthy();

    fireEvent.click(advanced);

    expect(advanced.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('textbox', { name: /^Task queue/ })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /^ID reuse policy/ })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: /^SubFlow reset policy/ })).toBeTruthy();
    // CloneForkFlow never applies the source's later input, so there is nothing to choose.
    expect(screen.queryByRole('checkbox', { name: 'Apply later writes again' })).toBeNull();

    fireEvent.click(advanced);
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('textbox', { name: /^Task queue/ })).toBeNull();
  });

  it('keeps Advanced open while the task queue is invalid', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'try a fix' } });
    const button = screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement;
    const advanced = screen.getByRole('button', { name: 'Advanced' });
    expect(button.disabled).toBe(false);

    fireEvent.click(advanced);
    const taskQueue = screen.getByRole('textbox', { name: /^Task queue/ });
    fireEvent.change(taskQueue, { target: { value: 'dex.reserved' } });
    expect(taskQueue.getAttribute('aria-invalid')).toBe('true');
    expect(document.querySelector('.field-error')?.textContent).toBeTruthy();
    expect(button.disabled).toBe(true);

    fireEvent.click(advanced);
    expect(advanced.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('textbox', { name: /^Task queue/ })).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: /^Task queue/ }), { target: { value: 'orders-fork' } });
    expect(button.disabled).toBe(false);
    expect(advanced.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(advanced);
    expect(advanced.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('textbox', { name: /^Task queue/ })).toBeNull();
  });
});

describe('Clone fork from the selected event', () => {
  it('offers Clone fork beside Time travel for the same events', () => {
    const markup = renderToStaticMarkup(
      <PreferencesProvider>
        <FlowStatePanel
          selectedEvent={event}
          history={[event]}
          parentFlowId="order-1"
          onTimeTravelFromEvent={() => {}}
          onCloneForkFromEvent={() => {}}
        />
      </PreferencesProvider>,
    );
    expect(markup).toContain('Time travel from here…');
    expect(markup).toContain('Clone fork from here…');

    const startMarkup = renderToStaticMarkup(
      <PreferencesProvider>
        <FlowStatePanel
          selectedEvent={{ ...event, type: 'FlowStartedOrContinued', payload: {} }}
          history={[event]}
          parentFlowId="order-1"
          onCloneForkFromEvent={() => {}}
        />
      </PreferencesProvider>,
    );
    expect(startMarkup).not.toContain('Clone fork from here…');
  });

  it('copies the event ID point with the defaults and the viewed run attempt', async () => {
    const fetchMock = stubCloneFork();
    const { onCloneForked, onClose } = renderDialog({ runAttempt: 1 });

    expect((screen.getByRole('combobox', { name: 'Clone fork point' }) as HTMLSelectElement).value).toBe('event-id');
    expect((screen.getByLabelText('Target') as HTMLInputElement).value).toBe('42');
    expect((screen.getByRole('textbox', { name: /^New Flow ID/ }) as HTMLInputElement).value).toMatch(/^order-1-fork-\d{8}-\d{6}$/);
    openAdvanced();
    expect((screen.getByRole('textbox', { name: /^Task queue/ }) as HTMLInputElement).value).toBe('orders');
    fireEvent.change(screen.getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'try a fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));

    await waitFor(() => expect(onCloneForked).toHaveBeenCalledWith({ flowId: 'order-1-copy', runId: 'copy-run' }));
    expect(onClose).toHaveBeenCalled();
    expect(fetchMock.mock.calls[0][0]).toBe('/api/flows/clone-fork?historyEventIdFormat=string');
    expect(requestBody(fetchMock)).toEqual({
      sourceFlowId: 'order-1',
      sourceRunId: 'run-1',
      flowId: 'order-1-copy',
      requestId: expect.any(String),
      pointType: 6,
      eventId: '42',
      idReusePolicy: 0,
      subFlowResetPolicy: 4,
      reason: 'try a fix',
      runAttempt: 1,
    });
  });

  it('sends an event ID above 2^53 read from a history page unchanged', async () => {
    const fetchMock = stubCloneFork();
    const [largeEvent] = historyPageOf(JSON.parse(
      '{"events":[{"eventId":"9007199254740993","eventTime":null,"type":"StepExecuteCompleted","payload":{}}]}',
    )).events;
    renderDialog({ initialEvent: largeEvent });

    expect((screen.getByLabelText('Target') as HTMLInputElement).value).toBe('9007199254740993');
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'try a fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requestBody(fetchMock)).toMatchObject({ pointType: 6, eventId: '9007199254740993' });
  });

  it('sends a changed task queue and the chosen policies', async () => {
    const fetchMock = stubCloneFork();
    renderDialog();

    openAdvanced();
    fireEvent.change(screen.getByRole('textbox', { name: /^Task queue/ }), { target: { value: 'orders-fork' } });
    fireEvent.change(screen.getByRole('combobox', { name: /^ID reuse policy/ }), { target: { value: '4' } });
    fireEvent.change(screen.getByRole('combobox', { name: /^SubFlow reset policy/ }), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'try a fix' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requestBody(fetchMock)).toMatchObject({ taskQueue: 'orders-fork', idReusePolicy: 4, subFlowResetPolicy: 5 });
  });

  it.each([
    { point: 'current', type: 1, target: null, field: {} },
    { point: 'beginning', type: 2, target: null, field: {} },
    { point: 'history-event-time', type: 3, target: '2026-08-15T12:00:00', field: { historyEventTime: '2026-08-15T12:00:00.000Z' } },
    { point: 'step-type', type: 4, target: 'ChargeOrder', field: { stepType: 'ChargeOrder' } },
    { point: 'step-execution-id', type: 5, target: 'ChargeOrder-2', field: { stepExecutionId: 'ChargeOrder-2', stepMethod: 2 } },
    { point: 'event-id', type: 6, target: '9007199254740993', field: { eventId: '9007199254740993' } },
  ])('sends the $point point', async ({ point, type, target, field }) => {
    const fetchMock = stubCloneFork();
    renderDialog({ initialEvent: null, isSourceRunning: true });
    fireEvent.change(screen.getByRole('combobox', { name: 'Clone fork point' }), { target: { value: point } });
    if (target !== null) fireEvent.change(screen.getByLabelText(/^Target/), { target: { value: target } });
    if (point === 'step-execution-id') fireEvent.change(screen.getByRole('combobox', { name: 'Step method' }), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'branch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requestBody(fetchMock)).toMatchObject({ pointType: type, ...field });
  });

  it.each([
    { policy: 1, label: 'Always restart' },
    { policy: 2, label: 'Always fail' },
    { policy: 3, label: 'Always reject' },
    { policy: 4, label: 'Attach, else restart' },
    { policy: 5, label: 'Attach, else fail' },
    { policy: 6, label: 'Attach, else reject' },
  ])('sends SubFlow policy $label', async ({ policy }) => {
    const fetchMock = stubCloneFork();
    renderDialog();
    openAdvanced();
    fireEvent.change(screen.getByRole('combobox', { name: /^SubFlow reset policy/ }), { target: { value: String(policy) } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'branch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requestBody(fetchMock).subFlowResetPolicy).toBe(policy);
  });
});

describe('Clone fork validation', () => {
  it('rejects the source Flow ID and an invalid task queue', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'try a fix' } });
    const button = screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    fireEvent.change(screen.getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1' } });
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Choose a Flow ID other than the source/)).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    expect(button.disabled).toBe(false);
    expect(screen.queryByText(/Choose a Flow ID other than the source/)).toBeNull();
    openAdvanced();
    fireEvent.change(screen.getByRole('textbox', { name: /^Task queue/ }), { target: { value: 'dex.reserved' } });
    expect(button.disabled).toBe(true);
  });

  it('offers the current state only while the source runs, without a run attempt', async () => {
    const fetchMock = stubCloneFork();
    renderDialog({ initialEvent: null, runAttempt: 1, sourceTaskQueue: '' });
    expect((screen.getByRole('combobox', { name: 'Clone fork point' }) as HTMLSelectElement).value).toBe('current');
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'branch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clone fork' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = requestBody(fetchMock);
    expect(body.pointType).toBe(1);
    expect(body.runAttempt).toBeUndefined();
    expect(body.taskQueue).toBeUndefined();

    cleanup();
    renderDialog({ initialEvent: null, isSourceRunning: false });
    const point = screen.getByRole('combobox', { name: 'Clone fork point' }) as HTMLSelectElement;
    expect(point.value).toBe('beginning');
    expect([...point.options].map((option) => option.value)).not.toContain('current');
  });
});

describe('Clone fork of a possible agent session', () => {
  function fillRequiredFields() {
    fireEvent.change(screen.getByRole('textbox', { name: /^New Flow ID/ }), { target: { value: 'order-1-copy' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'branch' } });
  }

  it('blocks a candidate session task queue that Web Crypto cannot check', async () => {
    vi.stubGlobal('crypto', {});
    renderDialog({ sourceTaskQueue: 's-0123456789abcdef0123' });
    fillRequiredFields();
    expect(await screen.findByText(/cannot check whether this run is on its own agent session task queue/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('waits for the source task queue of a session definition', () => {
    renderDialog({ sourceTaskQueue: null, sourceTaskQueueStatus: 'loading', isAgentSessionDefinition: true });
    fillRequiredFields();
    expect((screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('blocks a clone fork when the source task queue could not be read', () => {
    renderDialog({ sourceTaskQueue: null, sourceTaskQueueStatus: 'failed', isAgentSessionDefinition: true });
    fillRequiredFields();
    expect(screen.getByText(/could not read the source run's task queue/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('moves a session to its derived task queue once the source task queue loads', async () => {
    const fetchMock = stubCloneFork();
    const ownTaskQueue = await sessionTaskQueue('order-1');
    const props = {
      open: true,
      summary,
      events: [event],
      initialEvent: event,
      runAttempt: 0,
      isAgentSessionDefinition: true,
      isSourceRunning: true,
      timezone: 'UTC' as const,
      onClose: vi.fn(),
      onCloneForked: vi.fn(),
    };
    const { rerender } = render(<CloneForkDialog {...props} sourceTaskQueue={null} sourceTaskQueueStatus="loading" />);
    fillRequiredFields();
    const button = screen.getByRole('button', { name: 'Clone fork' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    rerender(<CloneForkDialog {...props} sourceTaskQueue={ownTaskQueue} sourceTaskQueueStatus="loaded" />);
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(requestBody(fetchMock)).toMatchObject({
      taskQueue: await sessionTaskQueue('order-1-copy'),
      deleteAttributeKeys: ['SessionTerminalLease', 'SessionLastTerminalEnvironment'],
    });
  });
});
