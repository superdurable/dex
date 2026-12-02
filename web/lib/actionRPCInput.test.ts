// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readFileSync } from 'node:fs';
import type { FlowV2Action } from '@superdurable/flow-definition-renderer';
import { describe, expect, it } from 'vitest';
import { actionInputValueJSON, actionRPCInputJSON, ActionRPCInputError } from './actionRPCInput';

interface ValueTypeCase {
  valueType: string;
  value: unknown;
  inputJSON: string | null;
}

/** The cases web/api/action_input_value_types_test.go runs against buildActionInput. */
function valueTypeCases(): ValueTypeCase[] {
  const path = new URL('../api/testdata/action_input_value_types.json', import.meta.url);
  return (JSON.parse(readFileSync(path, 'utf8')) as { cases: ValueTypeCase[] }).cases;
}

const resolveAction: FlowV2Action = {
  rpcName: 'resolve_interrupt',
  label: 'Resolve interrupt',
  requiredPermission: 'agent.operate',
  input: {
    kind: 'object',
    fields: [
      { fieldName: 'interrupt_id', valueType: 'string', source: 'user', required: true, description: '' },
      { fieldName: 'approved', valueType: 'bool', source: 'user', required: true, description: '' },
      { fieldName: 'rejection_message', valueType: 'string', source: 'user', required: false, description: '' },
    ],
  },
};

describe('actionInputValueJSON', () => {
  it('accepts, converts, and refuses each value as the Go plaintext path does', () => {
    for (const testCase of valueTypeCases()) {
      expect(actionInputValueJSON(testCase.value, testCase.valueType), `${testCase.valueType} ${JSON.stringify(testCase.value)}`)
        .toBe(testCase.inputJSON);
    }
  });
});

describe('actionRPCInputJSON', () => {
  it('writes every declared field with sorted keys, null when not given', () => {
    expect(actionRPCInputJSON(resolveAction, { interrupt_id: 'c1', approved: true }))
      .toBe('{"approved":true,"interrupt_id":"c1","rejection_message":null}');
  });

  it('leaves out an absent resolver_name of an agent session Action, as the agents cores write it', () => {
    const named: FlowV2Action = {
      ...resolveAction,
      input: {
        kind: 'object',
        fields: [
          ...(resolveAction.input.fields ?? []),
          { fieldName: 'resolver_name', valueType: 'string', source: 'user', required: false, description: '' },
        ],
      },
    };
    expect(actionRPCInputJSON(named, { interrupt_id: 'c1', approved: true }))
      .toBe('{"approved":true,"interrupt_id":"c1","rejection_message":null}');
    expect(actionRPCInputJSON(named, { interrupt_id: 'c1', approved: true, resolver_name: 'Alice' }))
      .toBe('{"approved":true,"interrupt_id":"c1","rejection_message":null,"resolver_name":"Alice"}');
    expect(actionRPCInputJSON({ ...named, rpcName: 'other_rpc' }, { interrupt_id: 'c1', approved: true }))
      .toBe('{"approved":true,"interrupt_id":"c1","rejection_message":null,"resolver_name":null}');
  });

  it('reads only fields the input itself has, never inherited names', () => {
    const action: FlowV2Action = {
      ...resolveAction,
      input: { kind: 'object', fields: [{ fieldName: 'constructor', valueType: 'string', source: 'user', required: false, description: '' }] },
    };
    expect(actionRPCInputJSON(action, {})).toBe('{"constructor":null}');
  });

  it('keeps every digit of a full-range int64', () => {
    const action: FlowV2Action = {
      ...resolveAction,
      input: { kind: 'object', fields: [{ fieldName: 'n', valueType: 'int64', source: 'user', required: true, description: '' }] },
    };
    expect(actionRPCInputJSON(action, { n: '9223372036854775807' })).toBe('{"n":9223372036854775807}');
  });

  it('refuses a missing required field, an unknown field, a no-input Action, and an Attribute input', () => {
    expect(() => actionRPCInputJSON(resolveAction, { interrupt_id: 'c1' })).toThrow(ActionRPCInputError);
    expect(() => actionRPCInputJSON(resolveAction, { interrupt_id: 'c1', approved: true, extra: 1 })).toThrow('Unknown Action input extra');
    expect(() => actionRPCInputJSON({ ...resolveAction, input: { kind: 'none' } }, {})).toThrow('takes no input');
    const readsAttribute: FlowV2Action = {
      ...resolveAction,
      input: { kind: 'object', fields: [{ fieldName: 'k', valueType: 'string', source: 'attribute', attributeKey: 'K', required: true, description: '' }] },
    };
    expect(() => actionRPCInputJSON(readsAttribute, {})).toThrow('cannot be encrypted');
  });
});
