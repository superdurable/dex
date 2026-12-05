// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { DexAPIError, definitionRevisionHeaders, readResponseJSON } from '@/lib/http';
import type { V2CatalogEntry, V2Flow, V2SearchResult } from '@/lib/types';
import { absorb, nothingHeld, readFailureReason, type Liveness } from '../work-queue/liveness';
import { useWebCatalog } from '../catalog/WebCatalogProvider';
import { filterValueType, parseFilterValues, type FilterRow } from './filters';
import { webURL } from '@/lib/basePath';
import { typedValueError } from '../catalog/definitionContract';

const EMPTY_WORK_QUEUE_PERMISSIONS: readonly string[] = [];

function isDefinitionChanged(failedRequest: unknown): boolean {
  return failedRequest instanceof DexAPIError && failedRequest.code === 'FLOW_DEFINITION_CHANGED';
}

export interface FlowSearch {
  flows: V2Flow[];
  loading: boolean;
  searchError: string;
  /** What the reader currently knows, which is not what the last request returned. */
  liveness: Liveness;
  page: number;
  hasNextPage: boolean;
  /** True when the search after a definition refresh found the definition changed again; runSearch retries. */
  isDefinitionChangedAgain: boolean;
  runSearch: () => void;
  goToNextPage: () => void;
  goToPreviousPage: () => void;
}

/**
 * A searched Flow type as the page renders it; the search names this definition revision. While
 * definitionLoadError is set, the search keeps its rows and sends nothing.
 */
export type SearchedContract = Pick<V2CatalogEntry, 'flowType' | 'definitionRevision'> & { definitionLoadError?: string };

export function useFlowSearch(
  /** One search covers all of these. The Flow type of the page alone, unless the reader widened it. */
  searched: readonly SearchedContract[],
  /** The rendered definition that the filters were written against. */
  definition: FlowV2Definition | undefined,
  /** Owned by whatever renders the search controls, so there is one source of scope. */
  filters: readonly FilterRow[],
  workQueuePermissions: readonly string[] = EMPTY_WORK_QUEUE_PERMISSIONS,
): FlowSearch {
  const { definitionUpdateKey, handleDefinitionError, isDefinitionRefreshPending } = useWebCatalog();
  const flowTypesKey = JSON.stringify(searched.map((contract) => contract.flowType));
  // One array per set of Flow types, so callbacks that use it change only when the set does.
  const flowTypes = useMemo(() => JSON.parse(flowTypesKey) as string[], [flowTypesKey]);
  // The revisions of the rendered contracts; Dex Server answers FLOW_DEFINITION_CHANGED when any is out of date.
  const definitionRevision = [...new Set(searched
    .map((contract) => contract.definitionRevision ?? '')
    .filter((revision) => revision !== ''))].join(',');
  const canSearch = flowTypes.length > 0 && definition !== undefined && !isDefinitionRefreshPending
    && searched.every((contract) => !contract.definitionLoadError);
  const hasQuery = flowTypes.length > 0 && definition !== undefined;
  const [held, setHeld] = useState(() => nothingHeld<V2Flow[]>());
  const [loading, setLoading] = useState(false);
  const [nextPageToken, setNextPageToken] = useState('');
  const [pageTokens, setPageTokens] = useState<string[]>(['']);
  const [page, setPage] = useState(0);
  const latestSearchSequenceRef = useRef(0);
  // One automatic recovery per query, so a definition that keeps changing cannot loop refresh and search.
  const hasRecoveredFromConflictRef = useRef(false);
  const [isDefinitionChangedAgain, setIsDefinitionChangedAgain] = useState(false);

  const workQueuePermissionsKey = JSON.stringify(workQueuePermissions);
  const queryRef = useRef({ filters, flowTypesKey, workQueuePermissionsKey });

  const executeSearch = useCallback(async (token = '', nextPage = 0) => {
    // A search now would carry an out-of-date revision; the definitions it waits for start a new one.
    if (!canSearch || !definition) return;
    // Only the newest search may write state, so an older reply never overwrites it.
    const searchSequence = ++latestSearchSequenceRef.current;
    const isNewestSearch = () => searchSequence === latestSearchSequenceRef.current;
    // A typed value its field's type cannot encode is refused, never sent as another value.
    const invalidFilter = filters.flatMap((filter) => (filter.values ? [] : filter.value.split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => typedValueError(part, filterValueType(filter.field, definition)))
      .filter((message) => message !== '')
      .map((message) => `${filter.field}: ${message}`)))[0];
    if (invalidFilter) {
      setHeld((prior) => absorb(prior, { state: 'unreachable', reason: invalidFilter }));
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const response = await fetch(webURL('/api/v2/search'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...definitionRevisionHeaders(definitionRevision),
        },
        body: JSON.stringify({
          flowTypes,
          workQueuePermissions,
          filters: filters.map((filter) => ({
            field: filter.field,
            operator: filter.operator,
            values: filter.values ?? parseFilterValues(filter.value, filterValueType(filter.field, definition)),
          })),
          pageSize: 50,
          nextPageToken: token,
        }),
      });
      const result = await readResponseJSON<V2SearchResult>(response);
      if (!isNewestSearch()) return;
      hasRecoveredFromConflictRef.current = false;
      setHeld((prior) => absorb(prior, { state: 'ok', value: result.flows }));
      setNextPageToken(result.nextPageToken);
      setPage(nextPage);
    } catch (failedSearch) {
      if (!isNewestSearch()) return;
      if (isDefinitionChanged(failedSearch)) {
        setHeld(nothingHeld<V2Flow[]>());
        if (hasRecoveredFromConflictRef.current) {
          setIsDefinitionChangedAgain(true);
          return;
        }
        hasRecoveredFromConflictRef.current = true;
        handleDefinitionError(failedSearch, flowTypes);
        return;
      }
      // Keep the rows that were true a moment ago; absorb marks them stale.
      setHeld((prior) => absorb(prior, {
        state: 'unreachable',
        reason: readFailureReason(failedSearch),
      }));
    } finally {
      if (isNewestSearch()) setLoading(false);
    }
  }, [
    canSearch, definitionRevision, definition, definitionUpdateKey, filters, flowTypesKey, handleDefinitionError,
    workQueuePermissions,
  ]);

  // `filters` only changes when the reader submits, so this cannot fire per keystroke.
  // One search per query and set of definition revisions; a refresh after FLOW_DEFINITION_CHANGED adds one.
  useEffect(() => {
    if (!hasQuery) {
      // No Flow type is left to search, so the earlier rows no longer answer anything.
      latestSearchSequenceRef.current += 1;
      setHeld(nothingHeld<V2Flow[]>());
      setLoading(false);
      return;
    }
    if (!canSearch) return;
    const previous = queryRef.current;
    if (previous.filters !== filters || previous.flowTypesKey !== flowTypesKey
      || previous.workQueuePermissionsKey !== workQueuePermissionsKey) {
      queryRef.current = { filters, flowTypesKey, workQueuePermissionsKey };
      hasRecoveredFromConflictRef.current = false;
    }
    setIsDefinitionChangedAgain(false);
    setPageTokens(['']);
    setPage(0);
    setNextPageToken('');
    void executeSearch();
  }, [canSearch, definitionRevision, definitionUpdateKey, filters, flowTypesKey, hasQuery, workQueuePermissionsKey]);

  const runSearch = useCallback(() => {
    hasRecoveredFromConflictRef.current = false;
    setIsDefinitionChangedAgain(false);
    setPageTokens(['']);
    void executeSearch();
  }, [executeSearch]);

  const goToNextPage = useCallback(() => {
    setPageTokens([...pageTokens, nextPageToken]);
    void executeSearch(nextPageToken, page + 1);
  }, [executeSearch, nextPageToken, page, pageTokens]);

  const goToPreviousPage = useCallback(() => {
    const previous = page - 1;
    const tokens = pageTokens.slice(0, -1);
    setPageTokens(tokens);
    void executeSearch(tokens[previous] ?? '', previous);
  }, [executeSearch, page, pageTokens]);

  return {
    flows: held.value ?? [],
    loading,
    searchError: held.liveness === 'stale' || held.liveness === 'unreachable' ? held.reason ?? '' : '',
    liveness: held.liveness,
    page,
    hasNextPage: nextPageToken !== '',
    isDefinitionChangedAgain,
    runSearch,
    goToNextPage,
    goToPreviousPage,
  };
}
