// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { FlowV2Action } from '@superdurable/flow-definition-renderer';

/** Why the browser refused to build an Action RPC input; the Dex Web server refuses the same input. */
export class ActionRPCInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ActionRPCInputError';
  }
}

const int64Minimum = -(2n ** 63n);
const int64Maximum = 2n ** 63n - 1n;
const rfc3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Optional agent session inputs that the agents cores omit when absent, as in web/api/v2.go. */
const OMITTED_WHEN_ABSENT_ACTION_INPUTS: Readonly<Record<string, readonly string[]>> = {
  resolve_interrupt: ['resolver_name'],
  answer_question: ['resolver_name'],
};

function isOmittedWhenAbsent(rpcName: string, fieldName: string): boolean {
  return Object.prototype.hasOwnProperty.call(OMITTED_WHEN_ABSENT_ACTION_INPUTS, rpcName)
    && (OMITTED_WHEN_ABSENT_ACTION_INPUTS[rpcName] ?? []).includes(fieldName);
}

/** Returns the RPC input JSON text that buildActionInput in web/api/v2.go builds; throws where it refuses. */
export function actionRPCInputJSON(action: FlowV2Action, input: Record<string, unknown>): string {
  if (action.input.kind === 'none') {
    throw new ActionRPCInputError(`The ${action.rpcName} Action takes no input.`);
  }
  const fields = action.input.fields ?? [];
  const entries: [string, string][] = [];
  for (const field of fields) {
    if (field.source !== 'user') {
      throw new ActionRPCInputError(`The ${action.rpcName} Action reads an input from an Attribute, so its input cannot be encrypted.`);
    }
    // Own properties only, as a Go map lookup; an inherited name such as constructor is not given.
    const given = Object.prototype.hasOwnProperty.call(input, field.fieldName) ? input[field.fieldName] : undefined;
    if (given === undefined || given === null) {
      if (field.required) throw new ActionRPCInputError(`Action input ${field.fieldName} is required.`);
      if (!isOmittedWhenAbsent(action.rpcName, field.fieldName)) entries.push([field.fieldName, 'null']);
      continue;
    }
    const text = actionInputValueJSON(given, field.valueType);
    if (text === null) throw new ActionRPCInputError(`Action input ${field.fieldName} does not match ${field.valueType}.`);
    entries.push([field.fieldName, text]);
  }
  const unknown = Object.keys(input).find((name) => !fields.some((field) => field.fieldName === name && field.source === 'user'));
  if (unknown !== undefined) throw new ActionRPCInputError(`Unknown Action input ${unknown}.`);
  // Go marshals a map with sorted keys.
  entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([name, text]) => `${JSON.stringify(name)}:${text}`).join(',')}}`;
}

/** Returns the JSON text of one Action input value, or null when it does not match the value type. */
export function actionInputValueJSON(value: unknown, valueType: string): string | null {
  switch (valueType) {
    case 'string':
      return typeof value === 'string' ? JSON.stringify(value) : null;
    case 'datetime':
      return typeof value === 'string' && isRFC3339Time(value) ? JSON.stringify(value) : null;
    case 'int64':
      return int64Text(value);
    case 'double':
      return typeof value === 'number' && Number.isFinite(value) ? JSON.stringify(value) : null;
    case 'bool':
      return typeof value === 'boolean' ? JSON.stringify(value) : null;
    case 'string-array':
      return Array.isArray(value) && value.every((item) => typeof item === 'string') ? JSON.stringify(value) : null;
    case 'object':
    case 'attribute-map':
      return typeof value === 'object' && value !== null && !Array.isArray(value) ? JSON.stringify(value) : null;
    case 'array':
      return Array.isArray(value) ? JSON.stringify(value) : null;
    case 'json':
      return JSON.stringify(value);
    default:
      return null;
  }
}

/** A decimal string or an integer JSON number within int64, as exact decimal text; Go's ParseInt rules. */
function int64Text(value: unknown): string | null {
  let text: string;
  if (typeof value === 'string') {
    if (!/^[+-]?\d+$/.test(value)) return null;
    text = value;
  } else if (typeof value === 'number') {
    // The JSON text the browser sends; Go reads an exponent or a fraction as no int64.
    text = JSON.stringify(value);
    if (!/^-?\d+$/.test(text)) return null;
  } else {
    return null;
  }
  const integer = BigInt(text.startsWith('+') ? text.slice(1) : text);
  return integer < int64Minimum || integer > int64Maximum ? null : integer.toString();
}

/** Go's time.Parse with time.RFC3339Nano: field ranges, a real calendar day, and offsets under 24 hours. */
function isRFC3339Time(text: string): boolean {
  const match = rfc3339.exec(text);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, , zone, , offsetHour, offsetMinute] = match;
  const monthNumber = Number(month);
  const dayNumber = Number(day);
  if (monthNumber < 1 || monthNumber > 12 || dayNumber < 1) return false;
  const yearNumber = Number(year);
  const isLeapYear = yearNumber % 4 === 0 && (yearNumber % 100 !== 0 || yearNumber % 400 === 0);
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][monthNumber - 1];
  if (dayNumber > daysInMonth) return false;
  if (Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return false;
  return zone === 'Z' || (Number(offsetHour) < 24 && Number(offsetMinute) < 60);
}
