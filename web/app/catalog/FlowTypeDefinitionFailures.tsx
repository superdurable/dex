// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowTypeDefinitionsFailure } from './WebCatalogProvider';

/** One error banner for each Flow type whose definitions failed to load; the other Flow types stay usable. */
export function FlowTypeDefinitionFailures({ failures }: { failures: readonly FlowTypeDefinitionsFailure[] }) {
  return (
    <>
      {failures.map((failure) => (
        <div className="error-banner" key={failure.flowType} role="alert">
          {failure.flowType} definitions did not load: {failure.error}
        </div>
      ))}
    </>
  );
}

/** The message of a page that has no Flow type to show because every Flow type failed. */
export function flowTypeDefinitionFailuresText(failures: readonly FlowTypeDefinitionsFailure[]): string {
  return failures.map((failure) => `${failure.flowType}: ${failure.error}`).join('; ');
}
