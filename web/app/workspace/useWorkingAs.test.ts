// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// @vitest-environment jsdom

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowV2Definition } from '@superdurable/flow-definition-renderer';
import { BASE_PATH_META_NAME } from '@/lib/basePath';
import { useWorkingAs, WORKING_AS_STORAGE_KEY } from './useWorkingAs';

const definition = (...permissions: string[]) => ({
  indexedAttributes: [],
  summary: { rpcName: 'GetDexSummary', fields: [] },
  display: { rpcName: 'GetDexDisplay', fields: [] },
  actions: permissions.map((requiredPermission) => ({
    rpcName: `Act_${requiredPermission}`,
    label: requiredPermission,
    requiredPermission,
    condition: { attributeKey: 'case-status', operator: 'in', values: ['open'] },
    input: { kind: 'none', fields: [] },
  })),
}) as FlowV2Definition;

const refund = [definition('refund.manage', 'refund.message')];
const noDefinitions: FlowV2Definition[] = [];

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

function throwingStorage(): Storage {
  const fail = () => { throw new DOMException('blocked', 'SecurityError'); };
  return {
    get length() { return fail(); },
    clear: fail,
    getItem: fail,
    key: fail,
    removeItem: fail,
    setItem: fail,
  };
}

function serveUnder(basePath: string | null) {
  document.head.querySelector(`meta[name="${BASE_PATH_META_NAME}"]`)?.remove();
  if (basePath === null) return;
  const meta = document.createElement('meta');
  meta.name = BASE_PATH_META_NAME;
  meta.content = basePath;
  document.head.appendChild(meta);
}

const renderWorkingAs = (definitions: readonly FlowV2Definition[]) =>
  renderHook(({ defs }) => useWorkingAs(defs), { initialProps: { defs: definitions } });

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
});

afterEach(() => {
  cleanup();
  serveUnder(null);
  vi.unstubAllGlobals();
});

describe('useWorkingAs', () => {
  it('starts at Anyone when nothing is stored', () => {
    const { result } = renderWorkingAs(refund);
    expect(result.current.permission).toBe('');
    expect(result.current.workQueuePermissions).toEqual([]);
    expect(result.current.permissionOptions).toEqual(['refund.manage', 'refund.message']);
  });

  it('remembers the choice across a remount', () => {
    const first = renderWorkingAs(refund);
    act(() => first.result.current.setPermission('refund.manage'));
    expect(first.result.current.permission).toBe('refund.manage');
    first.unmount();

    const second = renderWorkingAs(refund);
    expect(second.result.current.permission).toBe('refund.manage');
    expect(second.result.current.workQueuePermissions).toEqual(['refund.manage']);
  });

  it('remembers Anyone over an earlier permission', () => {
    const first = renderWorkingAs(refund);
    act(() => first.result.current.setPermission('refund.manage'));
    act(() => first.result.current.setPermission(''));
    first.unmount();

    expect(renderWorkingAs(refund).result.current.permission).toBe('');
  });

  it('keeps each Dex Server base path to its own choice', () => {
    serveUnder('/projects/a/live');
    const projectA = renderWorkingAs(refund);
    act(() => projectA.result.current.setPermission('refund.manage'));
    projectA.unmount();

    serveUnder('/projects/b/live');
    const projectB = renderWorkingAs(refund);
    expect(projectB.result.current.permission).toBe('');
    act(() => projectB.result.current.setPermission('refund.message'));
    projectB.unmount();

    serveUnder('/projects/a/preview');
    expect(renderWorkingAs(refund).result.current.permission).toBe('');

    serveUnder('/projects/a/live');
    expect(renderWorkingAs(refund).result.current.permission).toBe('refund.manage');
    expect(localStorage.getItem(`${WORKING_AS_STORAGE_KEY}@/projects/b/live`)).toBe('refund.message');
  });

  it('ignores a stored permission the definitions no longer offer', () => {
    localStorage.setItem(WORKING_AS_STORAGE_KEY, 'refund.retired');
    const { result } = renderWorkingAs(refund);
    expect(result.current.permission).toBe('');
    expect(result.current.workQueuePermissions).toEqual([]);
  });

  it('applies the stored permission once definitions that offer it load', () => {
    localStorage.setItem(WORKING_AS_STORAGE_KEY, 'refund.manage');
    const { result, rerender } = renderWorkingAs(noDefinitions);
    expect(result.current.permission).toBe('');

    rerender({ defs: refund });
    expect(result.current.permission).toBe('refund.manage');
    expect(result.current.workQueuePermissions).toEqual(['refund.manage']);
  });

  it('works for the page when storage throws', () => {
    vi.stubGlobal('localStorage', throwingStorage());
    const { result } = renderWorkingAs(refund);
    expect(result.current.permission).toBe('');

    act(() => result.current.setPermission('refund.message'));
    expect(result.current.permission).toBe('refund.message');
    expect(result.current.workQueuePermissions).toEqual(['refund.message']);
  });
});
