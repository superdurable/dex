// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import {
  decodeAgentApprovalPolicy,
  decodeAgentState,
  decodeAgentToolCall,
  decodeResolveInterruptInput,
  encodeAgentState,
  encodeAgentToolCall,
  encodeResolveInterruptInput,
} from "../../src/agent-session-codecs.js";
import { StandardApprovalModes, type AgentSnapshot } from "../../src/index.js";
import {
  AgentSessionTestClient,
  AgentTestEnvironment,
  InvocationLog,
  PrivateDexEngine,
} from "../../src/testing/index.js";
import { createScriptedAgentFlow } from "../fixtures/scripted-agent-runner.js";

// Mirrors the Python core's tests/test_auto_approval.py.
describe("approval modes and approval rules", () => {
  let engine: PrivateDexEngine;
  let environment: AgentTestEnvironment;
  let plainSessions: AgentSessionTestClient;
  let sessions: AgentSessionTestClient;
  let allByDefaultSessions: AgentSessionTestClient;
  let markerDirectory: string;

  before(async () => {
    engine = await PrivateDexEngine.start();
    markerDirectory = mkdtempSync(join(engine.stateDirectory, "markers-"));
    const plainFlow = createScriptedAgentFlow(markerDirectory);
    const approvingFlow = createScriptedAgentFlow(markerDirectory, {
      flowType: "ScriptedAgentWithApprovalModes",
      approvalModes: new StandardApprovalModes(["low_risk", "all"]),
    });
    const allByDefaultFlow = createScriptedAgentFlow(markerDirectory, {
      flowType: "ScriptedAgentApprovingAllByDefault",
      approvalModes: new StandardApprovalModes(["all"], { defaultMode: "all" }),
    });
    environment = await AgentTestEnvironment.start({
      serverAddress: engine.serverAddress,
      flows: [plainFlow, approvingFlow, allByDefaultFlow],
      isWorkerInProcess: true,
    });
    plainSessions = new AgentSessionTestClient(environment.client, plainFlow);
    sessions = new AgentSessionTestClient(environment.client, approvingFlow);
    allByDefaultSessions = new AgentSessionTestClient(environment.client, allByDefaultFlow);
  });

  after(async () => {
    await environment?.close();
    await engine?.stop();
  });

  test("a session without approval modes asks and refuses every change", async () => {
    const sessionId = newSessionId("no-modes");
    await plainSessions.startSession(sessionId, "call send_email");
    const waiting = await waitForInterrupt(plainSessions, sessionId);

    assert.equal(waiting.state?.approvalModes, undefined);
    assert.equal(await plainSessions.setApprovalPolicy(sessionId, { mode: "ask" }), false);
    const [interrupt] = waiting.pendingInterrupts;
    assert.ok(interrupt);
    assert.equal(
      await plainSessions.resolveInterrupt(sessionId, interrupt.interruptId, true, null, undefined, "tool"),
      false,
    );
    const stillWaiting = await plainSessions.getAgentSnapshot(sessionId);
    assert.equal(stillWaiting.pendingInterrupts.length, 1);
    assert.equal(stillWaiting.approvalPolicy, null);
    assert.equal(await plainSessions.resolveInterrupt(sessionId, interrupt.interruptId, false), true);
    await plainSessions.waitForCompletedTurns(sessionId, 1);
  });

  test("a mode approves only the calls it covers and never lowers the floor", async () => {
    const sessionId = newSessionId("modes");
    await sessions.startSession(sessionId, "call edit_file(a)");
    let waiting = await waitForInterrupt(sessions, sessionId);
    assert.deepEqual(
      waiting.state?.approvalModes?.map((mode) => mode.mode),
      ["low_risk", "all"],
    );
    const [edit] = waiting.pendingInterrupts;
    assert.ok(edit);
    assert.equal(await sessions.setApprovalPolicy(sessionId, { mode: "unknown" }), false);
    assert.equal(await sessions.setApprovalPolicy(sessionId, { mode: "low_risk" }), true);
    const afterSwitch = await sessions.getAgentSnapshot(sessionId);
    assert.deepEqual(
      afterSwitch.pendingInterrupts.map((interrupt) => interrupt.interruptId),
      [edit.interruptId],
    );
    assert.equal(await sessions.resolveInterrupt(sessionId, edit.interruptId, true), true);
    await sessions.waitForCompletedTurns(sessionId, 1);

    await sessions.sendUserMessage(sessionId, "call edit_file(b) and shell(ls)");
    waiting = await waitForInterrupt(sessions, sessionId);
    assert.deepEqual(
      waiting.pendingInterrupts.map((interrupt) => interrupt.toolName),
      ["shell"],
    );
    const autoApprovedEdit = waiting.toolCalls.find((toolCall) => toolCall.toolCallId === "turn-2-edit_file-0");
    assert.equal(autoApprovedEdit?.requiresApproval, true);
    assert.equal(autoApprovedEdit?.autoApprovalTag, "low_risk");
    assert.deepEqual(autoApprovedEdit?.autoApproval, { source: "mode", mode: "low_risk" });
    assert.equal(await sessions.setApprovalPolicy(sessionId, { mode: "all" }), true);
    assert.equal(
      await sessions.resolveInterrupt(sessionId, waiting.pendingInterrupts[0]?.interruptId ?? "", false),
      true,
    );
    await sessions.waitForCompletedTurns(sessionId, 2);

    await sessions.sendUserMessage(sessionId, "call shell(ls) and deploy(prod)");
    waiting = await waitForInterrupt(sessions, sessionId);
    assert.deepEqual(
      waiting.pendingInterrupts.map((interrupt) => interrupt.toolName),
      ["deploy"],
    );
    const deployId = waiting.pendingInterrupts[0]?.interruptId ?? "";
    assert.equal(await sessions.resolveInterrupt(sessionId, deployId, true, null, undefined, "tool"), false);
    assert.equal(await sessions.resolveInterrupt(sessionId, deployId, true), true);
    await sessions.waitForCompletedTurns(sessionId, 3);

    assert.deepEqual(await autoApprovedPayloads(sessionId), [
      { tool_call_id: "turn-2-edit_file-0", source: "mode", mode: "low_risk" },
      { tool_call_id: "turn-3-shell-0", source: "mode", mode: "all" },
    ]);
    assert.equal(toolLog("edit_file", sessionId).length, 2);
  });

  test("a remembered exact command approves only that command until removed", async () => {
    const sessionId = newSessionId("exact-rule");
    await sessions.startSession(sessionId, "call shell(git status)");
    const [interrupt] = (await waitForInterrupt(sessions, sessionId)).pendingInterrupts;
    assert.ok(interrupt);
    assert.equal(
      await sessions.resolveInterrupt(sessionId, interrupt.interruptId, false, null, undefined, "exact_argument"),
      false,
    );
    assert.equal(
      await sessions.resolveInterrupt(sessionId, interrupt.interruptId, true, null, undefined, "prefix"),
      false,
    );
    assert.equal(
      await sessions.resolveInterrupt(sessionId, interrupt.interruptId, true, null, "Alice", "exact_argument"),
      true,
    );
    await sessions.waitForCompletedTurns(sessionId, 1);
    const policy = (await sessions.getAgentSnapshot(sessionId)).approvalPolicy;
    assert.equal(policy?.mode, "ask");
    assert.equal(policy?.rules.length, 1);
    const [rule] = policy?.rules ?? [];
    assert.deepEqual(
      [rule?.ruleId, rule?.kind, rule?.toolName, rule?.argumentValue, rule?.createdBy],
      ["rule-1", "exact_argument", "shell", "git status", "Alice"],
    );

    await sessions.sendUserMessage(sessionId, "call shell(git status) and shell(rm -rf .)");
    let waiting = await waitForInterrupt(sessions, sessionId);
    assert.deepEqual(
      waiting.pendingInterrupts.map((pending) => pending.arguments),
      ['{"command":"rm -rf ."}'],
    );
    assert.equal(
      await sessions.resolveInterrupt(sessionId, waiting.pendingInterrupts[0]?.interruptId ?? "", false),
      true,
    );
    await sessions.waitForCompletedTurns(sessionId, 2);
    assert.deepEqual(await autoApprovedPayloads(sessionId), [
      { tool_call_id: "turn-2-shell-0", source: "rule", rule_id: "rule-1" },
    ]);

    assert.equal(await sessions.setApprovalPolicy(sessionId, { removeRuleId: "rule-9" }), false);
    assert.equal(await sessions.setApprovalPolicy(sessionId, { removeRuleId: "rule-1" }), true);
    await sessions.sendUserMessage(sessionId, "call shell(git status)");
    waiting = await waitForInterrupt(sessions, sessionId);
    assert.equal(waiting.pendingInterrupts.length, 1);
    assert.deepEqual(waiting.approvalPolicy, { version: 1, mode: "ask", rules: [], nextRuleNumber: 2 });
    assert.equal(
      await sessions.resolveInterrupt(sessionId, waiting.pendingInterrupts[0]?.interruptId ?? "", false),
      true,
    );
    await sessions.waitForCompletedTurns(sessionId, 3);
  });

  test("two remembering approvals of one call add one rule", async () => {
    const sessionId = newSessionId("racing-rules");
    await sessions.startSession(sessionId, "call shell(make)");
    const [interrupt] = (await waitForInterrupt(sessions, sessionId)).pendingInterrupts;
    assert.ok(interrupt);
    const results = await Promise.all(
      [1, 2].map(() => sessions.resolveInterrupt(sessionId, interrupt.interruptId, true, null, undefined, "tool")),
    );
    assert.deepEqual(results.sort(), [false, true]);
    await sessions.waitForCompletedTurns(sessionId, 1);
    const policy = (await sessions.getAgentSnapshot(sessionId)).approvalPolicy;
    assert.deepEqual(
      policy?.rules.map((rule) => rule.ruleId),
      ["rule-1"],
    );
  });

  test("a default mode other than ask is stored when the session starts", async () => {
    const sessionId = newSessionId("all-by-default");
    await allByDefaultSessions.startSession(sessionId, "call shell(ls)");
    await allByDefaultSessions.waitForCompletedTurns(sessionId, 1);
    const snapshot = await allByDefaultSessions.getAgentSnapshot(sessionId);
    assert.deepEqual(snapshot.approvalPolicy, { version: 1, mode: "all", rules: [], nextRuleNumber: 1 });
    assert.equal(snapshot.pendingInterrupts.length, 0);
  });

  test("values without approval fields decode and omit them when encoded", () => {
    const oldState = decodeAgentState({
      status: "waiting_for_user_message",
      turn_count: 0,
      active_turn_id: null,
      next_message_sequence: 1,
      last_turn_error: null,
    });
    assert.equal(oldState.approvalModes, undefined);
    assert.equal("approval_modes" in (encodeAgentState(oldState) as object), false);
    const offered = { ...oldState, approvalModes: [{ mode: "low_risk", label: "Accept edits", description: "" }] };
    assert.deepEqual(decodeAgentState(encodeAgentState(offered)), offered);

    const oldRecord = decodeAgentToolCall({
      tool_call_id: "call-1",
      turn_id: "turn-1",
      tool_name: "shell",
      arguments: "{}",
      effect: "non_idempotent_write",
      requires_approval: true,
      status: "awaiting_approval",
      output: null,
      error: null,
      rejection_message: null,
    });
    const encoded = Object.keys(encodeAgentToolCall(oldRecord) as object);
    for (const field of ["auto_approval", "auto_approval_tag", "approval_rule_argument"]) {
      assert.equal(encoded.includes(field), false, field);
    }

    const plain = encodeResolveInterruptInput({ interruptId: "call-1", approved: true, rejectionMessage: null });
    assert.equal("remember_rule_kind" in (plain as object), false);
    assert.equal(decodeResolveInterruptInput(plain).rememberRuleKind, undefined);

    const future = decodeAgentApprovalPolicy({
      version: 2,
      mode: "classifier",
      rules: [],
      next_rule_number: 1,
      new: 1,
    });
    assert.equal(future.version, 2);
  });

  async function waitForInterrupt(client: AgentSessionTestClient, sessionId: string): Promise<AgentSnapshot> {
    return client.waitForAgentSnapshot(
      sessionId,
      (snapshot) => snapshot.pendingInterrupts.length > 0,
      "a pending approval",
    );
  }

  async function autoApprovedPayloads(sessionId: string): Promise<unknown[]> {
    return (await sessions.listAgentEvents(sessionId))
      .filter((event) => event.type === "tool_call_auto_approved")
      .map((event) => JSON.parse(event.payload) as unknown);
  }

  function toolLog(toolName: string, sessionId: string): string[] {
    return new InvocationLog(join(markerDirectory, `${toolName}.log`)).names().filter((line) =>
      line.startsWith(`${sessionId} `),
    );
  }
});

function newSessionId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}
