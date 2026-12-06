// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

export const RUN_COPY = {
  runsHeading: 'Runs',
  noRuns: 'No runs of this Flow type.',
  /** The order is stated rather than left for the reader to infer. */
  order: 'Open first, then newest.',
  selectPrompt: 'Select a run to see where it is and what it needs.',
  /** The step the canvas is showing, which is not always the one that needs somebody. */
  showingStep: 'Showing',
  waitingAt: 'Waiting at',
  actionsHeading: 'Actions',
  displayHeading: 'Reported',
  noActions: 'No Actions are available in the current state.',
  sessionActionsInConversation: 'Answer, approve, steer or stop this agent in the Conversation tab.',
  openConversation: 'Open Conversation',
  stop: 'Stop',
  stopped: 'Stopping…',
  inspect: 'Inspect',
  inspectHint: 'The full technical record for this run',
  actionProgress: 'Your actions',
  allActionsDone: 'all done',
  actionsLeft(n: number): string {
    return n === 1 ? '1 left' : `${n} left`;
  },
  thisStep: 'This step',
  actions: 'Actions',
  working: 'Working…',
  loadingForDefinition: 'Reading the run for the current Flow definition',
  definitionLoading: 'Loading the current Flow definition',
  definitionUnavailable: 'The Flow definition could not be loaded; try again to send this',
  reconfirmOperation: 'Flow Definition updated. Review the refreshed definition and confirm the operation again.',
  closeAction: 'Close',
  keepAction: 'Not now',
  confirmAction(label: string): string {
    return `${label}: run it now?`;
  },
  /** Under a locked Action that one click can run: the permission the click works as. */
  asPermission(permission: string): string {
    return `as ${permission}`;
  },
  changeWorkingAs: 'change',
  changeWorkingAsFor(label: string): string {
    return `Change Working as for ${label}`;
  },
  stepOnly: 'Step in this flow',
  noPurpose: 'This Flow does not say what this Step is for.',
  close: 'Close the run panel',
  expandList: 'Show the run list',
  expandDrawer: 'Show the run details',
  resizeList: 'Resize the run list',
  resizeDrawer: 'Resize the run drawer',
  elapsed: 'Running for',
  closed: 'Closed',
} as const;
