// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowState, FlowSummary } from '@/lib/types';
import { FlowOverview } from './FlowOverview';
import { buildHistorySettingsUpdate, FlowConfigCard, flowConfigFieldHints, formatStateSize } from './FlowConfigCard';

const runningSummary: FlowSummary = {
  flowId: 'session-1',
  runId: 'run-1',
  firstRunId: 'run-1',
  requestId: 'request-1',
  flowType: 'SessionFlow',
  flowStatus: 'Running',
  flowStatusCode: 1,
  startTime: '2026-11-01T00:00:00Z',
  closeTime: null,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Flow config card', () => {
  it('shows each field in plain words, with unset fields as the server default', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{ stepDurability: 1 }} onSaved={vi.fn()} />);
    const value = (label: string) => screen.getByText(label, { selector: 'dt > span' }).closest('dt')?.nextElementSibling?.textContent;
    expect(value('Retention window')).toContain('Server default');
    expect(value('Step durability')).toContain('Sync');
    expect(value('Active step search')).toContain('Server default');
    expect(value('Sync Attribute stores')).toContain('Server default');
    expect(value('Offload history')).toBe('On (default)');
    // Every field explains what it does for the run, then whether it can change.
    expect(screen.getAllByRole('img').map((hint) => hint.getAttribute('aria-label'))).toEqual([
      flowConfigFieldHints.historyWindowEvents,
      flowConfigFieldHints.stepDurability,
      flowConfigFieldHints.activeStepSearchMode,
      flowConfigFieldHints.attributeStoreNames,
      flowConfigFieldHints.offloadHistory,
      flowConfigFieldHints.stateSize,
    ]);
    expect(flowConfigFieldHints.offloadHistory).toMatch(/^Whether Dex moves this run's history to object storage/);
    expect(flowConfigFieldHints.historyWindowEvents).toMatch(/can be changed but not cleared\.$/);
    // A server that does not report the state size leaves it unknown, never a wrong number.
    expect(value('State size')).toBe('Unknown');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('shows the run state size against its budget, with a bar that warns near the limit', () => {
    const { rerender } = render(
      <FlowConfigCard
        summary={{ ...runningSummary, stateBytes: 30 * 1024 * 1024, maxStateBytes: 64 * 1024 * 1024 }}
        flowConfig={{}}
      />,
    );
    const value = (label: string) => screen.getByText(label, { selector: 'dt > span' }).closest('dt')?.nextElementSibling;
    expect(value('State size')?.textContent).toBe('30 / 64 MB');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('47');
    expect(value('State size')?.querySelector('.state-size')?.className).not.toMatch(/is-near|is-over/);

    rerender(
      <FlowConfigCard
        summary={{ ...runningSummary, stateBytes: 60 * 1024 * 1024, maxStateBytes: 64 * 1024 * 1024 }}
        flowConfig={{}}
      />,
    );
    expect(value('State size')?.querySelector('.state-size')?.className).toContain('is-near');

    rerender(
      <FlowConfigCard
        summary={{ ...runningSummary, stateBytes: 65 * 1024 * 1024, maxStateBytes: 64 * 1024 * 1024 }}
        flowConfig={{}}
      />,
    );
    expect(value('State size')?.querySelector('.state-size')?.className).toContain('is-over');
    const overBar = screen.getByRole('progressbar', { name: 'State budget used' });
    expect(overBar.getAttribute('aria-valuenow')).toBe('100');
    expect(overBar.getAttribute('aria-valuetext')).toBe('68,157,440 of 67,108,864 bytes, over budget');
  });

  it('names the exact bytes for assistive technology and draws no fill at zero usage', () => {
    const { rerender } = render(
      <FlowConfigCard summary={{ ...runningSummary, stateBytes: 1536, maxStateBytes: 4096 }} flowConfig={{}} />,
    );
    const bar = screen.getByRole('progressbar', { name: 'State budget used' });
    expect(bar.getAttribute('aria-valuetext')).toBe('1,536 of 4,096 bytes, 38%');
    expect(bar.children).toHaveLength(1);

    rerender(<FlowConfigCard summary={{ ...runningSummary, stateBytes: 0, maxStateBytes: 64 * 1024 * 1024 }} flowConfig={{}} />);
    const value = screen.getByText('State size', { selector: 'dt > span' }).closest('dt')?.nextElementSibling;
    expect(value?.textContent).toBe('0 B / 64 MB');
    const emptyBar = screen.getByRole('progressbar', { name: 'State budget used' });
    expect(emptyBar.getAttribute('aria-valuetext')).toBe('0 of 67,108,864 bytes, 0%');
    expect(emptyBar.children).toHaveLength(0);
  });

  it('shows Unknown when either number is missing or the budget is zero', () => {
    const value = () => screen.getByText('State size', { selector: 'dt > span' }).closest('dt')?.nextElementSibling?.textContent;
    const { rerender } = render(<FlowConfigCard summary={{ ...runningSummary, stateBytes: 1024 }} flowConfig={{}} />);
    expect(value()).toBe('Unknown');
    rerender(<FlowConfigCard summary={{ ...runningSummary, maxStateBytes: 64 * 1024 * 1024 }} flowConfig={{}} />);
    expect(value()).toBe('Unknown');
    rerender(<FlowConfigCard summary={{ ...runningSummary, stateBytes: 1024, maxStateBytes: 0 }} flowConfig={{}} />);
    expect(value()).toBe('Unknown');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('shows the state size from the summary while the configuration is not loaded', () => {
    const onRetryLoad = vi.fn();
    render(
      <FlowConfigCard
        summary={{ ...runningSummary, stateBytes: 30 * 1024 * 1024, maxStateBytes: 64 * 1024 * 1024 }}
        flowConfig={undefined}
        loadError="State read failed"
        onRetryLoad={onRetryLoad}
      />,
    );
    expect(screen.getByRole('alert').textContent).toBe('State read failed');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
    const value = screen.getByText('State size', { selector: 'dt > span' }).closest('dt')?.nextElementSibling;
    expect(value?.textContent).toBe('30 / 64 MB');
  });

  it('formats state sizes in 1024-based units with one decimal when small', () => {
    expect(formatStateSize(30 * 1024 * 1024, 64 * 1024 * 1024)).toBe('30 / 64 MB');
    expect(formatStateSize(1536, 64 * 1024 * 1024)).toBe('1.5 KB / 64 MB');
    expect(formatStateSize(512, 128 * 1024)).toBe('512 B / 128 KB');
    expect(formatStateSize(Math.round(2.25 * 1024 * 1024), 4 * 1024 * 1024)).toBe('2.3 / 4 MB');
    expect(formatStateSize(0, 1024 * 1024 * 1024)).toBe('0 B / 1 GB');
  });

  it('shows run overrides and hides fields with no meaning to a reader', () => {
    render(
      <FlowConfigCard
        summary={runningSummary}
        flowConfig={{
          historyWindowEvents: 2500,
          stepDurability: 2,
          activeStepSearchMode: 2,
          attributeStoreNames: {},
          offloadHistory: false,
          deleteExpiredHistoryObjects: false,
          workerTarget: { isPullMode: true, taskQueue: 'gpu' },
        }}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText('Last 2,500 events')).toBeTruthy();
    expect(screen.getByText('Async')).toBeTruthy();
    expect(screen.getByText('Steps with WaitFor')).toBeTruthy();
    expect(screen.getByText('None, synchronization off')).toBeTruthy();
    expect(screen.getByText('Off', { selector: '.flow-config-value' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/gpu|isPullMode|workerTarget|Worker target|delete/i);
  });

  it('offers Edit only for the fields UpdateFlowConfig applies', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={vi.fn()} />);
    expect(screen.getAllByRole('button', { name: /^Edit / }).map((button) => button.getAttribute('aria-label'))).toEqual([
      'Edit Retention window',
      'Edit Step durability',
      'Edit Active step search',
      'Edit Sync Attribute stores',
    ]);
    expect(screen.getByRole('img', { name: flowConfigFieldHints.offloadHistory })).toBeTruthy();
  });

  it('treats a running run without a stored config as server defaults', () => {
    const state = {
      flowConfig: null,
      attributes: [],
      activeStepExecutions: [],
      queuedSteps: [],
      pendingChannelMessages: {},
      completedSteps: [],
    } as unknown as FlowState;
    render(
      <FlowOverview summary={runningSummary} events={[]} state={state} onHistorySettingsSaved={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'Edit Retention window' })).toBeTruthy();
    expect(screen.getAllByText('Server default')).toHaveLength(4);
  });

  it('shows a closed run\'s config read-only', () => {
    render(
      <FlowConfigCard
        summary={{ ...runningSummary, flowStatus: 'Completed', flowStatusCode: 2 }}
        flowConfig={{ historyWindowEvents: 300, stepDurability: 2 }}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
    expect(screen.getByText('Last 300 events')).toBeTruthy();
    expect(screen.getByText(/run is closed/)).toBeTruthy();
  });

  it('says when the config is not loaded', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={undefined} onSaved={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
    expect(screen.getByText(/configuration is not loaded/)).toBeTruthy();
  });

  it('shows why the config could not be loaded, with Retry', () => {
    const onRetryLoad = vi.fn();
    render(
      <FlowConfigCard summary={runningSummary} flowConfig={undefined} loadError="GetFlowState failed" onRetryLoad={onRetryLoad} />,
    );
    expect(screen.getByRole('alert').textContent).toBe('GetFlowState failed');
    expect(screen.queryByText(/configuration is not loaded/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
  });

  it('sends only the edited window and refreshes the run state', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ updated: true }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn(async () => {});
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={onSaved} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Retention window'), { target: { value: '800' } });
    fireEvent.click(save);

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ historyWindowEvents: 800 }, runningSummary));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/flows/config');
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body as string)).toEqual({ flowId: 'session-1', runId: 'run-1', historyWindowEvents: 800 });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  });

  it('edits step durability, active step search and Attribute stores one at a time', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(
      JSON.stringify({ updated: true }),
      { status: 200 },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn(async () => {});
    render(
      <FlowConfigCard summary={runningSummary} flowConfig={{ attributeStoreNames: { names: ['primary'] } }} onSaved={onSaved} />,
    );
    const lastBody = () => JSON.parse(fetchMock.mock.calls.at(-1)![1]!.body as string);
    const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;

    fireEvent.click(screen.getByRole('button', { name: 'Edit Step durability' }));
    expect(screen.queryByRole('button', { name: 'Edit Active step search' })).toBeNull();
    // An unset select opens with nothing chosen, so Save waits for a choice.
    expect((screen.getByLabelText('Step durability') as HTMLSelectElement).value).toBe('');
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Step durability'), { target: { value: '2' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith({ stepDurability: 2 }, runningSummary));
    expect(lastBody()).toEqual({ flowId: 'session-1', runId: 'run-1', stepDurability: 2 });

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Active step search' }));
    fireEvent.change(screen.getByLabelText('Active step search'), { target: { value: '3' } });
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith({ activeStepSearchMode: 3 }, runningSummary));

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Sync Attribute stores' }));
    const names = screen.getByLabelText('Sync Attribute stores') as HTMLInputElement;
    expect(names.value).toBe('primary');
    expect(save().disabled).toBe(true);
    // Clearing the box is not a way to turn sync off.
    fireEvent.change(names, { target: { value: '' } });
    expect(save().disabled).toBe(true);
    expect(screen.getByText('Enter at least one store name, or choose Turn sync off.')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Turn sync off for this run'));
    expect(screen.getByText(/stop syncing to any store/)).toBeTruthy();
    fireEvent.click(save());
    await waitFor(() => expect(onSaved).toHaveBeenLastCalledWith({ attributeStoreNames: { names: [] } }, runningSummary));
    expect(lastBody()).toEqual({ flowId: 'session-1', runId: 'run-1', attributeStoreNames: [] });
  });

  it('opens each editor on the current value and keeps Save off until it changes', () => {
    render(
      <FlowConfigCard
        summary={runningSummary}
        flowConfig={{ historyWindowEvents: 5000, stepDurability: 1, activeStepSearchMode: 2 }}
        onSaved={vi.fn()}
      />,
    );
    const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const windowInput = screen.getByLabelText('Retention window') as HTMLInputElement;
    expect(windowInput.value).toBe('5000');
    expect(save().disabled).toBe(true);
    expect(screen.getByText(/Current value: Last 5,000 events\. A saved value cannot return to Server default later\./)).toBeTruthy();
    fireEvent.change(windowInput, { target: { value: '800' } });
    expect(save().disabled).toBe(false);
    expect(screen.getByText(
      'This window is smaller than 5,000 events, so older events may be deleted for good. '
        + 'Pruning runs after the next event.',
    )).toBeTruthy();
    fireEvent.change(windowInput, { target: { value: '9000' } });
    expect(screen.queryByText(/deleted for good/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Edit Step durability' }));
    expect((screen.getByLabelText('Step durability') as HTMLSelectElement).value).toBe('1');
    expect(save().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    fireEvent.click(screen.getByRole('button', { name: 'Edit Active step search' }));
    expect((screen.getByLabelText('Active step search') as HTMLSelectElement).value).toBe('2');
    expect(save().disabled).toBe(true);
  });

  it('labels each editor by its row name alone, with the format in the help line', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const editor = document.querySelector('.flow-config-editor')!;
    expect(editor.querySelector('label')).toBeNull();
    expect(screen.queryByText('Retention window (events)')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Retention window' })).toBeTruthy();
    expect(screen.getByText('Number of events.')).toBeTruthy();
  });

  it('lays a row being edited across the card, below its name', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const row = screen.getByLabelText('Retention window').closest('dd')!.parentElement!;
    expect(row.className).toBe('is-editing');
    expect(row.querySelector('dt')?.textContent).toContain('Retention window');
  });

  it('shows a server rejection inline and stays in edit mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'history window exceeds history.maxWindowEvents', grpcCode: 3 }),
      { status: 400 },
    )));
    const onSaved = vi.fn(async () => {});
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={onSaved} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    fireEvent.change(screen.getByLabelText('Retention window'), { target: { value: '900000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('history window exceeds history.maxWindowEvents');
    expect(screen.getByLabelText('Retention window').getAttribute('aria-invalid')).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('rejects an invalid window without a request', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    fireEvent.change(screen.getByLabelText('Retention window'), { target: { value: '1.5' } });

    expect(screen.getByText('Enter a positive whole number of events.')).toBeTruthy();
    const windowInput = screen.getByLabelText('Retention window');
    expect(windowInput.getAttribute('aria-invalid')).toBe('true');
    const notes = document.getElementById(windowInput.getAttribute('aria-describedby')!);
    expect(notes?.textContent).toContain('Enter a positive whole number of events.');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes an open editor and drops its draft when the run stops running', () => {
    const onSaved = vi.fn(async () => {});
    const { rerender } = render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    fireEvent.change(screen.getByLabelText('Retention window'), { target: { value: '800' } });

    const completed: FlowSummary = { ...runningSummary, flowStatus: 'Completed', flowStatusCode: 2 };
    rerender(<FlowConfigCard summary={completed} flowConfig={{}} onSaved={onSaved} />);
    expect(screen.queryByRole('textbox', { name: 'Retention window' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();

    rerender(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={onSaved} />);
    expect(screen.queryByRole('textbox', { name: 'Retention window' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Edit Retention window' })).toBeTruthy();
  });

  it('opens the Attribute stores editor of a run with sync off on Turn sync off, without an error', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{ attributeStoreNames: { names: [] } }} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Sync Attribute stores' }));
    expect((screen.getByLabelText('Turn sync off for this run') as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByText('Enter at least one store name, or choose Turn sync off.')).toBeNull();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows an enum value with no matching option as Unknown and lets another be chosen', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ updated: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn(async () => {});
    render(<FlowConfigCard summary={runningSummary} flowConfig={{ stepDurability: 7 }} onSaved={onSaved} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Step durability' }));
    const select = screen.getByLabelText('Step durability') as HTMLSelectElement;
    expect(select.value).toBe('7');
    const unknown = screen.getByRole('option', { name: 'Unknown (7)' }) as HTMLOptionElement;
    expect(unknown.disabled).toBe(true);
    expect(unknown.selected).toBe(true);
    fireEvent.change(select, { target: { value: '1' } });
    expect(select.value).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith({ stepDurability: 1 }, runningSummary));
  });
});

describe('history settings update', () => {
  const current = { historyWindowEvents: 500 };

  it('leaves out unchanged values', () => {
    for (const supportsUnlimitedWindow of [false, true]) {
      expect(buildHistorySettingsUpdate(current, '500', supportsUnlimitedWindow)).toEqual({ update: {} });
      expect(buildHistorySettingsUpdate(current, ' ', supportsUnlimitedWindow)).toEqual({ update: {} });
    }
  });

  it('includes a changed window and never the deletion switch', () => {
    expect(buildHistorySettingsUpdate(current, '600', false)).toEqual({
      update: { historyWindowEvents: 600 },
    });
  });

  it('rejects windows that are not whole 32-bit numbers of at least 0', () => {
    for (const text of ['-1', '1.5', 'abc', '2147483648']) {
      expect(buildHistorySettingsUpdate(current, text, true)).toHaveProperty('error');
    }
  });

  it('sends 0 for the whole history and treats the recorded 2147483647 as the same window', () => {
    expect(buildHistorySettingsUpdate(current, '0', true)).toEqual({ update: { historyWindowEvents: 0 } });
    const unlimited = { historyWindowEvents: 2147483647 };
    expect(buildHistorySettingsUpdate(unlimited, '0', true)).toEqual({ update: {} });
    expect(buildHistorySettingsUpdate(unlimited, '2147483647', true)).toEqual({ update: {} });
    expect(buildHistorySettingsUpdate(unlimited, '600', true)).toEqual({ update: { historyWindowEvents: 600 } });
  });

  it('accepts only positive windows for a server without unlimited windows', () => {
    expect(buildHistorySettingsUpdate(current, '0', false)).toEqual({
      error: 'Enter a positive whole number of events.',
    });
    const largest = { historyWindowEvents: 2147483647 };
    expect(buildHistorySettingsUpdate(largest, '2147483647', false)).toEqual({ update: {} });
    expect(buildHistorySettingsUpdate(largest, '600', false)).toEqual({ update: { historyWindowEvents: 600 } });
  });
});

describe('unlimited history window', () => {
  it('shows the recorded unlimited window as the whole history and opens its editor on 0', () => {
    const onWindowEditorOpen = vi.fn();
    render(
      <FlowConfigCard
        summary={runningSummary}
        flowConfig={{ historyWindowEvents: 2147483647 }}
        onSaved={vi.fn()}
        supportsUnlimitedWindow
        onWindowEditorOpen={onWindowEditorOpen}
      />,
    );
    expect(screen.getByText('Whole history')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    expect(onWindowEditorOpen).toHaveBeenCalledTimes(1);
    const windowInput = screen.getByLabelText('Retention window') as HTMLInputElement;
    expect(windowInput.value).toBe('0');
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(windowInput, { target: { value: '600' } });
    expect(screen.getByText(
      'This window is smaller than the whole history, so older events may be deleted for good. '
        + 'Pruning runs after the next event.',
    )).toBeTruthy();
  });

  it('warns that a finite window may prune a run on the server default window', () => {
    render(<FlowConfigCard summary={runningSummary} flowConfig={{}} onSaved={vi.fn()} supportsUnlimitedWindow />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const windowInput = screen.getByLabelText('Retention window');
    const warning = 'This run uses the server default window, so a finite window may delete older events for good. '
      + 'Pruning runs after the next event.';
    for (const value of ['20000', '90000']) {
      fireEvent.change(windowInput, { target: { value } });
      expect(screen.getByText(warning)).toBeTruthy();
    }
    fireEvent.change(windowInput, { target: { value: '0' } });
    expect(screen.queryByText(/deleted for good/)).toBeNull();
  });

  it('keeps the numeric window and positive input until the server confirms unlimited windows', () => {
    render(
      <FlowConfigCard
        summary={runningSummary}
        flowConfig={{ historyWindowEvents: 2147483647 }}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByText('Last 2,147,483,647 events')).toBeTruthy();
    expect(screen.queryByText('Whole history')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Edit Retention window' }));
    const windowInput = screen.getByLabelText('Retention window') as HTMLInputElement;
    expect(windowInput.value).toBe('2147483647');
    expect(screen.getByText('Number of events.')).toBeTruthy();
    fireEvent.change(windowInput, { target: { value: '0' } });
    expect(screen.getByText('Enter a positive whole number of events.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
