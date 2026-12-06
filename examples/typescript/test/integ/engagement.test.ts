/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AttributeMatch, StepExecutionId, TimerId, stringCodec } from "@superdurable/dex";

import { Status } from "../../src/products/engagement/models.js";

import {
  acquireIntegEnvironment,
  awaitCondition,
  releaseIntegEnvironment,
} from "./environment.js";

test.before(async () => {
  await acquireIntegEnvironment();
});

test.after(async () => {
  await releaseIntegEnvironment();
});

test("engagementStartChannelRpcAndStatus", async () => {
  const environment = await acquireIntegEnvironment();
  const flow = environment.engagementFlow;
  const flowId = environment.newFlowId("engagement");
  const runId = await environment.client.startFlow(
    flow,
    flowId,
    {
      employerId: "employer-ci",
      jobSeekerId: "job-seeker-ci",
      notes: "created",
    },
    environment.startOptions(),
  );
  assert.ok(runId.length > 0);

  await environment.client.waitForAttributeMatch(
    flowId,
    flow.employerId,
    AttributeMatch.equalTo("employer-ci"),
    { requestTimeoutMs: 20_000 },
  );

  const description = await environment.client.invokeRPC(flow.describe, flowId);
  assert.equal((description as { currentStatus: string }).currentStatus, "Initiated");

  await environment.client.invokeRPC(flow.optOut, flowId);
  await awaitCondition(
    () => environment.client.invokeRPC(flow.describe, flowId),
    (current) => current.notes.includes("user opted out of reminders"),
    20_000,
    "engagement reminder did not stop",
  );
  const declined = await environment.client.invokeRPC(
    flow.decline,
    flowId,
    "declined in integration test",
  );
  assert.equal(declined, "Declined");

  await awaitCondition(
    () => environment.client.invokeRPC(flow.describe, flowId),
    (current) => current.currentStatus === "Declined",
    20_000,
    "engagement status did not become declined",
  );

  const accepted = await environment.client.invokeRPC(
    flow.accept,
    flowId,
    "accepted in integration test",
  );
  assert.equal(accepted, "Accepted");

  const acceptedDescription = await environment.client.invokeRPC(flow.describe, flowId);
  assert.equal(acceptedDescription.currentStatus, "Accepted");

  const output = await environment.client.waitForFlow(flowId, 45_000).then((result) =>
    result.singleOutput(stringCodec),
  );
  assert.equal(output, "done");
});

test("engagementTimeoutStopsReminders", (context) => assertEngagementTimeout(context, Status.TIMED_OUT));
test("engagementTimeoutPreservesDeclinedStatus", (context) => assertEngagementTimeout(context, Status.DECLINED));

async function assertEngagementTimeout(context: TestContext, expectedStatus: Status): Promise<void> {
  const environment = await acquireIntegEnvironment();
  const { client, engagementFlow: flow } = environment;
  const flowId = environment.newFlowId("engagement-timeout");
  const email = context.mock.method(flow.service, "sendEmail");
  const countReminders = () => email.mock.calls.filter(
    ({ arguments: [recipient, subject] }) => recipient === flowId && subject === "Reminder: please respond",
  ).length;

  await client.startFlow(
    flow,
    flowId,
    { employerId: "timeout-employer", jobSeekerId: flowId, notes: "" },
    environment.startOptions(),
  );
  await client.waitForStepCompletion(flowId, StepExecutionId.of("Reminder"), { requestTimeoutMs: 20_000 });
  assert.equal(countReminders(), 1);

  if (expectedStatus === Status.DECLINED) {
    assert.equal(await client.invokeRPC(flow.decline, flowId, "declined in integration test"), Status.DECLINED);
  }

  await awaitCondition(
    async () => {
      try {
        await client.skipTimer(flowId, StepExecutionId.of("ProcessTimeout"), TimerId.byConditionIndex(0));
        return true;
      } catch {
        return false;
      }
    },
    (skipped) => skipped,
    10_000,
    "engagement deadline timer was not skipped",
  );
  const result = await client.waitForFlow(flowId, 15_000);
  assert.equal(result.singleOutput(stringCodec), "timeout");
  assert.equal((await client.invokeRPC(flow.describe, flowId)).currentStatus, expectedStatus);
  assert.equal(countReminders(), 1);
}
