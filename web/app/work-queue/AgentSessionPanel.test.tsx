// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionView } from '../agents/sessionModel';
import type { AgentSessionSchema } from '../agents/sessionSchema';
import type { LoadedAgentSession } from '../agents/useAgentSession';
import { AGENT_INBOX_COPY } from './agentCopy';
import { AgentSessionPanel } from './AgentSessionPanel';

let loaded: LoadedAgentSession;
vi.mock('../agents/useAgentSession', () => ({
  useAgentSession: () => ({ held: { value: loaded, liveness: 'ok', reason: null } }),
}));

function sessionOf(view: Partial<SessionView>): LoadedAgentSession {
  return {
    summary: {
      flowId: 'session-1', runId: 'run-1', firstRunId: 'run-1', requestId: 'request-1', flowType: 'DemoAgent',
      flowStatus: 'Running', flowStatusCode: 1, startTime: null, closeTime: null,
    },
    view: {
      state: null, usage: null, sessionSettings: null, sessionSettingsAccess: 'absent', messageIndex: null,
      pendingInterrupts: [], items: [], waitingCalls: [], missing: [], encrypted: [], hasCallsFromMessagesOnly: false,
      chunkKeys: [], latestTurnEndEventId: null, ...view,
    },
    activeSteps: [], hasHistory: true, unreadableChunks: 0, readAt: 0, readSequence: 0, taskQueue: '',
  };
}

const renderPanel = () => render(
  <AgentSessionPanel
    flowId="session-1"
    flowType="DemoAgent"
    footer={null}
    schema={{ language: 'go', hasQuestions: false, rpcNames: [] } as unknown as AgentSessionSchema}
    workQueuePermissions={[]}
    onSettled={vi.fn()}
  />,
);

afterEach(() => cleanup());

describe('AgentSessionPanel with mixed encryption keys', () => {
  it('lists a readable pending interrupt whose tool call record is locked, with the locked reason', () => {
    loaded = sessionOf({
      pendingInterrupts: [{
        interruptId: 'c1', kind: 'tool_approval', toolCallId: 'c1', toolName: 'issue_refund',
        arguments: '{"order_id": "42"}', createdAt: null, deadline: null, question: null, choices: [], allowsFreeText: true,
      }],
      encrypted: [{ name: 'AgentToolCalls/c1', keyId: 'k2', problem: 'unknown_key' }],
    });
    renderPanel();
    expect(screen.queryByText(AGENT_INBOX_COPY.nothingPending)).toBeNull();
    expect(screen.getByTestId('unplaced-interrupt').textContent).toContain('issue_refund · order_id: 42');
    expect(screen.getByText(AGENT_INBOX_COPY.recordUnreadable, { exact: false })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain('Encrypted (key id: k2)');
  });

  it('says nothing waits only when PendingInterrupts is readable and empty', () => {
    loaded = sessionOf({ pendingInterrupts: [] });
    renderPanel();
    expect(screen.getByText(AGENT_INBOX_COPY.nothingPending)).toBeTruthy();
    cleanup();
    loaded = sessionOf({ pendingInterrupts: null });
    renderPanel();
    expect(screen.getByText(AGENT_INBOX_COPY.pendingUnknown)).toBeTruthy();
  });
});
