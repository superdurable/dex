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
import type { FlowDefinitionGraph, FlowV2Action, FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SelectedRunPanel } from './SelectedRunPanel';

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
});

/** The definition Dex Agents publishes for a session Flow. */
function sessionDefinition() {
  // jsdom gives import.meta.url an http scheme, so the path starts at the web directory.
  const path = resolve(process.cwd(), '../agents/conformance/session_graph.json');
  return (JSON.parse(readFileSync(path, 'utf8')) as FlowDefinitionGraph).v2!;
}

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="location">{`${location.pathname}${location.search}`}</output>;
}

async function renderActions(isAgentSession: boolean, definition: FlowV2Definition = sessionDefinition()) {
  const permission = definition.actions[0].requiredPermission;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    flowId: 'session-1', flowType: 'SupportAgent', flowStatus: 'Running', flowStatusCode: 1, isActive: true,
    display: {}, attributeSnapshot: {}, eligibleActions: definition.actions.map((action) => action.rpcName),
  }))));
  render(
    <MemoryRouter initialEntries={['/v1/work-queue/SupportAgent/session-1']}>
      <Routes>
        <Route
          path="*"
          element={(
            <>
              <SelectedRunPanel
                definition={definition}
                flowId="session-1"
                flowType="SupportAgent"
                isAgentSession={isAgentSession}
                order="actions-first"
                workQueuePermissions={[permission]}
              />
              <LocationProbe />
            </>
          )}
        />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Actions' });
}

/** A session Flow whose app also declares its own Action. */
function sessionDefinitionWithAppAction(): FlowV2Definition {
  const definition = sessionDefinition();
  const resolve = definition.actions[0];
  const escalate: FlowV2Action = {
    ...resolve,
    rpcName: 'escalate_to_support',
    label: 'Escalate to support',
    input: { kind: 'none' } as FlowV2Action['input'],
  };
  return { ...definition, actions: [...definition.actions, escalate] };
}

describe('SelectedRunPanel for an agent session', () => {
  it('leaves every Session tab Action to the Conversation tab and links to it', async () => {
    await renderActions(true);
    for (const label of ['Resolve interrupt', 'Answer question', 'Steer user message', 'Cancel turn', 'Set approval mode']) {
      expect(screen.queryByRole('button', { name: label })).toBeNull();
    }
    expect(screen.getByText(/Answer, approve, steer or stop this agent in the Conversation tab\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('link', { name: 'Open Conversation' }));
    expect(screen.getByLabelText('location').textContent).toBe('/v1/flows/session-1?view=session');
  });

  it('keeps an Action the app declares on its session Flow, without the Conversation line', async () => {
    await renderActions(true, sessionDefinitionWithAppAction());
    expect(await screen.findByRole('button', { name: 'Escalate to support' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resolve interrupt' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Open Conversation' })).toBeNull();
  });

  it('shows every declared Action and field for another Flow', async () => {
    await renderActions(false);
    expect(screen.getByRole('button', { name: 'Set approval mode' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open Conversation' })).toBeNull();
    // Fields show once their Action's form is open.
    fireEvent.click(screen.getByRole('button', { name: 'Resolve interrupt' }));
    expect(screen.getByText('Don\'t ask again: tool or exact_argument')).toBeTruthy();
  });
});
