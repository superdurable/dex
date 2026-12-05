// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { WORK_QUEUE_COPY } from '../work-queue/copy';

/** Says the automatic search after a definition refresh failed again, and offers one more search. */
export function DefinitionChangedAgainNotice({ className, onSearchAgain }: { className: string; onSearchAgain: () => void }) {
  return (
    <p className={className} data-liveness="unreachable" role="alert">
      {WORK_QUEUE_COPY.definitionChangedAgain}
      {' '}
      <button className="text-button" onClick={onSearchAgain} type="button">{WORK_QUEUE_COPY.searchAgain}</button>
    </p>
  );
}
