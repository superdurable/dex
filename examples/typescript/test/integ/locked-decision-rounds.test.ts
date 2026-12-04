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
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  FlowNotActiveOrNotFoundError,
  RpcLockConflictError,
  StepExecutionId,
  TimerId,
  jsonCodec,
  type FlowResult,
  type RPCResult,
  type Context,
} from "@superdurable/dex";

import {
  ANSWER_CHOSEN,
  ANSWER_NOT_CHOSEN,
  ANSWER_ROUND_FAILED,
  DECISION_ARBITRATION_FAILED,
  DECISION_DEADLINE,
  EVENT_APPROVAL,
  EVENT_DENIAL,
  EVENT_WITHDRAWAL,
  SUBMISSION_RECEIVED,
  ROUND_WINDOW_CLOSED,
  SUBMISSION_ROUND_CLOSED,
  claimDecisionFlow,
  roundIdOf,
  roundInvokeOptions,
  roundOutcomes,
  roundWindows,
  submitClaimWithdrawalWithRoundLocks,
  submitReviewerDecisionWithRoundLocks,
  type CandidateAnswer,
  type ClaimReview,
  type ClaimWithdrawal,
  type ReviewerDecision,
  type RoundOutcome,
} from "../../src/patterns/locked-decision-rounds/claim-decision-flow.js";
import { claimDecisionProbeFlow, holdNextClaimWithdrawal } from "./claim-decision-probe-flow.js";
import {
  acquireIntegEnvironment,
  awaitCondition,
  releaseIntegEnvironment,
  type IntegEnvironment,
} from "./environment.js";

const WAIT_TIMEOUT_MS = 45_000;
const FIRST_ROUND = roundIdOf(1);
const roundOutcomeCodec = jsonCodec<RoundOutcome>({ typeName: "RoundOutcome" });

let environment: IntegEnvironment;

test.before(async () => {
  environment = await acquireIntegEnvironment();
});

test.after(async () => {
  await releaseIntegEnvironment();
});

async function startClaimReview(
  flow: typeof claimDecisionFlow | typeof claimDecisionProbeFlow,
  prefix: string,
  review: ClaimReview,
): Promise<{ flowId: string; runId: string }> {
  const flowId = environment.newFlowId(prefix);
  const runId = await environment.client.startFlow(flow, flowId, review, environment.startOptions());
  await waitForOpenRound(flowId, 1);
  return { flowId, runId };
}

async function waitForOpenRound(flowId: string, roundNumber: number): Promise<void> {
  await environment.client.waitForStepCompletion(
    flowId,
    StepExecutionId.of("OpenDecisionRound", roundNumber),
    { requestTimeoutMs: WAIT_TIMEOUT_MS },
  );
}

/** Rejects when the call takes longer than WAIT_TIMEOUT_MS, naming the Flow and round. */
async function withinWaitTimeout<Output>(
  flowId: string,
  roundId: string,
  call: Promise<Output>,
): Promise<Output> {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      call,
      delay(WAIT_TIMEOUT_MS, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`Flow ${flowId} ${roundId}: no answer within ${WAIT_TIMEOUT_MS} ms`);
      }),
    ]);
  } finally {
    timeout.abort();
  }
}

/** Retries lock conflicts, and fails when the calls take longer than WAIT_TIMEOUT_MS. */
function retryLockConflicts<Output>(
  flowId: string,
  roundId: string,
  call: () => Promise<Output>,
): Promise<Output> {
  const retryUntilAnswered = async (): Promise<Output> => {
    for (;;) {
      try {
        return await call();
      } catch (error) {
        if (!(error instanceof RpcLockConflictError)) {
          throw error;
        }
        await delay(50);
      }
    }
  };
  return withinWaitTimeout(flowId, roundId, retryUntilAnswered());
}

/** Calls a probe submission RPC with the round's locks and retries lock conflicts. */
async function submitToRound<Input, Output>(
  rpcMethod: (context: Context, input: Input) => RPCResult<Output> | Promise<RPCResult<Output>>,
  flowId: string,
  roundId: string,
  input: Input,
): Promise<Output> {
  return retryLockConflicts(flowId, roundId, () =>
    environment.client.invokeRPCWithOptions(rpcMethod, flowId, input, roundInvokeOptions(roundId)),
  );
}

function submitReviewerDecision(
  flowId: string,
  runId: string,
  requestId: string,
  decision: ReviewerDecision,
): Promise<string> {
  return retryLockConflicts(flowId, decision.roundId, () =>
    submitReviewerDecisionWithRoundLocks(environment.client, flowId, runId, requestId, decision),
  );
}

function submitClaimWithdrawal(
  flowId: string,
  runId: string,
  requestId: string,
  withdrawal: ClaimWithdrawal,
): Promise<string> {
  return retryLockConflicts(flowId, withdrawal.roundId, () =>
    submitClaimWithdrawalWithRoundLocks(environment.client, flowId, runId, requestId, withdrawal),
  );
}

/** Reads one round's window and outcome directly from the Flow. */
async function readRoundRecord(
  flowId: string,
  roundId: string,
): Promise<[string | undefined, RoundOutcome | undefined]> {
  const [window, outcome] = await environment.client.getAttributes(
    flowId,
    roundWindows.instance(roundId),
    roundOutcomes.instance(roundId),
  );
  return [window, outcome];
}

/** Retries until the deadline Timer of one ArbitrateDecisionRound execution is registered. */
async function skipRoundDeadline(flowId: string, roundNumber: number): Promise<void> {
  await awaitCondition(
    async () => {
      try {
        await environment.client.skipTimer(
          flowId,
          StepExecutionId.of("ArbitrateDecisionRound", roundNumber),
          TimerId.byConditionIndex(0),
        );
        return true;
      } catch {
        return false;
      }
    },
    (isSkipped) => isSkipped,
    WAIT_TIMEOUT_MS,
    `the round ${roundNumber} deadline Timer of ${flowId} was never skipped`,
  );
}

/** Waits for the Flow and returns the outcome of its only completion Step. */
async function claimOutcome(flowId: string, stepType: string): Promise<RoundOutcome> {
  const result: FlowResult = await environment.client.waitForFlow(flowId, WAIT_TIMEOUT_MS);
  assert.equal(result.status, "completed", `${flowId}: ${result.errorMessage ?? ""}`);
  assert.deepEqual(
    result.completions.map((completion) => completion.stepType),
    [stepType],
  );
  return result.completions[0]!.decode(roundOutcomeCodec);
}

function answer(eventType: string, eventId: string, text: string): CandidateAnswer {
  return { key: { roundId: FIRST_ROUND, eventType, eventId }, answer: text };
}

test("locked decision rounds approve the admitted decision", async () => {
  const flow = claimDecisionFlow;
  const { flowId, runId } = await startClaimReview(flow, "pattern-locked-rounds-approve", {
    claimId: "claim-1",
  });
  const roundId = await environment.client.invokeRPC(flow.getCurrentRoundId, flowId);
  assert.equal(roundId, FIRST_ROUND);

  const outcome = await submitReviewerDecision(flowId, runId, "review-1-submit", {
    roundId,
    eventId: "review-1",
    approved: true,
  });
  assert.equal(outcome, SUBMISSION_RECEIVED);

  const claim = await claimOutcome(flowId, "PayClaim");
  assert.equal(claim.decision, EVENT_APPROVAL);
  assert.deepEqual(claim.answers, [answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)]);
});

test("locked decision rounds answer closed for an unknown round", async () => {
  const { flowId, runId } = await startClaimReview(claimDecisionFlow, "pattern-locked-rounds-unknown", {
    claimId: "claim-7",
  });
  // A submission that names a round other than the open one is never received.
  const wrong = await submitClaimWithdrawal(flowId, runId, "withdraw-wrong-submit", {
    roundId: roundIdOf(9),
    eventId: "withdraw-wrong",
  });
  assert.equal(wrong, SUBMISSION_ROUND_CLOSED);

  const approval = { roundId: FIRST_ROUND, eventId: "review-1", approved: true };
  assert.equal(
    await submitReviewerDecision(flowId, runId, "review-1-submit", approval),
    SUBMISSION_RECEIVED,
  );
  const claim = await claimOutcome(flowId, "PayClaim");
  assert.deepEqual(claim.answers, [answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)]);
});

test("locked decision rounds return the recorded result to a same-ID retry", async () => {
  const { flowId, runId } = await startClaimReview(claimDecisionFlow, "pattern-locked-rounds-retry", {
    claimId: "claim-8",
  });
  const approval = { roundId: FIRST_ROUND, eventId: "review-1", approved: true };
  assert.equal(
    await submitReviewerDecision(flowId, runId, "review-1-submit", approval),
    SUBMISSION_RECEIVED,
  );
  const claim = await claimOutcome(flowId, "PayClaim");

  // The round is closed now, yet the same-run retry returns the recorded result and adds nothing.
  assert.equal(
    await submitReviewerDecision(flowId, runId, "review-1-submit", approval),
    SUBMISSION_RECEIVED,
  );
  const [window, recorded] = await readRoundRecord(flowId, FIRST_ROUND);
  assert.equal(window, ROUND_WINDOW_CLOSED);
  assert.deepEqual(recorded, claim);
  assert.equal(claim.answers.length, 1);
});

test("locked decision rounds reject a new submission after the Flow closed", async () => {
  const { flowId, runId } = await startClaimReview(claimDecisionFlow, "pattern-locked-rounds-closed-flow", {
    claimId: "claim-9",
  });
  const approval = { roundId: FIRST_ROUND, eventId: "review-1", approved: true };
  assert.equal(
    await submitReviewerDecision(flowId, runId, "review-1-submit", approval),
    SUBMISSION_RECEIVED,
  );
  await claimOutcome(flowId, "PayClaim");

  // Dex rejects a new request before the handler runs, so the caller gets an error, not "closed".
  const late = submitClaimWithdrawalWithRoundLocks(environment.client, flowId, runId, "withdraw-late-submit", {
    roundId: FIRST_ROUND,
    eventId: "withdraw-late",
  });
  await assert.rejects(withinWaitTimeout(flowId, FIRST_ROUND, late), FlowNotActiveOrNotFoundError);
});

test("locked decision rounds rank a withdrawal over decisions", async () => {
  const flow = claimDecisionProbeFlow;
  const { flowId } = await startClaimReview(flow, "pattern-locked-rounds-rank", { claimId: "claim-2" });
  const approval = { roundId: FIRST_ROUND, eventId: "review-1", approved: true };
  const outcomes = await submitToRound(flow.submitProbeClaimEvents, flowId, FIRST_ROUND, [
    { decision: approval },
    { decision: approval },
    { decision: { roundId: FIRST_ROUND, eventId: "review-2" } },
    { withdrawal: { roundId: FIRST_ROUND, eventId: "withdraw-1" } },
  ]);
  assert.deepEqual(outcomes, Array(4).fill(SUBMISSION_RECEIVED));

  const claim = await claimOutcome(flowId, "CloseClaim");
  assert.equal(claim.decision, EVENT_WITHDRAWAL);
  // The retried approval added no second candidate.
  assert.deepEqual(claim.answers, [
    answer(EVENT_APPROVAL, "review-1", ANSWER_NOT_CHOSEN),
    answer(EVENT_DENIAL, "review-2", ANSWER_NOT_CHOSEN),
    answer(EVENT_WITHDRAWAL, "withdraw-1", ANSWER_CHOSEN),
  ]);
});

test("locked decision rounds break a tie by admission order", async () => {
  const flow = claimDecisionProbeFlow;
  const { flowId } = await startClaimReview(flow, "pattern-locked-rounds-tie", { claimId: "claim-3" });
  const outcomes = await submitToRound(flow.submitProbeClaimEvents, flowId, FIRST_ROUND, [
    { decision: { roundId: FIRST_ROUND, eventId: "review-1" } },
    { decision: { roundId: FIRST_ROUND, eventId: "review-2", approved: true } },
  ]);
  assert.deepEqual(outcomes, Array(2).fill(SUBMISSION_RECEIVED));

  const claim = await claimOutcome(flowId, "CloseClaim");
  assert.equal(claim.decision, EVENT_DENIAL);
  assert.deepEqual(claim.answers, [
    answer(EVENT_DENIAL, "review-1", ANSWER_CHOSEN),
    answer(EVENT_APPROVAL, "review-2", ANSWER_NOT_CHOSEN),
  ]);
});

test("locked decision rounds reject a late submission for a closed round", async () => {
  const flow = claimDecisionFlow;
  const { flowId, runId } = await startClaimReview(flow, "pattern-locked-rounds-deadline", {
    claimId: "claim-4",
  });
  await skipRoundDeadline(flowId, 1);
  await waitForOpenRound(flowId, 2);
  assert.equal(await environment.client.invokeRPC(flow.getCurrentRoundId, flowId), roundIdOf(2));

  // A late submission for the first round never reaches the second.
  const late = await submitClaimWithdrawal(flowId, runId, "withdraw-late-submit", {
    roundId: FIRST_ROUND,
    eventId: "withdraw-late",
  });
  assert.equal(late, SUBMISSION_ROUND_CLOSED);

  await skipRoundDeadline(flowId, 2);
  const claim = await claimOutcome(flowId, "EscalateClaim");
  assert.equal(claim.decision, DECISION_DEADLINE);
  assert.equal(claim.roundNumber, 2);
  assert.deepEqual(claim.answers, []);
});

test("locked decision rounds keep a candidate admitted after the Timer fired eligible", async () => {
  const held = holdNextClaimWithdrawal();
  const flow = claimDecisionProbeFlow;
  const { flowId } = await startClaimReview(flow, "pattern-locked-rounds-late", { claimId: "claim-5" });
  const heldWithdrawal = submitToRound(flow.submitClaimWithdrawalWhenReleased, flowId, FIRST_ROUND, {
    roundId: FIRST_ROUND,
    eventId: "withdraw-1",
  });
  try {
    const enteredTimeout = new AbortController();
    try {
      await Promise.race([
        held.entered,
        delay(WAIT_TIMEOUT_MS, undefined, { signal: enteredTimeout.signal }).then(() => {
          throw new Error(`${flowId}: the held withdrawal RPC never ran`);
        }),
      ]);
    } finally {
      enteredTimeout.abort();
    }
    // The Timer wins while the RPC holds the round's locks, so execute waits for the RPC.
    await skipRoundDeadline(flowId, 1);
    await awaitCondition(
      () => environment.client.getFlowState(flowId),
      (state) =>
        state.activeStepExecutions.some(
          (execution) =>
            execution.stepType === "ArbitrateDecisionRound" &&
            execution.invocation?.method === "execute" &&
            execution.invocation.pendingReason === "waitingForLocks",
        ),
      WAIT_TIMEOUT_MS,
      `${flowId}: ArbitrateDecisionRound execute never waited for the round's locks`,
    );
  } finally {
    held.release();
  }
  assert.equal(await heldWithdrawal, SUBMISSION_RECEIVED);

  const claim = await claimOutcome(flowId, "CloseClaim");
  assert.equal(claim.decision, EVENT_WITHDRAWAL);
  assert.equal(claim.roundNumber, 1);
});

test("locked decision rounds close the round on the failure route", async () => {
  const flow = claimDecisionFlow;
  const { flowId, runId } = await startClaimReview(flow, "pattern-locked-rounds-failure", {
    claimId: "claim-6",
    failArbitration: true,
  });
  const outcome = await submitReviewerDecision(flowId, runId, "review-1-submit", {
    roundId: FIRST_ROUND,
    eventId: "review-1",
    approved: true,
  });
  assert.equal(outcome, SUBMISSION_RECEIVED);

  const claim = await claimOutcome(flowId, "EscalateClaim");
  assert.equal(claim.decision, DECISION_ARBITRATION_FAILED);
  assert.deepEqual(claim.answers, [answer(EVENT_APPROVAL, "review-1", ANSWER_ROUND_FAILED)]);
  // The failed attempts staged a closed window and an approval; recovery found the window open.
  const [window, recorded] = await readRoundRecord(flowId, FIRST_ROUND);
  assert.equal(window, ROUND_WINDOW_CLOSED);
  assert.deepEqual(recorded, claim);
});
