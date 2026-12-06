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
  omittedOutputToolResult,
  toolCallCancelledBySteeringResult,
  type AgentMessage,
} from "@superdurable/dex-agents";
import {
  AgentSessionTestClient,
  AgentTestEnvironment,
  FileGate,
  InvocationLog,
  PrivateDexEngine,
} from "@superdurable/dex-agents/testing";

import {
  createScriptedOpenAIAgentFlow,
  profileCardToken,
  redactedProfileResult,
} from "../fixtures/scripted-openai-agent.js";

describe("OpenAI Agents SDK turns that end before their final answer", () => {
  let engine: PrivateDexEngine;
  let environment: AgentTestEnvironment;
  let sessions: AgentSessionTestClient;
  let markerDirectory: string;

  before(async () => {
    engine = await PrivateDexEngine.start();
    markerDirectory = mkdtempSync(join(engine.stateDirectory, "markers-"));
    const flow = createScriptedOpenAIAgentFlow(markerDirectory);
    environment = await AgentTestEnvironment.start({
      serverAddress: engine.serverAddress,
      flows: [flow],
      isWorkerInProcess: true,
    });
    sessions = new AgentSessionTestClient(environment.client, flow);
  });

  after(async () => {
    await environment?.close();
    await engine?.stop();
  });

  test("steering while a write waits for approval stores the turn's items with the steering result", async () => {
    const sessionId = `steer-${randomUUID()}`;
    await sessions.startSession(sessionId, "call get_weather then call send_email");
    await sessions.waitForPendingInterrupt(sessionId, "send_email");

    assert.equal(await sessions.steerUserMessage(sessionId, "history"), true);
    await sessions.waitForCompletedTurns(sessionId, 2);

    const snapshot = await sessions.getAgentSnapshot(sessionId);
    assert.equal(snapshot.state?.lastTurnError, null);
    assert.deepEqual(snapshot.messages.map(describeMessage), [
      "1 turn-1 user call get_weather then call send_email",
      "2 turn-1 assistant function_call get_weather",
      // A filter or guardrail may have hidden even an answered result, so it is omitted.
      `3 turn-1 tool function_call_result get_weather ${omittedOutputToolResult}`,
      "4 turn-1 assistant function_call send_email",
      `5 turn-1 tool function_call_result send_email ${toolCallCancelledBySteeringResult}`,
      "6 turn-2 user history",
      "7 turn-2 assistant history | user: call get_weather then call send_email",
    ]);
    assertEveryCallAnsweredOnce(snapshot.messages);
    assert.deepEqual(JSON.parse(snapshot.messages[4]?.frameworkItem ?? "null"), {
      type: "function_call_result",
      name: "send_email",
      callId: "call_1_send_email",
      status: "completed",
      output: { type: "text", text: toolCallCancelledBySteeringResult },
    });
    assert.deepEqual(toolLog("send_email", sessionId), []);
    // A completed turn whose user rejects with the same text stores the same items, apart from omitted outputs.
    const rejectedSessionId = `rejected-${randomUUID()}`;
    await sessions.startSession(rejectedSessionId, "call get_weather then call send_email");
    const interrupt = await sessions.waitForPendingInterrupt(rejectedSessionId, "send_email");
    assert.equal(
      await sessions.resolveInterrupt(rejectedSessionId, interrupt.interruptId, false, toolCallCancelledBySteeringResult),
      true,
    );
    await sessions.waitForCompletedTurns(rejectedSessionId, 1);
    const rejectedMessages = (await sessions.getAgentSnapshot(rejectedSessionId)).messages;
    assert.deepEqual(
      [1, 3, 4].map((index) => snapshot.messages[index]?.frameworkItem),
      [1, 3, 4].map((index) => rejectedMessages[index]?.frameworkItem),
    );
    const turnEvents = (await sessions.listAgentEvents(sessionId))
      .filter((event) => event.type === "turn_steered")
      .map((event) => JSON.parse(event.payload));
    assert.deepEqual(turnEvents, [{ steered_message_count: 1, message_count: 4 }]);
  });

  test("cancelling a resumed model call stores the call's result without its output", async () => {
    const completedSessionId = `completed-${randomUUID()}`;
    await sessions.startSession(completedSessionId, "call get_weather");
    await sessions.waitForCompletedTurns(completedSessionId, 1);
    const completedMessages = (await sessions.getAgentSnapshot(completedSessionId)).messages;

    const sessionId = `cancel-${randomUUID()}`;
    await sessions.startSession(sessionId, "call get_weather then pause");
    const turnGate = new FileGate(markerDirectory, "turn");
    await turnGate.waitUntilReached();
    assert.equal(await sessions.cancelTurn(sessionId), true);
    await sessions.waitForCompletedTurns(sessionId, 1);

    const snapshot = await sessions.getAgentSnapshot(sessionId);
    assert.equal(snapshot.state?.lastTurnError, null);
    assert.deepEqual(snapshot.messages.map(describeMessage), [
      "1 turn-1 user call get_weather then pause",
      "2 turn-1 assistant function_call get_weather",
      `3 turn-1 tool function_call_result get_weather ${omittedOutputToolResult}`,
    ]);
    // The items match those of the same calls in a completed turn, apart from the output.
    assert.equal(snapshot.messages[1]?.frameworkItem, completedMessages[1]?.frameworkItem);
    assert.deepEqual(JSON.parse(snapshot.messages[2]?.frameworkItem ?? "null"), {
      ...JSON.parse(completedMessages[2]?.frameworkItem ?? "null"),
      output: { type: "text", text: omittedOutputToolResult },
    });
    assert.equal(snapshot.messages.some((message) => message.origin !== undefined), false);
    assert.deepEqual(toolLog("get_weather", sessionId), [`${sessionId} call_1_get_weather attempt 1`]);

    assert.equal(await sessions.sendUserMessage(sessionId, "history"), true);
    await sessions.waitForCompletedTurns(sessionId, 2);
    const nextSnapshot = await sessions.getAgentSnapshot(sessionId);
    assert.equal(nextSnapshot.state?.lastTurnError, null);
    assert.equal(nextSnapshot.messages.at(-1)?.text, "history | user: call get_weather then pause");
    assertEveryCallAnsweredOnce(nextSnapshot.messages);
  });

  test("a cancelled turn omits the output of a tool with output guardrails", async () => {
    const completedSessionId = `guarded-completed-${randomUUID()}`;
    await sessions.startSession(completedSessionId, "call read_profile");
    await sessions.waitForCompletedTurns(completedSessionId, 1);
    // A completed turn's resumed run passes the output through the guardrail.
    const completedMessages = (await sessions.getAgentSnapshot(completedSessionId)).messages;
    assert.equal(completedMessages[2]?.toolOutput, redactedProfileResult);

    const sessionId = `guarded-cancel-${randomUUID()}`;
    // Earlier tests in this file reach the same gate.
    const turnGate = new FileGate(markerDirectory, "turn");
    const arrivalsBefore = turnGate.reachedCount();
    await sessions.startSession(sessionId, "call read_profile then pause");
    await turnGate.waitUntilReached(arrivalsBefore + 1);
    assert.equal(await sessions.cancelTurn(sessionId), true);
    await sessions.waitForCompletedTurns(sessionId, 1);

    const snapshot = await sessions.getAgentSnapshot(sessionId);
    assert.equal(snapshot.state?.lastTurnError, null);
    assert.deepEqual(snapshot.messages.map(describeMessage), [
      "1 turn-1 user call read_profile then pause",
      "2 turn-1 assistant function_call read_profile",
      `3 turn-1 tool function_call_result read_profile ${omittedOutputToolResult}`,
    ]);
    assert.deepEqual(toolLog("read_profile", sessionId), [`${sessionId} call_1_read_profile attempt 1`]);

    assert.equal(await sessions.sendUserMessage(sessionId, "history"), true);
    await sessions.waitForCompletedTurns(sessionId, 2);
    const nextSnapshot = await sessions.getAgentSnapshot(sessionId);
    assert.equal(nextSnapshot.state?.lastTurnError, null);
    assertEveryCallAnsweredOnce(nextSnapshot.messages);
    for (const message of nextSnapshot.messages) {
      assert.equal(message.frameworkItem.includes(profileCardToken), false, message.frameworkItem);
    }
  });

  test("a failed call of a tool with output guardrails keeps its failure text in a cancelled turn", async () => {
    const sessionId = `guarded-failed-${randomUUID()}`;
    const turnGate = new FileGate(markerDirectory, "turn");
    const arrivalsBefore = turnGate.reachedCount();
    await sessions.startSession(sessionId, "call read_archived_profile then pause");
    await turnGate.waitUntilReached(arrivalsBefore + 1);
    assert.equal(await sessions.cancelTurn(sessionId), true);
    await sessions.waitForCompletedTurns(sessionId, 1);

    const messages = (await sessions.getAgentSnapshot(sessionId)).messages;
    assert.deepEqual(messages.map(describeMessage), [
      "1 turn-1 user call read_archived_profile then pause",
      "2 turn-1 assistant function_call read_archived_profile",
      "3 turn-1 tool function_call_result read_archived_profile The tool call failed: the profile is archived",
    ]);
    // The stored item is the next model call's input for this call.
    assert.deepEqual(JSON.parse(messages[2]?.frameworkItem ?? "null"), {
      type: "function_call_result",
      name: "read_archived_profile",
      callId: "call_1_read_archived_profile",
      status: "completed",
      output: { type: "text", text: "The tool call failed: the profile is archived" },
    });
    assert.equal(await sessions.sendUserMessage(sessionId, "history"), true);
    const state = await sessions.waitForCompletedTurns(sessionId, 2);
    assert.equal(state.lastTurnError, null);
  });

  test("a failed call of a cancelled turn stores the failure as a completed turn does", async () => {
    const completedSessionId = `failed-completed-${randomUUID()}`;
    await sessions.startSession(completedSessionId, "call delete_account");
    const completedInterrupt = await sessions.waitForPendingInterrupt(completedSessionId, "delete_account");
    assert.equal(await sessions.resolveInterrupt(completedSessionId, completedInterrupt.interruptId, true), true);
    await sessions.waitForCompletedTurns(completedSessionId, 1);
    const completedMessages = (await sessions.getAgentSnapshot(completedSessionId)).messages;

    const sessionId = `failed-cancel-${randomUUID()}`;
    await sessions.startSession(sessionId, "call delete_account then call send_email");
    const interrupt = await sessions.waitForPendingInterrupt(sessionId, "delete_account");
    assert.equal(await sessions.resolveInterrupt(sessionId, interrupt.interruptId, true), true);
    await sessions.waitForPendingInterrupt(sessionId, "send_email");
    assert.equal(await sessions.cancelTurn(sessionId), true);
    await sessions.waitForCompletedTurns(sessionId, 1);

    const messages = (await sessions.getAgentSnapshot(sessionId)).messages;
    assert.equal(messages[2]?.toolOutput, "The tool call failed: account deletion is disabled");
    assert.equal(messages[2]?.frameworkItem, completedMessages[2]?.frameworkItem);
    assertEveryCallAnsweredOnce(messages);
  });

  function toolLog(toolName: string, sessionId: string): string[] {
    return new InvocationLog(join(markerDirectory, `${toolName}.log`))
      .names()
      .filter((line) => line.startsWith(`${sessionId} `));
  }
});

function assertEveryCallAnsweredOnce(messages: readonly AgentMessage[]): void {
  const callIds = messages.filter((message) => message.role === "assistant" && message.toolCallId !== null);
  const resultIds = messages.filter((message) => message.role === "tool");
  assert.deepEqual(
    callIds.map((message) => message.toolCallId).sort(),
    resultIds.map((message) => message.toolCallId).sort(),
  );
  assert.equal(new Set(callIds.map((message) => message.toolCallId)).size, callIds.length);
}

function describeMessage(message: AgentMessage): string {
  const item = JSON.parse(message.frameworkItem) as { type?: string };
  const detail =
    message.text ??
    [item.type, message.toolName, message.toolOutput].filter((part) => part !== null && part !== undefined).join(" ");
  return `${message.sequence} ${message.turnId} ${message.role} ${detail}`;
}
