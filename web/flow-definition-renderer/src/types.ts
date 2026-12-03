// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

export interface SourceSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface FlowDefinitionNode {
  id: string;
  kind: string;
  name: string;
  parentId?: string;
  condition?: string;
  phase?: string;
  start?: boolean;
  external?: boolean;
  span?: SourceSpan;
  resource?: {
    valueType: string;
    map?: boolean;
  };
  wait?: {
    type: string;
    conditions: Array<{
      kind: 'channel' | 'timer' | 'subflow' | 'unknown';
      label: string;
      resourceId?: string;
      subFlowId?: string;
      index?: number;
      expression?: string;
      span?: SourceSpan;
    }>;
  };
  decision?: {
    type: string;
    checkedChannels?: string[];
    cancellations?: Array<{
      stepId: string;
      scope: 'all' | 'siblings';
    }>;
  };
  metadata?: Record<string, unknown>;
}

export interface FlowDefinitionEdge {
  id: string;
  kind: string;
  from: string;
  to: string;
  label?: string;
  condition?: string;
  multiplicity?: string;
  span?: SourceSpan;
  metadata?: Record<string, unknown>;
}

export interface FlowDefinitionDiagnostic {
  severity: 'warning' | 'error' | 'info';
  code: string;
  message: string;
  span?: SourceSpan;
}

export interface FlowDefinitionGraph {
  schemaVersion: '1.0' | '2.0';
  /** RFC 3339 UTC time when dexcli visualize generated a 2.0 graph; older graphs omit it. */
  generatedAt?: string;
  valid: boolean;
  source: {
    language: 'go' | 'python' | 'typescript' | 'java' | 'rust';
    path: string;
  };
  flow: {
    name: string;
    startStepId?: string;
    span?: SourceSpan;
  };
  nodes: FlowDefinitionNode[];
  edges: FlowDefinitionEdge[];
  diagnostics: FlowDefinitionDiagnostic[];
  groups?: FlowDefinitionGroup[];
  v2?: FlowV2Definition;
}

export interface FlowDefinitionGroup {
  id: string;
  label: string;
  stepIds: string[];
}

export interface FlowV2IndexedAttribute {
  attributeKey: string;
  indexKey: string;
  indexType: 'keyword' | 'fulltext' | 'keyword-array' | 'int' | 'double' | 'bool' | 'datetime';
  valueType: V2IndexedValueType;
  description: string;
}

export type V2ValueType =
  | 'string'
  | 'string-array'
  | 'int64'
  | 'double'
  | 'bool'
  | 'datetime'
  | 'json'
  | 'object'
  | 'array'
  | 'attribute-map';

export type V2IndexedValueType =
  | 'string'
  | 'string-array'
  | 'int64'
  | 'double'
  | 'bool'
  | 'datetime';

export type V2EditableValueType = Exclude<V2IndexedValueType, 'string-array'>;

export interface FlowV2Field {
  attributeKey: string;
  valueType: V2ValueType;
  editable: boolean;
  description: string;
  /** Named UI position this field takes in a row or drawer. */
  uiSlot?: string;
}

export interface FlowV2View {
  rpcName: string;
  fields: FlowV2Field[];
}

export interface FlowV2ActionInputField {
  fieldName: string;
  valueType: V2EditableValueType;
  source: 'user' | 'attribute';
  attributeKey?: string;
  /** Optional browser capture control for a user-provided string. */
  capture?: 'qr-code';
  required: boolean;
  description: string;
}

export interface FlowV2Action {
  rpcName: string;
  label: string;
  /** Permission required to discover and authorize this Action. */
  requiredPermission: string;
  /** The Action most runs take next; Dex Web fills its button. */
  primary?: boolean;
  /** Dex Web asks inline before running this Action when it has no user input. */
  confirm?: boolean;
  /** Absent when the RPC checks current state itself. */
  condition?: {
    attributeKey: string;
    operator: 'in';
    values: unknown[];
  };
  input: {
    kind: 'none' | 'object';
    fields?: FlowV2ActionInputField[];
  };
}

export interface FlowV2StartInputEnumValue {
  name: string;
  value: string | number;
}

export interface FlowV2StartInputField {
  name: string;
  required: boolean;
  schema: FlowV2StartInputSchema;
}

export interface FlowV2StartInputSchema {
  kind: 'null' | 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array' | 'map';
  nullable?: boolean;
  format?: 'date-time';
  enumValues?: FlowV2StartInputEnumValue[];
  minimum?: string;
  maximum?: string;
  fields?: FlowV2StartInputField[];
  items?: FlowV2StartInputSchema;
  values?: FlowV2StartInputSchema;
  fixedLength?: number;
}

export interface FlowV2StartDefinition {
  stepType: string;
  input: FlowV2StartInputSchema;
}

export interface FlowV2Definition {
  indexedAttributes: FlowV2IndexedAttribute[];
  summary: FlowV2View;
  display: FlowV2View;
  actions: FlowV2Action[];
  start?: FlowV2StartDefinition;
}
