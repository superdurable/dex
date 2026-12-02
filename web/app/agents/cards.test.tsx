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
import { ApprovalCard } from './ApprovalCard';
import { SESSION_COPY } from './copy';
import type { ToolCallView } from './sessionModel';
import type { AgentInterruptRecord } from './sessionSchema';
import { ToolCallCard, toolArgumentSummary, toolCallDetail } from './ToolCallCard';
import { WorkingAsChoiceProvider } from './WorkingAsChoice';

afterEach(cleanup);

const interrupt: AgentInterruptRecord = {
  interruptId: 'c1', kind: 'tool_approval', toolCallId: 'c1', toolName: 'create_refund', arguments: '{}',
  createdAt: null, deadline: null, question: null, choices: [], allowsFreeText: true,
};

const call = (overrides: Partial<ToolCallView>): ToolCallView => ({
  toolCallId: 'c1', toolName: 'create_refund', turnId: 'turn-1', argumentsText: '{"amount":24000}',
  effect: 'non_idempotent_write', requiresApproval: true, state: 'done', source: 'live', ...overrides,
});

describe('ApprovalCard', () => {
  it('offers Work as where only Working as blocks it on the Conversation tab, and plain words elsewhere', () => {
    const choose = vi.fn();
    const blockedReason = SESSION_COPY.chooseWorkingAs('approvals.operate');
    const { unmount } = render(
      <WorkingAsChoiceProvider value={{ permission: '', options: ['approvals.operate'], choose }}>
        <ApprovalCard blockedReason={blockedReason} interrupt={interrupt} onResolve={vi.fn()} onSettled={vi.fn()} />
      </WorkingAsChoiceProvider>,
    );
    expect(screen.queryByText(blockedReason)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: SESSION_COPY.workAs('approvals.operate') }));
    expect(choose).toHaveBeenCalledWith('approvals.operate');
    unmount();
    render(<ApprovalCard blockedReason={blockedReason} interrupt={interrupt} onResolve={vi.fn()} onSettled={vi.fn()} />);
    expect(screen.getByText(blockedReason)).toBeTruthy();
  });

  it('approves and reloads', async () => {
    const onResolve = vi.fn(async () => ({ kind: 'done' as const }));
    const onSettled = vi.fn();
    render(<ApprovalCard blockedReason={null} interrupt={interrupt} onResolve={onResolve} onSettled={onSettled} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith('done'));
    expect(onResolve).toHaveBeenCalledWith(true, '');
  });

  it('rejects with a reason for the model', async () => {
    const onResolve = vi.fn(async () => ({ kind: 'done' as const }));
    render(<ApprovalCard blockedReason={null} interrupt={interrupt} onResolve={onResolve} onSettled={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByLabelText('Tell the agent why (optional)'), { target: { value: 'Too large' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() => expect(onResolve).toHaveBeenCalledWith(false, 'Too large'));
  });

  it('says already handled when someone else acted, and reloads', async () => {
    const onSettled = vi.fn();
    render(<ApprovalCard
      blockedReason={null}
      interrupt={interrupt}
      onResolve={async () => ({ kind: 'already_handled' })}
      onSettled={onSettled}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('status')).textContent).toMatch(/Already handled/);
    expect(onSettled).toHaveBeenCalledWith('already_handled');
  });

  it('keeps the call answerable when the session stayed busy', async () => {
    const onSettled = vi.fn();
    render(<ApprovalCard
      blockedReason={null}
      interrupt={interrupt}
      onResolve={async () => ({ kind: 'failed', message: SESSION_COPY.busy })}
      onSettled={onSettled}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('status')).textContent).toBe('The session is busy. Try again.');
    expect(onSettled).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('disables both decisions with the reason', () => {
    render(<ApprovalCard blockedReason="The session is closed." interrupt={interrupt} onResolve={vi.fn()} onSettled={vi.fn()} />);
    expect((screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Reject' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('The session is closed.')).toBeTruthy();
  });

  it('shows the deadline', () => {
    const now = Date.parse('2026-11-07T22:00:00Z');
    render(<ApprovalCard
      blockedReason={null}
      interrupt={{ ...interrupt, deadline: '2026-11-07T22:42:00Z' }}
      now={now}
      onResolve={vi.fn()}
      onSettled={vi.fn()}
    />);
    expect(screen.getByText(/Rejected automatically at .* \(in 42m 0s\)\./)).toBeTruthy();
  });
});

describe('ToolCallCard', () => {
  it('names the tool, effect class, and state', () => {
    render(<ToolCallCard call={call({ state: 'awaiting_approval' })} />);
    expect(screen.getByRole('article', { name: 'create_refund waiting for approval' })).toBeTruthy();
    expect(screen.getByText('non-idempotent write')).toBeTruthy();
  });

  it('offers to tell the agent about an unknown outcome', () => {
    const onTellAgent = vi.fn();
    render(<ToolCallCard call={call({ state: 'outcome_unknown' })} onTellAgent={onTellAgent} />);
    expect(screen.getByText(/It may have run/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Tell the agent' }));
    expect(onTellAgent).toHaveBeenCalled();
  });

  it('reads a call from message text as one quiet row with a one-line summary', () => {
    render(<ToolCallCard call={call({
      toolCallId: 'toolu_01abc', toolName: 'Read', state: 'returned', effect: null, source: 'messages',
      argumentsText: '{"file_path":"/tmp/work/team-3/slug.py"}', output: 'def slugify(text): ...',
    })} />);
    const card = screen.getByTestId('tool-call-toolu_01abc');
    const row = card.querySelector('summary') as HTMLElement;
    expect(row.textContent).toContain('Read');
    expect(row.textContent).toContain('…/team-3/slug.py');
    expect(row.textContent).not.toContain('toolu_01abc');
    expect(row.textContent).not.toContain('returned');
    expect((card.querySelector('details') as HTMLDetailsElement).open).toBe(false);
    expect(card.textContent).not.toContain('From message text only.');
    expect(card.textContent).not.toContain('effect not kept');
  });

  it('opens a call that waits for approval, with its controls in view', () => {
    render(
      <ToolCallCard call={call({ state: 'awaiting_approval' })}>
        <button type="button">Approve</button>
      </ToolCallCard>,
    );
    const card = screen.getByTestId('tool-call-c1');
    expect(card.dataset.tone).toBe('attention');
    expect((card.querySelector('details') as HTMLDetailsElement).open).toBe(true);
    expect(card.querySelector('summary')?.textContent).toContain('waiting for approval');
    expect(card.querySelector('details')?.contains(screen.getByRole('button', { name: 'Approve' }))).toBe(false);
  });
});

describe('toolArgumentSummary', () => {
  it('picks the telling argument, or lists the scalar ones', () => {
    expect(toolArgumentSummary('{"command":"pytest -q","timeout":30}')).toBe('pytest -q');
    expect(toolArgumentSummary('{"pattern":"*.py","path":"/a/b/c/d"}')).toBe('*.py');
    expect(toolArgumentSummary('{"amount":24000,"currency":"EUR"}')).toBe('amount: 24000, currency: EUR');
    expect(toolArgumentSummary('not json')).toBe('not json');
    expect(toolArgumentSummary('')).toBe('');
  });
});

describe('toolCallDetail', () => {
  const now = Date.parse('2026-11-07T22:10:00Z');
  it('reads queued, running, and skipped differently', () => {
    expect(toolCallDetail(call({ state: 'queued', stepType: 'CallTool', pendingReason: 'worker', since: '2026-11-07T22:00:00Z', attempt: 1 }), now))
      .toBe('Approved. Waiting for a Worker for 10m 0s. It has not run.');
    expect(toolCallDetail(call({ state: 'running', attempt: 2, maxAttempts: 3, requiresApproval: false }), now))
      .toBe('A Worker is running it. Attempt 2 of 3.');
    expect(toolCallDetail(call({ state: 'skipped', requiresApproval: false }), now)).toBe('It did not run.');
    expect(toolCallDetail(call({ state: 'skipped', skippedAfterWrite: true, requiresApproval: false }), now))
      .toBe('It did not run, because an earlier write of this turn did not succeed.');
    expect(toolCallDetail(call({ state: 'write_queued', requiresApproval: false }), now))
      .toBe('It runs after the earlier writes of this turn succeed.');
    expect(toolCallDetail(call({ state: 'rejected', rejectionMessage: 'no' }), now)).toBe('Rejected. The agent was told: “no”');
  });

  it('names the person who approved or rejected, as they declared it', () => {
    expect(toolCallDetail(call({ state: 'done', resolverName: 'Alice' }), now)).toBe('Approved by Alice.');
    expect(toolCallDetail(call({ state: 'rejected', rejectionMessage: 'no', resolverName: 'Bob' }), now))
      .toBe('Rejected by Bob. The agent was told: “no”');
    expect(toolCallDetail(call({ state: 'rejected', resolverName: 'Bob' }), now)).toBe('Rejected by Bob. It did not run.');
    expect(toolCallDetail(call({ state: 'failed', resolverName: 'Alice' }), now)).toBe('Approved by Alice.');
    expect(toolCallDetail(call({ state: 'outcome_unknown', resolverName: 'Alice' }), now))
      .toBe(`Approved by Alice. ${SESSION_COPY.outcomeUnknownDetail}`);
  });

  it('names who answered an ask_user question', () => {
    const askUser = { toolName: 'ask_user', requiresApproval: false, state: 'done' as const };
    expect(toolCallDetail(call({ ...askUser, resolverName: 'Bob' }), now)).toBe('Answered by Bob.');
    expect(toolCallDetail(call(askUser), now)).toBe('');
  });
});
