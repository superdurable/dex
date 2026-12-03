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

import { renderSessionFlowGraph } from "../../src/index.js";
import { AgentSessionTestClient, AgentTestEnvironment, PrivateDexEngine } from "../../src/testing/index.js";
import { createSteeringTestAgentFlow } from "../fixtures/steering-test-agent.js";

const idle = { HasPendingInterrupt: false, HasPendingQuestion: false, HasControllableTurn: false };

interface RenderedAction {
  readonly rpcName: string;
  readonly condition?: unknown;
}

describe("the Attributes that session Action conditions read", () => {
  let engine: PrivateDexEngine;
  let environment: AgentTestEnvironment;
  let flow: ReturnType<typeof createSteeringTestAgentFlow>;
  let sessions: AgentSessionTestClient;

  before(async () => {
    engine = await PrivateDexEngine.start();
    flow = createSteeringTestAgentFlow(mkdtempSync(join(engine.stateDirectory, "markers-")));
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

  async function conditionValues(sessionId: string): Promise<Record<string, boolean | undefined>> {
    const [hasPendingInterrupt, hasPendingQuestion, hasControllableTurn] = await environment.client.getAttributes(
      sessionId,
      flow.hasPendingInterrupt,
      flow.hasPendingQuestion,
      flow.hasControllableTurn,
    );
    return {
      HasPendingInterrupt: hasPendingInterrupt,
      HasPendingQuestion: hasPendingQuestion,
      HasControllableTurn: hasControllableTurn,
    };
  }

  test("each session Action reads the Attribute of its state", () => {
    const graph = JSON.parse(
      renderSessionFlowGraph({ flowType: "SupportAgent", actionPermission: "support-agent.operate" }),
    ) as { v2: { actions: RenderedAction[] } };
    const conditionOf = (key: string) => ({ attributeKey: key, operator: "in", values: [true] });
    assert.deepEqual(
      graph.v2.actions.map((action) => [action.rpcName, action.condition]),
      [
        ["resolve_interrupt", conditionOf("HasPendingInterrupt")],
        ["answer_question", conditionOf("HasPendingQuestion")],
        ["steer_user_message", conditionOf("HasControllableTurn")],
        ["cancel_turn", conditionOf("HasControllableTurn")],
        ["set_approval_policy", undefined],
      ],
    );
  });

  test("the approval conditions hold only while the approval waits", async () => {
    const sessionId = `condition-approval-${randomUUID().slice(0, 8)}`;
    await sessions.startSession(sessionId, "publish launch notes");
    const approval = await sessions.waitForPendingInterrupt(sessionId, "publish_note");
    assert.equal(approval.kind, "tool_approval");
    assert.deepEqual(await conditionValues(sessionId), {
      HasPendingInterrupt: true,
      HasPendingQuestion: false,
      HasControllableTurn: true,
    });

    assert.equal(await sessions.resolveInterrupt(sessionId, approval.interruptId, true), true);
    await sessions.waitForCompletedTurns(sessionId, 1);
    assert.deepEqual(await conditionValues(sessionId), idle);
  });

  test("the question conditions hold only while the question waits", async () => {
    const sessionId = `condition-question-${randomUUID().slice(0, 8)}`;
    await sessions.startSession(sessionId, "ask Which build? | a | b");
    const question = await sessions.waitForPendingInterrupt(sessionId, "ask_user");
    assert.equal(question.kind, "question");
    assert.deepEqual(await conditionValues(sessionId), {
      HasPendingInterrupt: true,
      HasPendingQuestion: true,
      HasControllableTurn: true,
    });

    assert.equal(await sessions.answerQuestion(sessionId, question.interruptId, "a"), true);
    await sessions.waitForCompletedTurns(sessionId, 1);
    assert.deepEqual(await conditionValues(sessionId), idle);
  });

  test("cancel_turn clears every condition", async () => {
    const sessionId = `condition-cancel-${randomUUID().slice(0, 8)}`;
    await sessions.startSession(sessionId, "ask Which build? | a | b");
    await sessions.waitForPendingInterrupt(sessionId, "ask_user");

    assert.equal(await sessions.cancelTurn(sessionId), true);
    await sessions.waitForCompletedTurns(sessionId, 1);
    assert.deepEqual(await conditionValues(sessionId), idle);
    assert.equal(await sessions.cancelTurn(sessionId), false);
  });
});
