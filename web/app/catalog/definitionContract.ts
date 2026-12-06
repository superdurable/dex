// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowV2Action } from '@superdurable/flow-definition-renderer';

/** Says that a draft was reset to the new Flow definition's defaults. */
export const DEFINITION_CHANGED_REVIEW_FORM = 'The Flow definition changed. Review the form.';
export const DEFINITION_CHANGED_RECONFIRM_OPERATION =
  'Flow Definition updated. Review the refreshed definition and confirm the operation again.';

/**
 * Reports whether the part of a contract a draft depends on is the same in two definitions. Both come from Dex
 * Server's JSON, so equal parts serialize equally.
 */
export function isSameContractPart(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function visibleV2Actions(
  actions: FlowV2Action[],
  eligibleRPCNames: string[],
) {
  const eligible = new Set(eligibleRPCNames);
  return actions.filter((action) => eligible.has(action.rpcName));
}

export function v2ActionUserFields(action: FlowV2Action) {
  return (action.input.fields ?? []).filter((field) => field.source === 'user');
}

export function v2ActionUserInput(
  action: FlowV2Action,
  values: Record<string, string>,
) {
  return Object.fromEntries(v2ActionUserFields(action).map((field) => [
    field.fieldName,
    parseTypedValue(values[field.fieldName] ?? '', field.valueType, !field.required),
  ]));
}

/** Returns why value cannot be sent as valueType, or '' when parseTypedValue encodes it faithfully. */
export function typedValueError(value: string, valueType: string, optional = false): string {
  if (value === '') return optional || valueType === 'string' ? '' : 'Enter a value.';
  if (valueType === 'bool' && value !== 'true' && value !== 'false') return 'Choose True or False.';
  if (valueType === 'int64' && !/^-?\d+$/.test(value.trim())) return 'Enter a whole number.';
  if (valueType === 'double' && !Number.isFinite(Number(value))) return 'Enter a number.';
  if (valueType === 'datetime' && Number.isNaN(new Date(value).getTime())) return 'Enter a date and time.';
  return '';
}

export function parseTypedValue(value: string, valueType: string, optional = false): unknown {
  if (optional && value === '') return null;
  if (valueType === 'int64') return value;
  if (valueType === 'double') return Number(value);
  if (valueType === 'bool') return value === 'true';
  if (valueType === 'datetime') return new Date(value).toISOString();
  return value;
}
