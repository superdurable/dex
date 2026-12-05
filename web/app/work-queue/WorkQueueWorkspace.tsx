// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowUpRight, MousePointerClick, Plus, SearchX, X } from 'lucide-react';
import { SplitHandle, useCollapsibleColumn } from '../workspace/SplitHandle';
import { AGENT_INBOX_VIEW, RUN_VIEW_PARAM, runPath, workQueuePath } from '../routes';
import '../workspace/css/workspace.css';
import '../workspace/css/experimental.css';
import './workQueue.css';
import { RUN_COPY } from '../workspace/runCopy';
import { useFlowTypesDefinitions, useFlowTypeV2Contracts, useLastSettledV2Contracts } from '../catalog/WebCatalogProvider';
import { drawableDefinitions } from '../catalog/flowTypeDefinitionCache';
import {
  DefinitionLoadError,
  definitionLoadErrorText,
  FlowTypeDefinitionFailures,
} from '../catalog/FlowTypeDefinitionFailures';
import { StartFlowDialog } from '../start/StartFlowDialog';
import { WorkingAsChoiceProvider } from '../agents/WorkingAsChoice';
import { RunList } from '../workspace/RunList';
import { RunSearch } from '../workspace/RunSearch';
import {
  EMPTY_RUN_QUERY,
  emptyRunsText,
  flowStatusQueryValue,
  searchedFlowTypes,
  stepTypeOptions,
} from '../workspace/runQuery';
import type { FilterRow } from '../workspace/filters';
import type { V2CatalogEntry } from '@/lib/types';
import { SelectedRunPanel } from '../workspace/SelectedRunPanel';
import { useFlowSearch } from '../workspace/useFlowSearch';
import { useRunQuery } from '../workspace/useRunQuery';
import { useStrandedRuns } from '../workspace/useStrandedRuns';
import { useWorkingAs } from '../workspace/useWorkingAs';
import { AgentInboxWorkspace } from './AgentInboxWorkspace';
import { inboxSessionSchemas } from './agentInbox';
import { WORK_QUEUE_COPY } from './copy';
import { openFlowStatusLabel } from './liveness';
import { WorkingAsControl, WorkQueueModeSwitch } from './WorkQueueControls';

/** Its own key and a wider default than Connectors' list, because the filter chips need the room. */
const WORK_QUEUE_LIST_WIDTH_KEY = 'dex-web.work-queue-list-w';
const WORK_QUEUE_LIST_WIDTH_DEFAULT = 380;

/**
 * What has arrived for the reader. No canvas: clearing work does not need the shape of the
 * process, and "See the process" opens the same run in Run mode.
 *
 * Shares its list and its case panel with Run, so the two cannot drift apart. What differs is
 * deliberate: the scope control, and evidence before the decision.
 */
export function WorkQueueWorkspace() {
  const [searchParams] = useSearchParams();
  return searchParams.get(RUN_VIEW_PARAM) === AGENT_INBOX_VIEW ? <AgentInboxWorkspace /> : <RunQueueWorkspace />;
}

function RunQueueWorkspace() {
  const { flowType = '', flowId = '' } = useParams();
  const navigate = useNavigate();
  const {
    ready, canUseV2, contracts, error: listError, handleDefinitionError,
    refreshFlowTypes,
  } = useFlowTypeV2Contracts();
  // A Flow type that reloads keeps the page mounted with the last settled contracts.
  const catalog = useLastSettledV2Contracts(contracts);
  // Without any v2 contract to show, a failed Flow type or source fails the page as the whole catalog used to.
  const error = listError || (catalog && catalog.flows.length === 0
    ? definitionLoadErrorText(catalog.failures, catalog.sourceErrors)
    : '');
  const [startOpen, setStartOpen] = useState(false);
  const [startNotice, setStartNotice] = useState('');
  const entry = catalog?.flows.find((candidate) => candidate.flowType === flowType);
  // A work queue opens on active work; the control widens it.
  // A chosen Flow type whose definitions failed would fail the whole search, so the form and search leave it out.
  const availableFlowTypes = useMemo(
    // The page's own Flow type stays while its read failed, so its rows and selected run stay on screen.
    () => (catalog === null ? null : new Set(catalog.flows
      .filter((candidate) => !candidate.definitionLoadError || candidate.flowType === flowType)
      .map((candidate) => candidate.flowType))),
    [catalog, flowType],
  );
  const runQuery = useRunQuery(
    entry?.definition,
    flowType,
    { ...EMPTY_RUN_QUERY, status: flowStatusQueryValue(openFlowStatusLabel()) },
    availableFlowTypes,
  );
  const isAvailable = (candidate: string) => availableFlowTypes === null || availableFlowTypes.has(candidate);
  const chosenFlowTypes = searchedFlowTypes(runQuery.appliedFlowTypes, flowType);
  const searchFlowTypes = chosenFlowTypes.filter(isAvailable);
  const leftOutFlowTypes = chosenFlowTypes.filter((candidate) => !isAvailable(candidate));
  const draftFlowTypes = searchedFlowTypes(runQuery.query.flowTypes, flowType).filter(isAvailable);
  const searchedContracts = searchFlowTypes
    .map((candidate) => catalog?.flows.find((contract) => contract.flowType === candidate))
    .filter((contract): contract is V2CatalogEntry => contract !== undefined);
  const searchedDefinitions = (catalog?.flows ?? [])
    .filter((candidate) => searchFlowTypes.includes(candidate.flowType))
    .map((candidate) => candidate.definition);
  const workingAs = useWorkingAs(searchedDefinitions);
  const { workQueuePermissions } = workingAs;
  const search = useFlowSearch(
    searchedContracts,
    entry?.definition,
    runQuery.appliedFilters,
    workQueuePermissions,
  );
  // Only the Step type filter reads graphs, and only those of the Flow types being searched.
  const stepTypeDefinitions = useFlowTypesDefinitions(draftFlowTypes)
    .flatMap((definitions) => drawableDefinitions(definitions));
  const { strandedFlowIDs, rememberStranded } = useStrandedRuns();
  const shellRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const listPane = useCollapsibleColumn(WORK_QUEUE_LIST_WIDTH_KEY, WORK_QUEUE_LIST_WIDTH_DEFAULT);

  // A new definition revision keeps an open Start dialog and its input; the dialog checks them against it.
  useEffect(() => { setStartOpen(false); setStartNotice(''); }, [flowType]);

  if (!ready) return <div className="page-loading">Loading Dex Web…</div>;
  // A failed list says nothing about v2, so the page keeps its path and offers a retry instead of leaving.
  if (error) return <DefinitionLoadError message={error} onRetry={() => void refreshFlowTypes(true)} />;
  if (!canUseV2) return <Navigate to="/v1/flows" replace />;
  if (!catalog) return <div className="page-loading">Loading Dex Web…</div>;
  if (catalog.flows.length === 0) {
    return (
      <div className="v2-shell v2-run">
        <div className="v2-empty">Load a valid Flow Definition Graph 2.0 file to use Work Queue.</div>
      </div>
    );
  }
  if (!flowType) return <Navigate to={workQueuePath(catalog.flows[0].flowType)} replace />;
  if (!entry) return <Navigate to={workQueuePath()} replace />;

  const selectedFlow = search.flows.find((flow) => flow.flowId === flowId);
  const paneStyle = { '--v2-list-w': `${listPane.width}px` } as CSSProperties;
  return (
    <div className="v2-shell v2-run wq" ref={shellRef} style={paneStyle}>
      <FlowTypeDefinitionFailures
        failures={catalog.failures}
        leftOutFlowTypes={leftOutFlowTypes}
        sourceErrors={catalog.sourceErrors}
      />
      {runQuery.droppedFilters.length > 0 && (
        <div className="error-banner" role="status">{WORK_QUEUE_COPY.droppedFilters(runQuery.droppedFilters)}</div>
      )}
      <div className="v2-run-body wq-body" data-selected={flowId !== '' ? 'true' : undefined} ref={bodyRef}>
        <RunList
          collapsed={listPane.isCollapsed}
          emptyText={emptyRunsText(
            runQuery.appliedFilters,
            searchFlowTypes,
            isOpenWorkSearch(runQuery.appliedFilters) ? WORK_QUEUE_COPY.clear : WORK_QUEUE_COPY.noMatch,
          )}
          entry={entry}
          flowTypes={catalog.flows}
          heading={WORK_QUEUE_COPY.appName}
          headerNote={WORK_QUEUE_COPY.liveNote}
          onExpand={listPane.expand}
          headerAction={(
            <>
              {entry.definition.start && (
                <button className="wq-start" onClick={() => setStartOpen(true)} type="button">
                  <Plus aria-hidden="true" size={15} strokeWidth={2.4} />
                  Start Flow
                </button>
              )}
            </>
          )}
          modeSwitch={(
            <WorkQueueModeSwitch
              hasAgents={inboxSessionSchemas(catalog.flows).size > 0}
              mode="runs"
            />
          )}
          scope={(
            <RunSearch
              busy={search.loading}
              permissionControl={workingAs.permissionOptions.length > 0 ? (
                <WorkingAsControl definitions={searchedDefinitions} workingAs={workingAs} />
              ) : undefined}
              definition={entry.definition}
              flowType={entry.flowType}
              flowTypes={catalog.flows.map((candidate) => candidate.flowType).filter(isAvailable)}
              stepTypes={stepTypeOptions(
                stepTypeDefinitions,
                draftFlowTypes,
                runQuery.query.activeStepTypes,
              )}
              query={runQuery.query}
              onApplyChip={runQuery.applyChip}
              onChange={runQuery.setQuery}
              onClear={runQuery.clear}
              onSubmit={runQuery.submit}
            />
          )}
          search={search}
          selectedFlowID={flowId}
          showFlowType={searchFlowTypes.length > 1}
          strandedFlowIDs={strandedFlowIDs}
          onSelectFlowType={(next) => {
            runQuery.narrowToPageFlowType();
            navigate(workQueuePath(next));
          }}
          onSelectRun={(flow) => navigate(workQueuePath(flow.flowType, flow.flowId))}
        />
        <SplitHandle
          axis="column"
          cssVariable="--v2-list-w"
          edge="end"
          pane="list"
          targetRef={shellRef}
          measureRef={bodyRef}
          value={listPane.width}
          ariaLabel={RUN_COPY.resizeList}
          onCommit={listPane.commit}
          onToggle={listPane.isCollapsed ? listPane.expand : listPane.collapse}
        />
        <section className="v2-work-queue-case" aria-label={flowId || WORK_QUEUE_COPY.appName}>
          {flowId ? (
            <div className="wq-case-enter" key={flowId}>
              <WorkingAsChoiceProvider
                value={{
                  permission: workingAs.permission,
                  options: workingAs.permissionOptions,
                  choose: workingAs.setPermission,
                }}
              >
                <SelectedRunPanel
                  entry={entry}
                  flowId={flowId}
                  flowStatusCode={selectedFlow?.flowStatusCode}
                  isAgentSession={entry.agentSession !== undefined}
                  order="evidence-first"
                  onStranded={rememberStranded}
                  workQueuePermissions={workQueuePermissions}
                  footer={(
                    <>
                      <Link className="wq-seemore" to={runPath(flowId)}>
                        {WORK_QUEUE_COPY.seeProcess}
                        <ArrowUpRight aria-hidden="true" size={14} />
                      </Link>
                      <button
                        aria-label={WORK_QUEUE_COPY.close}
                        className="wq-close"
                        onClick={() => navigate(workQueuePath(entry.flowType))}
                        type="button"
                      >
                        <X aria-hidden="true" size={16} />
                      </button>
                    </>
                  )}
                />
              </WorkingAsChoiceProvider>
            </div>
          ) : (
            <WorkQueueEmptyState
              hasRuns={search.flows.length > 0}
              hasMore={search.hasNextPage}
              runCount={search.flows.length}
              settled={search.liveness === 'ok'}
            />
          )}
        </section>
      </div>
      {startNotice && <div className="sfd-notice" role="status">{startNotice}</div>}
      {startOpen && entry.definition.start && (
        <StartFlowDialog
          definition={entry.definition.start}
          definitionLoadError={entry.definitionLoadError}
          definitionRevision={entry.definitionRevision ?? ''}
          flowType={entry.flowType}
          onClose={() => setStartOpen(false)}
          onDefinitionChanged={(startError) => handleDefinitionError(startError, [entry.flowType])}
          onStarted={(startedFlowID) => {
            setStartOpen(false);
            setStartNotice(`Started Flow ${startedFlowID}.`);
            void search.runSearch();
            navigate(workQueuePath(entry.flowType, startedFlowID));
          }}
        />
      )}
    </div>
  );
}

/** "Nothing open" is true only of a search for open runs. */
function isOpenWorkSearch(filters: readonly FilterRow[]): boolean {
  return filters.some((filter) => filter.field === 'executionStatus'
    && filter.value === flowStatusQueryValue(openFlowStatusLabel()));
}

/** The case panel before a run is chosen: what to do next, and how many runs are listed. */
function WorkQueueEmptyState({ hasRuns, hasMore, runCount, settled }: {
  hasRuns: boolean;
  hasMore: boolean;
  runCount: number;
  settled: boolean;
}) {
  const isClear = settled && !hasRuns;
  const Icon = isClear ? SearchX : MousePointerClick;
  return (
    <div className="wq-empty" data-kind={isClear ? 'no-runs' : 'select'}>
      <span className="wq-empty-icon"><Icon aria-hidden="true" size={22} strokeWidth={1.9} /></span>
      <h2>{isClear ? WORK_QUEUE_COPY.noRunsHeading : WORK_QUEUE_COPY.selectHeading}</h2>
      <p>{isClear ? WORK_QUEUE_COPY.noRunsPrompt : WORK_QUEUE_COPY.selectPrompt}</p>
      {hasRuns && <p className="wq-empty-count">{WORK_QUEUE_COPY.listedRuns(runCount, hasMore)}</p>}
    </div>
  );
}
