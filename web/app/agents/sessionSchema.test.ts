// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { readFileSync } from 'node:fs';
import type { FlowDefinitionGraph } from '@superdurable/flow-definition-renderer';
import { describe, expect, it } from 'vitest';
import type { V2Catalog, V2CatalogEntry } from '@/lib/types';
import {
  agentSessionSchema,
  decodeAgentMessage,
  decodeAgentState,
  decodeAgentToolCall,
  decodeApprovalPolicy,
  decodePendingInterrupts,
  REQUIRED_SESSION_ATTRIBUTES,
  SESSION_ATTRIBUTE,
  SESSION_RPC,
  sessionActionsForGenericList,
} from './sessionSchema';

/** The graph Dex Agents publishes; a rename there fails here first. */
function publishedSessionGraph(): FlowDefinitionGraph {
  const path = new URL('../../../agents/conformance/session_graph.json', import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as FlowDefinitionGraph;
}

/** A catalog entry as Dex Web's server describes the published session graph. */
function sessionEntry(flowType: string, overrides: Partial<V2CatalogEntry> = {}): V2CatalogEntry {
  const graph = publishedSessionGraph();
  return {
    flowType,
    definition: graph.v2!,
    definitionRevision: 'sha256:r',
    agentSession: {
      language: graph.source.language,
      hasQuestions: graph.nodes.some((node) => node.kind === 'step' && node.name === 'AwaitQuestionAnswer'),
      rpcNames: graph.nodes.filter((node) => node.kind === 'rpc').map((node) => node.name),
    },
    ...overrides,
  };
}

describe('agentSessionSchema', () => {
  it('recognises the published session graph and its four Actions', () => {
    const schema = agentSessionSchema(sessionEntry('SupportAgent'));
    expect(schema).not.toBeNull();
    expect(schema?.resolveInterrupt?.rpcName).toBe(SESSION_RPC.resolveInterrupt);
    expect(schema?.answerQuestion?.rpcName).toBe(SESSION_RPC.answerQuestion);
    expect(schema?.steerUserMessage?.rpcName).toBe(SESSION_RPC.steerUserMessage);
    expect(schema?.cancelTurn?.rpcName).toBe(SESSION_RPC.cancelTurn);
    expect(schema?.hasQuestions).toBe(true);
    expect(schema?.rpcNames).toEqual(expect.arrayContaining([SESSION_RPC.sendUserMessage, SESSION_RPC.updateSessionSettings]));
  });

  it('reads set_approval_policy and the ApprovalPolicy Attribute from the published graph', () => {
    const schema = agentSessionSchema(sessionEntry('SupportAgent'));
    expect(schema?.setApprovalPolicy?.input.fields?.map((field) => field.fieldName)).toEqual(['mode', 'remove_rule_id']);
    expect(schema?.resolveInterrupt?.input.fields?.map((field) => field.fieldName)).toContain('remember_rule_kind');
    const names = publishedSessionGraph().nodes.filter((node) => node.kind === 'attribute').map((node) => node.name);
    expect(names).toContain(SESSION_ATTRIBUTE.approvalPolicy);
  });

  it('reads a session graph from before approval modes', () => {
    const entry = sessionEntry('OlderAgent');
    const older = sessionEntry('OlderAgent', {
      definition: { ...entry.definition, actions: entry.definition.actions.filter((action) => action.rpcName !== 'set_approval_policy') },
    });
    expect(agentSessionSchema(older)?.setApprovalPolicy).toBeUndefined();
  });

  it('declares every Attribute the view requires', () => {
    const names = publishedSessionGraph().nodes.filter((node) => node.kind === 'attribute').map((node) => node.name);
    for (const name of REQUIRED_SESSION_ATTRIBUTES) expect(names).toContain(name);
  });

  it('reads a reduced session that offers only approvals', () => {
    const entry = sessionEntry('GoAgent');
    const reduced = sessionEntry('GoAgent', {
      definition: { ...entry.definition, actions: entry.definition.actions.filter((action) => action.rpcName === 'resolve_interrupt') },
      agentSession: { ...entry.agentSession!, language: 'go', hasQuestions: false },
    });
    const schema = agentSessionSchema(reduced);
    expect(schema?.language).toBe('go');
    expect(schema?.resolveInterrupt).toBeDefined();
    expect(schema?.steerUserMessage).toBeUndefined();
    expect(schema?.cancelTurn).toBeUndefined();
    expect(schema?.hasQuestions).toBe(false);
  });

  it('rejects an entry the server does not mark as a session', () => {
    expect(agentSessionSchema(sessionEntry('PlainFlow', { agentSession: undefined }))).toBeNull();
    expect(agentSessionSchema(null)).toBeNull();
  });
});

describe('decoders', () => {
  it('ignores unknown fields and keeps unknown enum values', () => {
    const record = decodeAgentToolCall({
      tool_call_id: 'c1', tool_name: 'refund', status: 'paused_by_future_release', effect: 'read',
      arguments: '{}', requires_approval: false, a_field_from_later: 1,
    });
    expect(record?.status).toBe('paused_by_future_release');
  });

  it('reads why the session wrote a message, keeping origins from later releases', () => {
    const message = (origin: unknown) => decodeAgentMessage({ sequence: 3, role: 'user', text: 'note', origin });
    expect(message('turn_steered_note')?.origin).toBe('turn_steered_note');
    expect(message('origin_from_a_later_release')?.origin).toBe('origin_from_a_later_release');
    expect(message(null)?.origin).toBeNull();
    expect(message(7)?.origin).toBeNull();
    expect(decodeAgentMessage({ sequence: 4, role: 'user', text: 'typed' })?.origin).toBeNull();
  });

  it('marks an assistant message that Claude Code made up by its synthetic model, not by its text', () => {
    const item = (...models: string[]) => JSON.stringify({
      kind: 'claude_transcript', session_id: 's1',
      entries: models.map((model) => ({
        type: 'assistant', message: { model, role: 'assistant', content: [{ type: 'text', text: 'No response requested.' }] },
      })),
    });
    const message = (role: string, frameworkItem: unknown) => decodeAgentMessage({
      sequence: 5, role, text: 'No response requested.', framework_item: frameworkItem,
    });
    expect(message('assistant', item('<synthetic>'))?.isFrameworkSynthetic).toBe(true);
    expect(message('assistant', item('claude-sonnet-4-5'))?.isFrameworkSynthetic).toBe(false);
    expect(message('assistant', item('<synthetic>', 'claude-sonnet-4-5'))?.isFrameworkSynthetic).toBe(false);
    expect(message('assistant', null)?.isFrameworkSynthetic).toBe(false);
    expect(message('assistant', '{"kind":"other","entries":[],"note":"<synthetic>"}')?.isFrameworkSynthetic).toBe(false);
    expect(message('assistant', 'not json <synthetic>')?.isFrameworkSynthetic).toBe(false);
    expect(message('user', item('<synthetic>'))?.isFrameworkSynthetic).toBe(false);
  });

  it('reads the offered approval modes, dropping ask and entries without a mode', () => {
    const state = decodeAgentState({
      status: 'waiting_for_user_message',
      approval_modes: [
        { mode: 'low_risk', label: 'Accept edits', description: 'Covers: Write, Edit' },
        { mode: 'ask', label: 'Ask' },
        { label: 'No mode' },
        { mode: 'all' },
      ],
    });
    expect(state?.approvalModes).toEqual([
      { mode: 'low_risk', label: 'Accept edits', description: 'Covers: Write, Edit' },
      { mode: 'all', label: 'all', description: '' },
    ]);
    expect(decodeAgentState({ status: 'waiting_for_user_message' })?.approvalModes).toEqual([]);
  });

  it('reads the approval policy and keeps a rule of an unknown kind as raw text', () => {
    const policy = decodeApprovalPolicy({
      version: 1, mode: 'low_risk', next_rule_number: 3,
      rules: [
        { rule_id: 'rule-1', kind: 'exact_argument', tool_name: 'Bash', argument_value: 'git status', created_by: 'Alice', created_at: '2026-12-01T00:00:00Z' },
        { rule_id: 'rule-2', kind: 'prefix', tool_name: 'Bash', argument_value: 'git' },
        { kind: 'tool', tool_name: 'Write' },
      ],
    });
    expect(policy?.mode).toBe('low_risk');
    expect(policy?.rules.map((rule) => [rule.ruleId, rule.kind, rule.argumentValue, rule.createdBy])).toEqual([
      ['rule-1', 'exact_argument', 'git status', 'Alice'],
      ['rule-2', 'prefix', 'git', null],
    ]);
    expect(JSON.parse(policy?.rules[1].rawText ?? '{}')).toMatchObject({ kind: 'prefix', argument_value: 'git' });
    expect(decodeApprovalPolicy({ version: 1 })).toEqual({ version: 1, mode: 'ask', rules: [] });
  });

  it('reads how a call was approved without a person, and its rule argument', () => {
    const record = decodeAgentToolCall({
      tool_call_id: 'c1', tool_name: 'Bash', status: 'approved', requires_approval: true,
      approval_rule_argument: 'command', auto_approval: { source: 'rule', rule_id: 'rule-1' },
    });
    expect(record?.approvalRuleArgument).toBe('command');
    expect(record?.autoApproval).toEqual({ source: 'rule', ruleId: 'rule-1', mode: null, reason: null });
    expect(decodeAgentToolCall({ tool_call_id: 'c2', tool_name: 'Bash', status: 'approved' })?.autoApproval).toBeNull();
  });

  it('refuses a record without its identity', () => {
    expect(decodeAgentToolCall({ tool_name: 'refund', status: 'succeeded' })).toBeNull();
    expect(decodePendingInterrupts([{ kind: 'tool_approval' }])).toBeNull();
    expect(decodePendingInterrupts(null)).toEqual([]);
  });
});

describe('sessionActionsForGenericList', () => {
  it('leaves out what the Session tab owns and keeps every other Action and field', () => {
    const actions = sessionEntry('SupportAgent').definition.actions;
    const listed = sessionActionsForGenericList(actions);
    expect(listed.map((action) => action.rpcName)).toEqual(
      actions.map((action) => action.rpcName).filter((rpcName) => rpcName !== SESSION_RPC.setApprovalPolicy),
    );
    const resolve = listed.find((action) => action.rpcName === SESSION_RPC.resolveInterrupt);
    expect(resolve?.input.fields?.map((field) => field.fieldName)).toEqual(['interrupt_id', 'approved', 'rejection_message', 'resolver_name']);
    const steer = (name: string) => actions.find((action) => action.rpcName === name);
    expect(listed.find((action) => action.rpcName === SESSION_RPC.steerUserMessage)).toBe(steer(SESSION_RPC.steerUserMessage));
  });
});
