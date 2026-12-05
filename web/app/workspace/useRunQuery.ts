// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FlowV2Definition } from '@superdurable/flow-definition-renderer';
import type { FilterRow } from './filters';
import { attributeByKey, EMPTY_RUN_QUERY, toFilterRows, type RunQuery } from './runQuery';
import { isSameContractPart } from '../catalog/definitionContract';

const NO_FILTER_ROWS: FilterRow[] = [];

/**
 * Holds the four controls and compiles them to filter rows on submit.
 *
 * Compiled on submit rather than on change so a half-typed keyword is not a query, and so the
 * rows the list was actually searched with stay stable while somebody edits the next one. The
 * Flow types widen on submit for the same reason.
 */
export function useRunQuery(
  definition: FlowV2Definition | undefined,
  pageFlowType: string,
  initial: RunQuery = EMPTY_RUN_QUERY,
  /** The Flow types a search can cover; null while unknown. The draft and every search leave out the others. */
  availableFlowTypes: ReadonlySet<string> | null = null,
) {
  const [rawQuery, setQuery] = useState<RunQuery>(initial);
  const scopeQuery = useCallback((next: RunQuery): RunQuery => {
    if (availableFlowTypes === null || next.flowTypes.every((candidate) => availableFlowTypes.has(candidate))) return next;
    return { ...next, flowTypes: next.flowTypes.filter((candidate) => availableFlowTypes.has(candidate)) };
  }, [availableFlowTypes]);
  const query = useMemo(() => scopeQuery(rawQuery), [rawQuery, scopeQuery]);
  // Null until the first definition arrives, so the first search already carries the initial filters.
  const [applied, setApplied] = useState<FilterRow[] | null>(
    () => (definition === undefined ? null : toFilterRows(initial, definition, Date.now())),
  );
  const isInitialPending = applied === null;
  const initialRows = useMemo(
    () => (isInitialPending && definition !== undefined ? toFilterRows(query, definition, Date.now()) : null),
    // Compiled once, when the definition first arrives; later edits wait for Search.
    [isInitialPending, definition],
  );
  useEffect(() => {
    if (initialRows !== null) setApplied(initialRows);
  }, [initialRows]);

  // The query the list was last searched with; chips change it without the Advanced draft.
  const [appliedQuery, setAppliedQuery] = useState<RunQuery>(initial);

  // Reconciled before render: an applied filter stays only while its Attribute contract is the same and the new
  // definition compiles it to the same field and operator; the others are dropped and named.
  const [compiledFor, setCompiledFor] = useState(definition);
  const [droppedFilters, setDroppedFilters] = useState<string[]>([]);
  let currentApplied = applied;
  if (compiledFor !== definition) {
    setCompiledFor(definition);
    if (applied !== null && compiledFor !== undefined && definition !== undefined) {
      const recompiled = toFilterRows(scopeQuery(appliedQuery), definition, Date.now());
      const previous = compiledFor;
      const isStillValid = (row: FilterRow) => isSameContractPart(
        attributeByKey(previous, row.field), attributeByKey(definition, row.field),
      ) && recompiled.some((candidate) => candidate.field === row.field && candidate.operator === row.operator);
      const dropped = applied.filter((row) => !isStillValid(row));
      if (dropped.length > 0) {
        currentApplied = applied.filter(isStillValid);
        setApplied(currentApplied);
        if (dropped.some((row) => row.field === appliedQuery.attributeKey)) {
          setAppliedQuery({ ...appliedQuery, attributeValue: '' });
        }
        setDroppedFilters(dropped.map((row) => row.field));
      }
    }
  }

  // Opening a row stays inside the widening. Any other route change can leave it, and a widening
  // that outlives its page would keep dropping Attribute filters the page now offers.
  useEffect(() => {
    const coversPage = (flowTypes: readonly string[]) => flowTypes.length === 0 || flowTypes.includes(pageFlowType);
    setQuery((current) => (coversPage(current.flowTypes) ? current : { ...current, flowTypes: [] }));
    setAppliedQuery((current) => (coversPage(current.flowTypes) ? current : { ...current, flowTypes: [] }));
  }, [pageFlowType]);

  // The draft and applied query keep an unavailable Flow type, so its notice stays and it returns once it loads.
  // Filters compile from the scoped query, as the form shows it.
  const apply = useCallback((next: RunQuery) => {
    if (definition === undefined) return;
    setQuery(next);
    setAppliedQuery(next);
    setApplied(toFilterRows(scopeQuery(next), definition, Date.now()));
    setDroppedFilters([]);
  }, [definition, scopeQuery]);

  const applyChip = useCallback((chip: Pick<Partial<RunQuery>, 'status' | 'since'>) => {
    if (definition === undefined) return;
    const next = { ...appliedQuery, ...chip };
    setQuery((current) => ({ ...current, ...chip }));
    setAppliedQuery(next);
    setApplied(toFilterRows(scopeQuery(next), definition, Date.now()));
    setDroppedFilters([]);
  }, [appliedQuery, definition, scopeQuery]);

  /** Takes a change from the form, which sees the scoped query, and keeps the Flow types it hid. */
  const setDraftQuery = useCallback((next: RunQuery) => {
    setQuery((current) => {
      const hidden = availableFlowTypes === null
        ? []
        : current.flowTypes.filter((candidate) => !availableFlowTypes.has(candidate) && !next.flowTypes.includes(candidate));
      return hidden.length === 0 ? next : { ...next, flowTypes: [...next.flowTypes, ...hidden] };
    });
  }, [availableFlowTypes]);

  return {
    query,
    setQuery: setDraftQuery,
    appliedFilters: currentApplied ?? initialRows ?? NO_FILTER_ROWS,
    /** Fields of applied filters that the current definition no longer supports, so the search left them out. */
    droppedFilters,
    appliedFlowTypes: appliedQuery.flowTypes,
    submit: useCallback(() => apply(rawQuery), [apply, rawQuery]),
    /** Searches the last applied query with one chip changed; the Advanced draft is not searched. */
    applyChip,
    clear: useCallback(() => apply(EMPTY_RUN_QUERY), [apply]),
    /** Back to the page's own Flow type, leaving the other filters as they were. */
    narrowToPageFlowType: useCallback(() => {
      setQuery((current) => ({ ...current, flowTypes: [] }));
      setAppliedQuery((current) => ({ ...current, flowTypes: [] }));
    }, []),
  };
}
