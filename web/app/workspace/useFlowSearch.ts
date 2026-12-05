// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { definitionRevisionHeaders, readResponseJSON } from '@/lib/http';
import type { V2Flow, V2SearchResult } from '@/lib/types';
import { absorb, nothingHeld, readFailureReason, type Liveness } from '../work-queue/liveness';
import { useWebCatalog } from '../catalog/WebCatalogProvider';
import { filterValueType, parseFilterValues, type FilterRow } from './filters';
import { webURL } from '@/lib/basePath';

const EMPTY_WORK_QUEUE_PERMISSIONS: readonly string[] = [];

export interface FlowSearch {
  flows: V2Flow[];
  loading: boolean;
  searchError: string;
  /** What the reader currently knows, which is not what the last request returned. */
  liveness: Liveness;
  page: number;
  hasNextPage: boolean;
  runSearch: () => void;
  goToNextPage: () => void;
  goToPreviousPage: () => void;
}

export function useFlowSearch(
  /** One search covers all of these. The Flow type of the page alone, unless the reader widened it. */
  flowTypes: readonly string[],
  definition: FlowV2Definition | undefined,
  /** Owned by whatever renders the search controls, so there is one source of scope. */
  filters: readonly FilterRow[],
  workQueuePermissions: readonly string[] = EMPTY_WORK_QUEUE_PERMISSIONS,
): FlowSearch {
  const { revisionFor, definitionUpdateKey, handleDefinitionError, isDefinitionRefreshPending } = useWebCatalog();
  const definitionRevision = revisionFor(flowTypes);
  const [held, setHeld] = useState(() => nothingHeld<V2Flow[]>());
  const [loading, setLoading] = useState(false);
  const [nextPageToken, setNextPageToken] = useState('');
  const [pageTokens, setPageTokens] = useState<string[]>(['']);
  const [page, setPage] = useState(0);
  const latestSearchSequenceRef = useRef(0);

  const flowTypesKey = JSON.stringify(flowTypes);
  const workQueuePermissionsKey = workQueuePermissions.join('\n');

  const executeSearch = useCallback(async (token = '', nextPage = 0) => {
    if (flowTypes.length === 0 || !definition) return;
    // A search now would carry the revision that just failed; the refreshed definitions start a new one.
    if (isDefinitionRefreshPending) return;
    // Only the newest search may write state, so an older reply never overwrites it.
    const searchSequence = ++latestSearchSequenceRef.current;
    const isNewestSearch = () => searchSequence === latestSearchSequenceRef.current;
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
      setHeld((prior) => absorb(prior, { state: 'ok', value: result.flows }));
      setNextPageToken(result.nextPageToken);
      setPage(nextPage);
    } catch (failedSearch) {
      if (!isNewestSearch()) return;
      if (handleDefinitionError(failedSearch)) {
        setHeld(nothingHeld<V2Flow[]>());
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
    definitionRevision, definition, definitionUpdateKey, filters, flowTypesKey, handleDefinitionError,
    isDefinitionRefreshPending, workQueuePermissions,
  ]);

  // `filters` only changes when the reader submits, so this cannot fire per keystroke.
  // A definition refresh after FLOW_DEFINITION_CHANGED searches once, when it finishes.
  useEffect(() => {
    if (flowTypes.length === 0 || !definition || isDefinitionRefreshPending) return;
    setPageTokens(['']);
    setPage(0);
    setNextPageToken('');
    void executeSearch();
  }, [definition, definitionUpdateKey, filters, flowTypesKey, isDefinitionRefreshPending, workQueuePermissionsKey]);

  const runSearch = useCallback(() => {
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
    runSearch,
    goToNextPage,
    goToPreviousPage,
  };
}
