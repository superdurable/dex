// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowTypeDefinitionsFailure } from './WebCatalogProvider';

/** Banners for each Flow type and source that failed to load; the other Flow types stay usable. */
export function FlowTypeDefinitionFailures({
  failures,
  sourceErrors = [],
  leftOutFlowTypes = [],
}: {
  failures: readonly FlowTypeDefinitionsFailure[];
  sourceErrors?: readonly string[];
  /** Flow types the reader chose that the search leaves out, because their definitions did not load. */
  leftOutFlowTypes?: readonly string[];
}) {
  return (
    <>
      {sourceErrors.map((sourceError) => (
        <div className="error-banner" key={`source:${sourceError}`} role="alert">
          Some Flow definitions could not be listed: {sourceError}
        </div>
      ))}
      {failures.map((failure) => (
        <div className="error-banner" key={`flow-type:${failure.flowType}`} role="alert">
          {failure.flowType} definitions did not load: {failure.error}
        </div>
      ))}
      {leftOutFlowTypes.length > 0 && (
        <div className="error-banner" role="status">
          Left out of this search because their definitions did not load: {leftOutFlowTypes.join(', ')}
        </div>
      )}
    </>
  );
}

/** A page error with a retry, for a page that has no Flow type to show. */
export function DefinitionLoadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="page-shell v1-page">
      <div className="error-banner" role="alert">
        {message}
        {' '}
        <button className="text-button" onClick={onRetry} type="button">Try again</button>
      </div>
    </div>
  );
}

/** The message of a page that has nothing to show because every Flow type or source failed. */
export function definitionLoadErrorText(
  failures: readonly FlowTypeDefinitionsFailure[],
  sourceErrors: readonly string[] = [],
): string {
  return [
    ...sourceErrors.map((sourceError) => `Some Flow definitions could not be listed: ${sourceError}`),
    ...failures.map((failure) => `${failure.flowType}: ${failure.error}`),
  ].join('; ');
}
