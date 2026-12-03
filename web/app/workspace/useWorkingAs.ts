// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { useCallback, useMemo, useState } from 'react';
import type { FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { scopedStorageKey } from '@/lib/basePath';
import { permissionsAcross } from './permissions';

/** scopedStorageKey adds the base path, so each Dex Server keeps its own choice. */
export const WORKING_AS_STORAGE_KEY = 'dex-web.working-as';

/** The permission this browser last chose for this Dex Server, or '' for Anyone, none stored, or blocked storage. */
export function readStoredWorkingAs(): string {
  try {
    return window.localStorage.getItem(scopedStorageKey(WORKING_AS_STORAGE_KEY)) ?? '';
  } catch {
    return '';
  }
}

/** Remembers the choice for this Dex Server, Anyone ('') included. */
export function writeStoredWorkingAs(permission: string): void {
  try {
    window.localStorage.setItem(scopedStorageKey(WORKING_AS_STORAGE_KEY), permission);
  } catch {
    // Private mode can throw; the choice then lasts only for this page.
  }
}

/**
 * The "Working as" choice, kept to what the Flow types being searched declare.
 *
 * Remembered per Dex Server. An unoffered choice reads as Anyone but is kept for when it is offered.
 */
export function useWorkingAs(definitions: readonly FlowV2Definition[]) {
  const [chosen, setChosen] = useState(readStoredWorkingAs);
  const permissionOptions = permissionsAcross(definitions);
  const permission = permissionOptions.includes(chosen) ? chosen : '';

  const setPermission = useCallback((next: string) => {
    setChosen(next);
    writeStoredWorkingAs(next);
  }, []);

  const workQueuePermissions = useMemo(() => (permission === '' ? [] : [permission]), [permission]);
  return { permission, permissionOptions, setPermission, workQueuePermissions };
}
