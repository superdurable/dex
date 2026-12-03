// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { FlowDefinitionGraph } from '@superdurable/flow-definition-renderer';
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

/** The definition Dex Agents publishes for a session Flow. */
function sessionDefinition() {
  // jsdom gives import.meta.url an http scheme, so the path starts at the web directory.
  const path = resolve(process.cwd(), '../agents/conformance/session_graph.json');
  return (JSON.parse(readFileSync(path, 'utf8')) as FlowDefinitionGraph).v2!;
}

async function renderActions(isAgentSession: boolean) {
  const definition = sessionDefinition();
  const permission = definition.actions[0].requiredPermission;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    flowId: 'session-1', flowType: 'SupportAgent', flowStatus: 'Running', flowStatusCode: 1, isActive: true,
    display: {}, attributeSnapshot: {}, eligibleActions: definition.actions.map((action) => action.rpcName),
  }))));
  render(
    <SelectedRunPanel
      definition={definition}
      flowId="session-1"
      flowType="SupportAgent"
      isAgentSession={isAgentSession}
      order="actions-first"
      workQueuePermissions={[permission]}
    />,
  );
  // Fields show once their Action's form is open.
  fireEvent.click(await screen.findByRole('button', { name: 'Resolve interrupt' }));
}

describe('SelectedRunPanel for an agent session', () => {
  it('leaves set_approval_policy and remember_rule_kind to the Session tab', async () => {
    await renderActions(true);
    expect(screen.queryByRole('button', { name: 'Set approval mode' })).toBeNull();
    expect(screen.queryByText('Don\'t ask again: tool or exact_argument')).toBeNull();
    expect(screen.getByText('Message the model sees after a rejection')).toBeTruthy();
  });

  it('shows every declared Action and field for another Flow', async () => {
    await renderActions(false);
    expect(screen.getByRole('button', { name: 'Set approval mode' })).toBeTruthy();
    expect(screen.getByText('Don\'t ask again: tool or exact_argument')).toBeTruthy();
  });
});
