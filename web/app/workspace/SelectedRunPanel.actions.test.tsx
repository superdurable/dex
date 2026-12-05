// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FlowV2Action, FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkingAsChoiceProvider } from '../agents/WorkingAsChoice';
import { actionState, oneClickPermission } from './RunActions';
import { SelectedRunPanel } from './SelectedRunPanel';
import { readStoredWorkingAs, useWorkingAs, writeStoredWorkingAs } from './useWorkingAs';

vi.mock('../catalog/WebCatalogProvider', () => ({
  useWebCatalog: () => ({
    revisionFor: () => '', definitionUpdateKey: 0, handleDefinitionError: () => false,
    flowTypeDefinitions: {},
  }),
}));
vi.mock('../payloadCodecContext', () => ({ usePayloadCodec: () => ({ codec: null }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

function textInput(fieldName: string, description: string) {
  return { fieldName, description, valueType: 'string' as const, source: 'user' as const, required: true };
}

function action(rpcName: string, label: string, extra: Partial<FlowV2Action> = {}): FlowV2Action {
  return { rpcName, label, requiredPermission: 'case.review', input: { kind: 'none' }, ...extra };
}

const approve = action('approve', 'Approve', {
  primary: true,
  input: { kind: 'object', fields: [textInput('note', 'Approval note')] },
});
const reject = action('reject', 'Reject', {
  input: { kind: 'object', fields: [textInput('reason', 'Why it is rejected')] },
});
const pause = action('pause', 'Pause');
const cancel = action('cancel', 'Cancel case', { confirm: true });
const reassign = action('reassign', 'Reassign', { requiredPermission: 'case.admin' });
const reopen = action('reopen', 'Reopen');

function definition(actions: FlowV2Action[]): FlowV2Definition {
  return {
    indexedAttributes: [],
    summary: { rpcName: 'GetDexSummary', fields: [] },
    display: { rpcName: 'GetDexDisplay', fields: [] },
    actions,
  };
}

/** Records each Action call; the run offers every Action but Reopen. */
function stubRun() {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response('{}');
    }
    return new Response(JSON.stringify({
      flowId: 'case-1', flowType: 'CaseFlow', flowStatus: 'Running', flowStatusCode: 1, isActive: true,
      display: {}, attributeSnapshot: {}, eligibleActions: ['approve', 'reject', 'pause', 'cancel', 'reassign'],
    }));
  }));
  return calls;
}

/** Renders a run whose eligible Actions are all but Reopen, and records each Action call. */
async function renderRun() {
  const calls = stubRun();
  render(
    <SelectedRunPanel
      definition={definition([approve, reject, pause, cancel, reassign, reopen])}
      flowId="case-1"
      flowType="CaseFlow"
      order="actions-first"
      workQueuePermissions={['case.review']}
    />,
  );
  await screen.findByRole('button', { name: 'Approve' });
  return calls;
}

describe('SelectedRunPanel Actions', () => {
  it('shows a row of buttons and no form until one is opened', async () => {
    await renderRun();
    expect(screen.queryByLabelText('Approval note')).toBeNull();
    expect(screen.queryByLabelText('Why it is rejected')).toBeNull();
    expect(screen.getByRole('button', { name: 'Approve' }).dataset.primary).toBe('true');
    expect(screen.getByRole('button', { name: 'Reject' }).dataset.primary).toBeUndefined();
    expect(screen.getByRole('button', { name: 'Approve' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('opens one form at a time, focuses it, and keeps typed values when another opens', async () => {
    await renderRun();
    const approveButton = screen.getByRole('button', { name: 'Approve' });
    fireEvent.click(approveButton);
    const note = screen.getByLabelText('Approval note') as HTMLInputElement;
    expect(document.activeElement).toBe(note);
    expect(approveButton.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(approveButton.getAttribute('aria-controls') ?? '')).toBeTruthy();
    fireEvent.change(note, { target: { value: 'looks right' } });

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(screen.queryByLabelText('Approval note')).toBeNull();
    expect(screen.getByLabelText('Why it is rejected')).toBeTruthy();
    expect(approveButton.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(approveButton);
    expect((screen.getByLabelText('Approval note') as HTMLInputElement).value).toBe('looks right');
  });

  it('folds the open form on Escape and on Close, returning focus to its button', async () => {
    await renderRun();
    const rejectButton = screen.getByRole('button', { name: 'Reject' });
    fireEvent.click(rejectButton);
    fireEvent.keyDown(screen.getByLabelText('Why it is rejected'), { key: 'Escape' });
    expect(screen.queryByLabelText('Why it is rejected')).toBeNull();
    expect(document.activeElement).toBe(rejectButton);

    fireEvent.click(rejectButton);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByLabelText('Why it is rejected')).toBeNull();
  });

  it('submits the open form with its own input and folds it after the Action runs', async () => {
    const calls = await renderRun();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    fireEvent.change(screen.getByLabelText('Approval note'), { target: { value: 'ok' } });
    const form = screen.getByLabelText('Approval note').closest('form')!;
    fireEvent.submit(form);
    await waitFor(() => expect(screen.queryByLabelText('Approval note')).toBeNull());
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ rpcName: 'approve', input: { note: 'ok' } });
  });

  it('runs an Action without input on click', async () => {
    const calls = await renderRun();
    const pauseButton = screen.getByRole('button', { name: 'Pause' });
    expect(pauseButton.getAttribute('aria-expanded')).toBeNull();
    fireEvent.click(pauseButton);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ rpcName: 'pause', input: {} });
  });

  it('asks inline before running a confirm Action, and Not now runs nothing', async () => {
    const calls = await renderRun();
    const confirm = vi.spyOn(window, 'confirm');
    const cancelButton = screen.getByRole('button', { name: 'Cancel case' });
    fireEvent.click(cancelButton);
    expect(cancelButton.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Cancel case: run it now?')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Not now' }));
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(calls).toHaveLength(0);

    fireEvent.click(cancelButton);
    const panel = screen.getByRole('region', { name: 'Cancel case: run it now?' });
    fireEvent.click(panel.querySelector('.sc-action-submit')!);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ rpcName: 'cancel' });
    expect(confirm).not.toHaveBeenCalled();
  });

  it('keeps blocked Actions visible with their reason as text and as a description', async () => {
    await renderRun();
    const reassignButton = screen.getByRole('button', { name: 'Reassign' });
    const reopenButton = screen.getByRole('button', { name: 'Reopen' });
    expect(reassignButton.getAttribute('aria-disabled')).toBe('true');
    expect(reassignButton.title).toBe('Choose Working as case.admin to act.');
    expect(reopenButton.title).toBe('Not offered in the current state');
    const why = document.getElementById(reopenButton.getAttribute('aria-describedby') ?? '');
    expect(why?.textContent).toBe('Reopen: Not offered in the current state');
    expect(screen.getByText('Reassign: Choose Working as case.admin to act.')).toBeTruthy();

    fireEvent.click(reassignButton);
    expect(reassignButton.getAttribute('aria-expanded')).toBeNull();
    expect(document.querySelector('.sc-action-panel')).toBeNull();
  });
});

const allActions = definition([approve, reject, pause, cancel, reassign, reopen]);

/** The Work Queue's host: Working as from useWorkingAs, so the choice is remembered as there. */
function WorkingAsHost() {
  const workingAs = useWorkingAs([allActions]);
  return (
    <WorkingAsChoiceProvider
      value={{ permission: workingAs.permission, options: workingAs.permissionOptions, choose: workingAs.setPermission }}
    >
      <SelectedRunPanel
        definition={allActions}
        flowId="case-1"
        flowType="CaseFlow"
        order="actions-first"
        workQueuePermissions={workingAs.workQueuePermissions}
      />
    </WorkingAsChoiceProvider>
  );
}

async function renderWithWorkingAs() {
  const calls = stubRun();
  render(<WorkingAsHost />);
  await screen.findByRole('button', { name: 'Approve' });
  return calls;
}

describe('SelectedRunPanel Actions that one click can run', () => {
  it('shows a locked Action enabled with its one permission, runs it as that, and remembers it', async () => {
    writeStoredWorkingAs('case.review');
    const calls = await renderWithWorkingAs();
    const reassignButton = screen.getByRole('button', { name: 'Reassign' });
    expect(reassignButton.getAttribute('aria-disabled')).toBeNull();
    expect(reassignButton.dataset.state).toBe('ready');
    expect(document.getElementById(reassignButton.getAttribute('aria-describedby') ?? '')?.textContent)
      .toBe('as case.admin · change');
    expect(screen.queryByText(/Choose Working as/)).toBeNull();

    fireEvent.click(reassignButton);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ rpcName: 'reassign', workQueuePermissions: ['case.admin'] });
    expect(readStoredWorkingAs()).toBe('case.admin');
    expect(screen.getByText('Acting as case.admin')).toBeTruthy();
    expect(screen.queryByText('as case.admin')).toBeNull();
  });

  it('honours a remembered choice: Actions it covers read as ready, with no extra line', async () => {
    writeStoredWorkingAs('case.review');
    await renderWithWorkingAs();
    expect(screen.getByText('Acting as case.review')).toBeTruthy();
    expect(screen.queryByText('as case.review')).toBeNull();
    expect(screen.getByText('as case.admin')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve' }).getAttribute('aria-describedby')).toBeNull();
  });

  it('opens a form Action after setting Working as, and submits it as that permission', async () => {
    const calls = await renderWithWorkingAs();
    expect(readStoredWorkingAs()).toBe('');
    const approveButton = screen.getByRole('button', { name: 'Approve' });
    expect(document.getElementById(approveButton.getAttribute('aria-describedby') ?? '')?.textContent)
      .toBe('as case.review · change');

    fireEvent.click(approveButton);
    const note = await screen.findByLabelText('Approval note');
    expect(document.activeElement).toBe(note);
    expect(readStoredWorkingAs()).toBe('case.review');
    expect(calls).toHaveLength(0);

    fireEvent.change(note, { target: { value: 'ok' } });
    fireEvent.submit(note.closest('form')!);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ rpcName: 'approve', input: { note: 'ok' }, workQueuePermissions: ['case.review'] });
  });

  it('opens the Working as picker from change without running the Action', async () => {
    const calls = await renderWithWorkingAs();
    fireEvent.click(screen.getByRole('button', { name: 'Change Working as for Reassign' }));
    const picker = screen.getByLabelText('Working as') as HTMLSelectElement;
    expect([...picker.options].map((option) => option.value)).toEqual(['', 'case.admin', 'case.review']);
    fireEvent.change(picker, { target: { value: 'case.admin' } });
    expect(readStoredWorkingAs()).toBe('case.admin');
    expect(calls).toHaveLength(0);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Reassign' }).getAttribute('aria-describedby')).toBeNull());
  });

  it('keeps the selector when no host offers Working as', async () => {
    await renderRun();
    expect(screen.getByRole('button', { name: 'Reassign' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByText('as case.admin')).toBeNull();
  });
});

describe('oneClickPermission', () => {
  const locked = actionState(reassign, new Set(['reassign']), [], true);

  it('names the one offered permission that could run a locked Action', () => {
    expect(oneClickPermission(reassign, locked, ['case.admin', 'case.review'])).toBe('case.admin');
  });

  it('keeps the selector when two or more offered permissions could run it, or none', () => {
    expect(oneClickPermission(reassign, locked, ['case.admin', 'case.admin'])).toBe('');
    expect(oneClickPermission(reassign, locked, ['case.review'])).toBe('');
  });

  it('leaves Actions locked for other reasons, and ready ones, alone', () => {
    const notOffered = actionState(reassign, new Set(), [], true);
    const ready = actionState(reassign, new Set(['reassign']), ['case.admin'], true);
    expect(oneClickPermission(reassign, notOffered, ['case.admin'])).toBe('');
    expect(oneClickPermission(reassign, ready, ['case.admin'])).toBe('');
  });
});
