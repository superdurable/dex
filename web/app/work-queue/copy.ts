// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

/**
 * Every string Work Queue can say, in one table so the wording can be audited.
 *
 * Nothing here claims a person is needed. A Flow Definition Graph declares when an Action
 * may be offered, not who must act, so the queue says what it read and where it read it.
 */
export const WORK_QUEUE_COPY = {
  appName: 'Work Queue',
  liveNote: 'live',
  droppedFilters: (fields: readonly string[]) => `The Flow definition changed, so the search no longer filters by ${fields.join(', ')}.`,

  /** Derived from the live filter rows: the sentence must not outlive a filter the reader deleted. */
  permissionLabel: 'Working as',
  anyPermission: 'Anyone',

  /** Named Actions, so choosing a party says what it will show rather than implying a permission. */
  permissionActions(labels: readonly string[]): string {
    if (labels.length === 0) return 'This permission discovers no Actions in this Flow.';
    return `Includes runs that offer or previously offered ${labels.join(' or ')}.`;
  },
  clear: 'Nothing open on this page.',
  noMatch: 'No runs match these filters.',
  loading: 'Asking the process…',
  unreachable: 'Cannot reach the process, so this list is not the whole picture.',
  stale: 'Showing the last answer — the process did not respond just now.',
  staleShort: 'stale',
  definitionChangedAgain: 'The Flow definition changed again while this list reloaded.',
  searchAgain: 'Search again',

  /** Actions are gated on live Attributes, so the list cannot promise one is available. */
  actionsProvenance: 'Which Actions are available is decided per run when you open it.',

  selectPrompt: 'Select a run to see what it reports and which Actions are available.',
  selectHeading: 'Select a run',
  noRunsHeading: 'No runs to show',
  noRunsPrompt: 'Widen the filters to see more runs.',
  listedRuns(count: number, hasMore: boolean): string {
    const runs = count === 1 ? '1 run' : `${count} runs`;
    return hasMore ? `${runs} listed, and more match.` : `${runs} listed.`;
  },
  moreStatuses: 'More',
  seeProcess: 'See the process',
  close: 'Close this item',

  /**
   * Dex routes a Flow RPC to the worker that owns the run, so this run is unreadable for
   * good while the server itself is fine.
   */
  stranded:
    'This one cannot be read or acted on: it was started by a worker that is no longer running, so nothing can reach it. The process itself is fine.',
  strandedRow: 'cannot be reached',
} as const;
