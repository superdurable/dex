// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { BASE_PATH_META_NAME } from './basePath';

/** Names the meta tag the Go server writes into index.html when Dex Web runs local Connector setup. */
export const CONNECTOR_SETUP_META_NAME = 'dex-web-connector-setup';

/** Whether this page says if Connector setup runs; the Vite dev server sends index.html without Dex Web's meta tags. */
export function isConnectorSetupDeclared(): boolean {
  if (typeof document === 'undefined') return false;
  return document.querySelector(`meta[name="${CONNECTOR_SETUP_META_NAME}"]`) !== null;
}

/** Returns whether the Go server that served this page runs local Connector setup. */
export function readHasConnectorSetup(): boolean {
  if (typeof document === 'undefined') return false;
  return document.querySelector(`meta[name="${CONNECTOR_SETUP_META_NAME}"]`)?.getAttribute('content')?.trim() === 'true';
}
