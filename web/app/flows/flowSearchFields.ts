// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FlowExecution, V2CatalogEntry } from '@/lib/types';
import { fetchFlowDefinitionTypeList, fetchFlowTypeDefinitions } from '../catalog/flowTypeDefinitionCache';
import {
  type FlowTypeDefinitionsFailure,
  useOptionalListedFlowTypeDefinitions,
  useOptionalWebCatalog,
  v2ContractsOf,
} from '../catalog/WebCatalogProvider';

/** The documentation of the search query syntax; absolute, so it also opens from embedded Dex Web. */
export const SEARCH_QUERY_SYNTAX_URL = 'https://docs.superdurable.io/reference/server/search#query-syntax';

/** A search index type, named as the query syntax reference names it. */
export type SearchFieldType = 'Keyword' | 'Text' | 'KeywordArray' | 'Int' | 'Double' | 'Bool' | 'Datetime';

/** One field a search query can name. */
export interface SearchField {
  /** The name a query uses, such as ExecutionStatus or an indexed Attribute's index key. */
  name: string;
  type: SearchFieldType;
  /** What the field holds, in a few words. */
  description: string;
}

/** An indexed Attribute that a Flow type declares in its definition. */
export interface DeclaredSearchField extends SearchField {
  flowType: string;
  attributeKey: string;
}

/** An indexed Attribute seen only in the loaded results; its type is guessed from the values. */
export interface ObservedSearchField extends SearchField {
  isTypeInferred: true;
}

/** The fields every Dex Server indexes for each Flow run. */
export const BUILT_IN_SEARCH_FIELDS: readonly SearchField[] = [
  { name: 'ExecutionStatus', type: 'Keyword', description: 'Running, Completed, Failed, Canceled, Terminated, or TimedOut' },
  { name: 'FlowType', type: 'Keyword', description: 'The Flow type' },
  { name: 'WorkflowId', type: 'Keyword', description: 'The Flow ID' },
  { name: 'RunId', type: 'Keyword', description: 'The run ID' },
  { name: 'StartTime', type: 'Datetime', description: 'When the run started, as RFC 3339' },
  { name: 'CloseTime', type: 'Datetime', description: 'When the run closed, as RFC 3339' },
  { name: 'ActiveStepTypes', type: 'KeywordArray', description: 'Step types active now, when the Flow turns this on' },
  { name: 'DexParentFlowID', type: 'Keyword', description: 'The parent Flow ID of a SubFlow' },
  { name: 'DexWorkQueuePermissions', type: 'KeywordArray', description: 'Internal: the Work Queue permissions the run has offered' },
  { name: 'WorkflowType', type: 'Keyword', description: 'The server engine name, not the Flow type' },
];

const builtInFieldNames = new Set(BUILT_IN_SEARCH_FIELDS.map((field) => field.name));

// Older servers report these engine keys with results; a query cannot use them.
const unsearchableResultKeys = new Set([
  'BinaryChecksums',
  'BuildIds',
  'CadenceChangeVersion',
  'TemporalChangeVersion',
]);

const catalogIndexTypes: Record<string, SearchFieldType> = {
  keyword: 'Keyword',
  fulltext: 'Text',
  'keyword-array': 'KeywordArray',
  int: 'Int',
  double: 'Double',
  bool: 'Bool',
  datetime: 'Datetime',
};

/** Lists the indexed Attributes every Flow type in flows declares, by Flow type and then index key. */
export function selectDeclaredSearchFields(flows: readonly V2CatalogEntry[]): DeclaredSearchField[] {
  return flows.flatMap((entry) => (entry.definition.indexedAttributes ?? []).map((attribute) => ({
    flowType: entry.flowType,
    attributeKey: attribute.attributeKey,
    name: attribute.indexKey,
    type: catalogIndexTypes[attribute.indexType] ?? 'Keyword',
    description: attribute.description,
  }))).sort((left, right) => left.flowType.localeCompare(right.flowType) || left.name.localeCompare(right.name));
}

/**
 * Lists the indexed Attribute keys in the loaded results that neither the built-in fields nor a declaration name.
 *
 * Returns each key once, sorted, with a type guessed from its first value that is not null.
 */
export function selectObservedSearchFields(
  flows: readonly FlowExecution[],
  declaredNames: ReadonlySet<string>,
): ObservedSearchField[] {
  const values = new Map<string, unknown>();
  for (const flow of flows) {
    for (const { key, value } of flow.indexedAttributes) {
      if (builtInFieldNames.has(key) || unsearchableResultKeys.has(key) || declaredNames.has(key)) continue;
      if (!values.has(key) || values.get(key) === null) values.set(key, value);
    }
  }
  return [...values].sort(([left], [right]) => left.localeCompare(right)).map(([name, value]) => ({
    name,
    type: inferSearchFieldType(value),
    description: 'Seen in these results',
    isTypeInferred: true,
  }));
}

const rfc3339Pattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** Guesses the index type of one search result value. */
export function inferSearchFieldType(value: unknown): SearchFieldType {
  if (Array.isArray(value)) return 'KeywordArray';
  if (typeof value === 'boolean') return 'Bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'Int' : 'Double';
  if (typeof value === 'string' && rfc3339Pattern.test(value)) return 'Datetime';
  return 'Keyword';
}

/** The catalog as the Fields panel reads it. */
export interface SearchFieldCatalogState {
  status: 'idle' | 'loading' | 'ready' | 'failed';
  /** The Flow types with a valid v2 contract. */
  flows: V2CatalogEntry[];
  /** The Flow types whose definitions failed while others loaded. */
  failures: FlowTypeDefinitionsFailure[];
  /** The definition sources the list could not read while others answered. */
  sourceErrors: string[];
  error: string;
  /** Reads the Flow type list and the failed Flow types again. */
  retry: () => void;
}

const idleSearchFieldCatalog: SearchFieldCatalogState = {
  status: 'idle', flows: [], failures: [], sourceErrors: [], error: '', retry: () => undefined,
};

/** Reads each Flow type's definitions once the panel first opens; a failure leaves the built-in and seen fields. */
export function useSearchFieldCatalog(isRequested: boolean): SearchFieldCatalogState {
  // One read per page: closing the panel keeps it going, and reopening reuses its answer.
  const [hasBeenRequested, setHasBeenRequested] = useState(isRequested);
  useEffect(() => {
    if (isRequested) setHasBeenRequested(true);
  }, [isRequested]);
  const catalog = useOptionalWebCatalog();
  const listed = useOptionalListedFlowTypeDefinitions(hasBeenRequested);
  const standalone = useStandaloneSearchFieldCatalog(hasBeenRequested && catalog === null);
  const listError = catalog?.error ?? '';
  const refreshFlowTypes = catalog?.refreshFlowTypes;
  return useMemo(() => {
    if (listed === null || !refreshFlowTypes) return standalone;
    if (!hasBeenRequested) return idleSearchFieldCatalog;
    // The Provider reads failed Flow types again after each list read.
    const retry = () => void refreshFlowTypes(true);
    if (listError !== '') return { ...idleSearchFieldCatalog, status: 'failed', error: listError, retry };
    if (!listed.isSettled) return { ...idleSearchFieldCatalog, status: 'loading' };
    const contracts = v2ContractsOf(listed);
    return { ...searchFieldCatalogOf(contracts.flows, contracts.failures, contracts.sourceErrors), retry };
  }, [hasBeenRequested, listError, listed, refreshFlowTypes, standalone]);
}

/** Fails only when no Flow type answered and something failed; otherwise it keeps each failure as a notice. */
function searchFieldCatalogOf(
  flows: V2CatalogEntry[],
  failures: FlowTypeDefinitionsFailure[],
  sourceErrors: string[],
): SearchFieldCatalogState {
  if (flows.length === 0 && (failures.length > 0 || sourceErrors.length > 0)) {
    const error = [...failures.map((failure) => failure.error), ...sourceErrors].join('; ');
    return { ...idleSearchFieldCatalog, status: 'failed', error };
  }
  return { ...idleSearchFieldCatalog, status: 'ready', flows, failures, sourceErrors };
}

/** The Fields panel catalog for a page rendered without a WebCatalogProvider, such as in a test. */
function useStandaloneSearchFieldCatalog(isRequested: boolean): SearchFieldCatalogState {
  const [state, setState] = useState<SearchFieldCatalogState>(idleSearchFieldCatalog);
  const [attempt, setAttempt] = useState(0);
  const controllerRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    controllerRef.current?.abort();
    controllerRef.current = null;
  }, []);
  const retry = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    setAttempt((current) => current + 1);
  }, []);
  useEffect(() => {
    if (!isRequested || controllerRef.current) return;
    const controller = new AbortController();
    controllerRef.current = controller;
    setState({ ...idleSearchFieldCatalog, status: 'loading' });
    readSearchFieldCatalog(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setState(next);
      })
      .catch((loadError: unknown) => {
        if (controller.signal.aborted) return;
        const message = loadError instanceof Error ? loadError.message : 'Flow definitions failed to load';
        setState({ ...idleSearchFieldCatalog, status: 'failed', error: message });
      });
  }, [attempt, isRequested]);
  return useMemo(() => ({ ...state, retry }), [retry, state]);
}

async function readSearchFieldCatalog(signal: AbortSignal): Promise<SearchFieldCatalogState> {
  const list = await fetchFlowDefinitionTypeList(signal);
  const reads = await Promise.allSettled(list.flowTypes.map(({ flowType, revision }) => (
    fetchFlowTypeDefinitions(flowType, { revision, signal })
  )));
  const flows: V2CatalogEntry[] = [];
  const failures: FlowTypeDefinitionsFailure[] = [];
  reads.forEach((read, index) => {
    if (read.status === 'fulfilled') {
      if (read.value?.v2) flows.push(read.value.v2);
      return;
    }
    const error = read.reason instanceof Error ? read.reason.message : 'Flow definition failed to load';
    failures.push({ flowType: list.flowTypes[index].flowType, error });
  });
  return searchFieldCatalogOf(flows, failures, list.sourceErrors ?? []);
}
