// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { supportsRunHistoryForks } from '@/lib/serverInfo';
import type { V2CatalogEntry } from '@/lib/types';
import type { AgentSessionSchema } from '../../agents/sessionSchema';
import { SessionView } from '../../agents/SessionView';
import { useOptionalWebCatalog, type RenderedV2CatalogEntry } from '../../catalog/WebCatalogProvider';
import { ChevronDown, UserRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { sessionRunPath } from '../../routes';
import { SelectedRunPanel } from '../../workspace/SelectedRunPanel';
import type { useWorkingAs } from '../../workspace/useWorkingAs';
import '../../workspace/css/workspace.css';
import '../../workspace/css/experimental.css';

/** The run page's one Working as choice, shared by Agent session and Actions. */
export type RunWorkingAs = ReturnType<typeof useWorkingAs>;

/** A Dex Agents session read as one conversation, with its controls. */
export function AgentSessionTab({
  entry,
  flowId,
  reloadKey,
  schema,
  workingAs,
}: {
  entry: V2CatalogEntry;
  flowId: string;
  reloadKey: number | bigint;
  schema: AgentSessionSchema;
  workingAs: RunWorkingAs;
}) {
  const navigate = useNavigate();
  const webCatalog = useOptionalWebCatalog();
  // A session fork is a Clone Fork, which older servers lack.
  const canForkSession = supportsRunHistoryForks(webCatalog?.serverProtocolVersion ?? 0);
  return (
    <section className="v2-shell sv run-experimental xp" aria-label="Agent session">
      <header className="xp-head">
        <h3>Agent session</h3>
      </header>
      <SessionView
        key={flowId}
        flowId={flowId}
        flowType={entry.flowType}
        reloadKey={reloadKey}
        schema={schema}
        workQueuePermissions={workingAs.workQueuePermissions}
        onChooseWorkingAs={workingAs.setPermission}
        workingAsOptions={workingAs.permissionOptions}
        workingAsPermission={workingAs.permission}
        onSessionForked={canForkSession ? (sessionId) => navigate(sessionRunPath(sessionId)) : undefined}
      />
    </section>
  );
}

/** The run's Display fields, their edits, and the Actions it offers now. */
export function RunActionsTab({
  entry,
  flowId,
  flowStatusCode,
  reloadKey,
  workingAs,
}: {
  entry: RenderedV2CatalogEntry;
  flowId: string;
  flowStatusCode?: number;
  reloadKey: number | bigint;
  workingAs: RunWorkingAs;
}) {
  const hasActions = entry.definition.actions.length > 0;
  return (
    <section className="v2-shell sv run-experimental xp" aria-label="Actions">
      <header className="xp-head">
        <h3>{hasActions ? 'Actions and details' : 'Details'}</h3>
        <WorkingAsBar entry={entry} workingAs={workingAs} />
      </header>
      <SelectedRunPanel
        entry={entry}
        flowId={flowId}
        flowStatusCode={flowStatusCode}
        isAgentSession={entry.agentSession !== undefined}
        order="actions-first"
        reloadKey={reloadKey}
        showHeading={false}
        workQueuePermissions={workingAs.workQueuePermissions}
        workingAs={{
          permission: workingAs.permission,
          options: workingAs.permissionOptions,
          choose: workingAs.setPermission,
        }}
      />
    </section>
  );
}

/** Working as, as a compact pill beside the tab's heading. */
function WorkingAsBar({ entry, workingAs }: { entry: V2CatalogEntry; workingAs: RunWorkingAs }) {
  if (workingAs.permissionOptions.length === 0) return null;
  return (
    <label className="xp-working-as" title={entry.flowType}>
      <UserRound aria-hidden="true" size={14} strokeWidth={2} />
      <span>Working as</span>
      <select
        aria-label="Working as"
        value={workingAs.permission}
        onChange={(event) => workingAs.setPermission(event.target.value)}
      >
        <option value="">Anyone</option>
        {workingAs.permissionOptions.map((permission) => (
          <option key={permission} value={permission}>{permission}</option>
        ))}
      </select>
      <ChevronDown aria-hidden="true" size={13} strokeWidth={2} />
    </label>
  );
}
