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
import { SelectedRunPanel } from './SelectedRunPanel';

vi.mock('../catalog/WebCatalogProvider', () => ({
  useWebCatalog: () => ({ revisionFor: () => '', definitionUpdateKey: 0, handleDefinitionError: () => false }),
}));
vi.mock('../payloadCodecContext', () => ({ usePayloadCodec: () => ({ codec: null }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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

/** Renders a run whose eligible Actions are all but Reopen, and records each Action call. */
async function renderRun() {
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
