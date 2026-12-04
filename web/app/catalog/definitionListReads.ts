// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readResponseJSON } from '@/lib/http';
import { forgetInFlightRead, shareInFlightRead, type SharedReadOptions } from '@/lib/inFlightReads';
import type { FlowDefinitionTypeList, V2Catalog } from '@/lib/types';
import { webURL } from '@/lib/basePath';

const V2_CATALOG_PATH = '/api/v2/catalog';

async function readJSON<T>(path: string): Promise<T> {
  const response = await fetch(webURL(path), { cache: 'no-store' });
  return readResponseJSON<T>(response);
}

/**
 * Reads GET /api/flow-definition-types, sharing a read already in flight.
 *
 * @returns The Flow type list, or a rejection when the read fails or the caller's signal aborts.
 */
export function readFlowDefinitionTypes(options?: SharedReadOptions): Promise<FlowDefinitionTypeList> {
  return shareInFlightRead('/api/flow-definition-types', () => readJSON<FlowDefinitionTypeList>('/api/flow-definition-types'), options);
}

/**
 * Reads GET /api/v2/catalog, sharing a read already in flight.
 *
 * @returns Every v2 contract, or a rejection when the read fails or the caller's signal aborts.
 */
export function readV2Catalog(options?: SharedReadOptions): Promise<V2Catalog> {
  return shareInFlightRead(V2_CATALOG_PATH, () => readJSON<V2Catalog>(V2_CATALOG_PATH), options);
}

/** Makes the next v2 catalog read start anew instead of joining one that may hold an older definition. */
export function forgetV2CatalogRead() {
  forgetInFlightRead(V2_CATALOG_PATH);
}
