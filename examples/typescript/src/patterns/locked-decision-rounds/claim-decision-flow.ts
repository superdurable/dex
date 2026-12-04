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

import {
  Attribute,
  AttributeMap,
  ChannelMap,
  ExecuteFailure,
  StepList,
  StepMovement,
  Timer,
  Wait,
  deadEnd,
  goTo,
  goToMany,
  gracefulComplete,
  jsonCodec,
  rpc,
  stringCodec,
  voidCodec,
  type AttributeLock,
  type AttributeMapLoad,
  type Client,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCInvokeOptions,
  type RPCResult,
  type RetryPolicy,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

/** How long one review round waits for a decision. */
export const REVIEW_ROUND_DEADLINE_MS = 5 * 24 * 60 * 60 * 1000;
/** How many rounds may pass their deadline before the claim is escalated. */
export const MAX_REVIEW_ROUNDS = 2;

/** The window of one round. A missing window reads as closed. */
export const ROUND_WINDOW_OPEN = "open";
export const ROUND_WINDOW_CLOSED = "closed";

/** The outcomes of a submission RPC. Received confirms admission only. */
export const SUBMISSION_RECEIVED = "received";
export const SUBMISSION_ROUND_CLOSED = "closed";

/** The event types of a candidate. */
export const EVENT_WITHDRAWAL = "withdrawal";
export const EVENT_APPROVAL = "approval";
export const EVENT_DENIAL = "denial";

/** A lower rank wins: a withdrawal outranks a reviewer decision. */
const WITHDRAWAL_RANK = 1;
const REVIEWER_DECISION_RANK = 2;

/** The decisions of a round that has no winning event. */
export const DECISION_DEADLINE = "deadline";
export const DECISION_ARBITRATION_FAILED = "arbitration failed";

/** The answers that the senders of candidates receive. */
export const ANSWER_CHOSEN = "chosen";
export const ANSWER_NOT_CHOSEN = "not chosen";
export const ANSWER_ROUND_FAILED = "round failed";

/** A failing locked execute holds the round's locks through its retries, so keep the budget short. */
const ARBITRATION_RETRY: RetryPolicy = {
  initialIntervalMs: 1000,
  maximumAttempts: 3,
  totalDurationMs: 60 * 1000,
};
const ARBITRATION_ATTEMPT_TIMEOUT_MS = 10 * 1000;

/**
 * Starts the review of one insurance claim.
 * failArbitration makes every arbitration attempt of the first round fail, to show the failure route.
 */
export interface ClaimReview {
  readonly claimId: string;
  readonly failArbitration?: boolean;
}

/** Identifies one round. A round ID is unique within one Flow run. */
export interface DecisionRound {
  readonly claimId: string;
  readonly roundNumber: number;
  readonly roundId: string;
  readonly failArbitration?: boolean;
}

/** The claimant's request to withdraw the claim in one round. */
export interface ClaimWithdrawal {
  readonly roundId: string;
  readonly eventId: string;
}

/** A reviewer's approval or denial in one round. */
export interface ReviewerDecision {
  readonly roundId: string;
  readonly eventId: string;
  readonly approved?: boolean;
}

/** Identifies one admitted event within a Flow run. It deduplicates retried submissions. */
export interface CandidateKey {
  readonly roundId: string;
  readonly eventType: string;
  readonly eventId: string;
}

/** Holds everything that decides the outcome of a round. */
export interface RoundCandidate {
  readonly key: CandidateKey;
  readonly payloadRef: string;
  readonly rank: number;
  readonly admissionOrder: number;
}

/** The answer for the sender of one candidate. */
export interface CandidateAnswer {
  readonly key: CandidateKey;
  readonly answer: string;
}

/** The recorded decision of one round and the answer for every candidate. */
export interface RoundOutcome {
  readonly claimId: string;
  readonly roundNumber: number;
  readonly decision: string;
  readonly answers: readonly CandidateAnswer[];
}

const claimReviewCodec = jsonCodec<ClaimReview>({ typeName: "ClaimReview" });
const decisionRoundCodec = jsonCodec<DecisionRound>({ typeName: "DecisionRound" });
const roundOutcomeCodec = jsonCodec<RoundOutcome>({ typeName: "RoundOutcome" });

/** roundWindows and roundCandidates are keyed by round ID. Locking both instances of one round gives the round's locks. */
export const roundWindows = new AttributeMap("roundWindows", stringCodec);
export const roundCandidates = new AttributeMap(
  "roundCandidates",
  jsonCodec<RoundCandidate[]>({ typeName: "RoundCandidates" }),
);
export const roundOutcomes = new AttributeMap("roundOutcomes", roundOutcomeCodec);
/** Tells callers which round to name in a submission. */
export const currentRoundId = new Attribute("currentRoundId", stringCodec);
/** Carries one data-free wake-up per round, keyed by round ID. */
export const roundWakeups = new ChannelMap("roundWakeups", voidCodec);

/** Returns the round ID of a round number. */
export function roundIdOf(roundNumber: number): string {
  return `round-${roundNumber}`;
}

/** Returns the round's locks: its instances of roundWindows and roundCandidates. */
export function roundLocks(roundId: string): AttributeLock[] {
  return [roundWindows.lock(roundId), roundCandidates.lock(roundId)];
}

function roundLoads(roundId: string): AttributeMapLoad[] {
  return [roundWindows.load(roundId), roundCandidates.load(roundId)];
}

/** Returns the options of a submission call: the named round's locks and loads. */
export function roundInvokeOptions(roundId: string, requestId?: string): RPCInvokeOptions {
  return {
    lockAttributeMapInstances: roundLocks(roundId),
    loadAttributeMapInstances: roundLoads(roundId),
    ...(requestId === undefined ? {} : { requestId }),
  };
}

/**
 * Appends one candidate while its round is open, under the round's locks.
 * The answer confirms admission only; the arbitration Step decides the outcome.
 */
export function admitCandidate(
  context: Context,
  key: CandidateKey,
  rank: number,
): RPCResult<string> {
  if (readRoundWindow(context, key.roundId) !== ROUND_WINDOW_OPEN) {
    return { output: SUBMISSION_ROUND_CLOSED };
  }
  const candidates = readRoundCandidates(context, key.roundId);
  if (candidates.some((candidate) => sameKey(candidate.key, key))) {
    // A retried submission adds nothing.
    return { output: SUBMISSION_RECEIVED };
  }
  const admitted = [
    ...candidates,
    { key, payloadRef: key.eventId, rank, admissionOrder: candidates.length + 1 },
  ];
  roundCandidates.set(context, key.roundId, admitted);
  if (admitted.length === 1) {
    // The first candidate wakes the arbitration wait; later admissions only append.
    roundWakeups.publish(context, key.roundId, undefined);
  }
  return { output: SUBMISSION_RECEIVED };
}

function sameKey(left: CandidateKey, right: CandidateKey): boolean {
  return (
    left.roundId === right.roundId &&
    left.eventType === right.eventType &&
    left.eventId === right.eventId
  );
}

/** Returns ROUND_WINDOW_CLOSED for a round that was never opened. */
function readRoundWindow(context: Context, roundId: string): string {
  return roundWindows.get(context, roundId) ?? ROUND_WINDOW_CLOSED;
}

/** Returns no candidates for a round that has none yet. */
function readRoundCandidates(context: Context, roundId: string): RoundCandidate[] {
  return [...(roundCandidates.get(context, roundId) ?? [])];
}

/** Locks and loads the round for execute, and stores its writes before the next Step runs. */
function roundStepOptions(roundId: string): StepOptions {
  return {
    executeLockAttributes: roundLocks(roundId),
    executeLoadAttributeMapInstances: roundLoads(roundId),
    executeDurability: "sync",
  };
}

/** Adds a short retry budget and the failure route to the round's options. */
function arbitrationStepOptions(roundId: string): StepOptions {
  return {
    ...roundStepOptions(roundId),
    executeRetry: ARBITRATION_RETRY,
    executeMethodTimeoutMs: ARBITRATION_ATTEMPT_TIMEOUT_MS,
    executeFailure: ExecuteFailure.proceedTo(RecoverDecisionRound, roundStepOptions(roundId)),
  };
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Starts the claim review with its first decision round."
export class StartClaimReview implements Step<ClaimReview> {
  public readonly inputCodec = claimReviewCodec;

  public getStepType(): string {
    return "StartClaimReview";
  }

  public execute(_context: Context, review: ClaimReview): StepDecision {
    const firstRound: DecisionRound = {
      claimId: review.claimId,
      roundNumber: 1,
      roundId: roundIdOf(1),
      failArbitration: review.failArbitration ?? false,
    };
    return goToMany(
      StepMovement.of(OpenDecisionRound, firstRound, roundStepOptions(firstRound.roundId)),
    );
  }
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Opens the round's window under the round's locks and starts its arbitration wait."
export class OpenDecisionRound implements Step<DecisionRound> {
  public readonly inputCodec = decisionRoundCodec;

  public getStepType(): string {
    return "OpenDecisionRound";
  }

  public execute(context: Context, round: DecisionRound): StepDecision {
    roundWindows.set(context, round.roundId, ROUND_WINDOW_OPEN);
    currentRoundId.set(context, round.roundId);
    return goToMany(
      StepMovement.of(ArbitrateDecisionRound, round, arbitrationStepOptions(round.roundId)),
    );
  }
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Waits for the round's wake-up or deadline, closes the round, and picks the highest-ranked candidate."
export class ArbitrateDecisionRound implements Step<DecisionRound> {
  public readonly inputCodec = decisionRoundCodec;

  public getStepType(): string {
    return "ArbitrateDecisionRound";
  }

  public waitFor(_context: Context, round: DecisionRound): Wait {
    return Wait.anyOf(
      Timer.byDuration(REVIEW_ROUND_DEADLINE_MS),
      roundWakeups.forOne(round.roundId),
    );
  }

  public execute(context: Context, round: DecisionRound): StepDecision {
    if (readRoundWindow(context, round.roundId) !== ROUND_WINDOW_OPEN) {
      return deadEnd();
    }
    // While the Flow is active, a later submission for this round gets SUBMISSION_ROUND_CLOSED.
    roundWindows.set(context, round.roundId, ROUND_WINDOW_CLOSED);
    const outcome = decideRound(round, readRoundCandidates(context, round.roundId));
    roundOutcomes.set(context, round.roundId, outcome);
    // Failing after the staged writes shows that a failed attempt commits none of them.
    if (round.failArbitration) {
      throw new Error("arbitration failed");
    }
    return goTo(AnswerRoundCandidates, outcome);
  }
}

/**
 * Picks the lowest rank; the earlier admission breaks a tie.
 * With no candidate, the decision is the deadline branch.
 */
function decideRound(round: DecisionRound, candidates: RoundCandidate[]): RoundOutcome {
  const outcome = { claimId: round.claimId, roundNumber: round.roundNumber };
  if (candidates.length === 0) {
    return { ...outcome, decision: DECISION_DEADLINE, answers: [] };
  }
  const winner = [...candidates].sort(
    (left, right) => left.rank - right.rank || left.admissionOrder - right.admissionOrder,
  )[0].key;
  return {
    ...outcome,
    decision: winner.eventType,
    answers: candidates.map((candidate) => ({
      key: candidate.key,
      answer: sameKey(candidate.key, winner) ? ANSWER_CHOSEN : ANSWER_NOT_CHOSEN,
    })),
  };
}

// dex:group group-id:recover group-label:"Recover"
// dex:explanation text:"After arbitration exhausts its retries, closes the round and records the failure for every candidate."
export class RecoverDecisionRound implements Step<DecisionRound> {
  public readonly inputCodec = decisionRoundCodec;

  public getStepType(): string {
    return "RecoverDecisionRound";
  }

  public execute(context: Context, round: DecisionRound): StepDecision {
    if (readRoundWindow(context, round.roundId) !== ROUND_WINDOW_OPEN) {
      return deadEnd();
    }
    roundWindows.set(context, round.roundId, ROUND_WINDOW_CLOSED);
    const outcome: RoundOutcome = {
      claimId: round.claimId,
      roundNumber: round.roundNumber,
      decision: DECISION_ARBITRATION_FAILED,
      answers: readRoundCandidates(context, round.roundId).map((candidate) => ({
        key: candidate.key,
        answer: ANSWER_ROUND_FAILED,
      })),
    };
    roundOutcomes.set(context, round.roundId, outcome);
    return goTo(AnswerRoundCandidates, outcome);
  }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Sends every candidate's answer without holding a lock, then routes on the round's decision."
export class AnswerRoundCandidates implements Step<RoundOutcome> {
  public readonly inputCodec = roundOutcomeCodec;

  public getStepType(): string {
    return "AnswerRoundCandidates";
  }

  public execute(_context: Context, outcome: RoundOutcome): StepDecision {
    for (const answer of outcome.answers) {
      sendCandidateAnswer(answer);
    }
    if (outcome.decision === EVENT_APPROVAL) {
      return goTo(PayClaim, outcome);
    }
    if (outcome.decision === EVENT_WITHDRAWAL || outcome.decision === EVENT_DENIAL) {
      return goTo(CloseClaim, outcome);
    }
    if (outcome.decision === DECISION_DEADLINE && outcome.roundNumber < MAX_REVIEW_ROUNDS) {
      const nextRound: DecisionRound = {
        claimId: outcome.claimId,
        roundNumber: outcome.roundNumber + 1,
        roundId: roundIdOf(outcome.roundNumber + 1),
      };
      return goToMany(
        StepMovement.of(OpenDecisionRound, nextRound, roundStepOptions(nextRound.roundId)),
      );
    }
    return goTo(EscalateClaim, outcome);
  }
}

/**
 * Logs in place of a notification. Key a real one by claim ID plus candidate key.
 * A Step retry can send again, so the receiver deduplicates.
 */
function sendCandidateAnswer(answer: CandidateAnswer): void {
  const { roundId, eventType, eventId } = answer.key;
  console.info(`answer claim event: round ${roundId}, ${eventType} ${eventId}: ${answer.answer}`);
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the approved claim."
export class PayClaim implements Step<RoundOutcome> {
  public readonly inputCodec = roundOutcomeCodec;

  public getStepType(): string {
    return "PayClaim";
  }

  public execute(_context: Context, outcome: RoundOutcome): StepDecision {
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the withdrawn or denied claim."
export class CloseClaim implements Step<RoundOutcome> {
  public readonly inputCodec = roundOutcomeCodec;

  public getStepType(): string {
    return "CloseClaim";
  }

  public execute(_context: Context, outcome: RoundOutcome): StepDecision {
    return gracefulComplete(outcome);
  }
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with a claim that no round decided."
export class EscalateClaim implements Step<RoundOutcome> {
  public readonly inputCodec = roundOutcomeCodec;

  public getStepType(): string {
    return "EscalateClaim";
  }

  public execute(_context: Context, outcome: RoundOutcome): StepDecision {
    return gracefulComplete(outcome);
  }
}

/**
 * Decides an insurance claim in review rounds. Within a round, a claimant's
 * withdrawal outranks a reviewer's decision, and the earlier admission breaks a tie.
 */
export class ClaimDecisionFlow implements Flow<ClaimReview> {
  public getFlowType(): string {
    return "ClaimDecisionFlow";
  }

  public getSteps(): StepList<ClaimReview> {
    return StepList.startStep(new StartClaimReview()).otherSteps(
      new OpenDecisionRound(),
      new ArbitrateDecisionRound(),
      new RecoverDecisionRound(),
      new AnswerRoundCandidates(),
      new PayClaim(),
      new CloseClaim(),
      new EscalateClaim(),
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return {
      attributes: [roundWindows, roundCandidates, roundOutcomes, currentRoundId],
      channels: [roundWakeups],
    };
  }

  /**
   * Admits the claimant's withdrawal into the named round.
   * Returns SUBMISSION_ROUND_CLOSED when that round is closed or unknown.
   * Call it only through submitClaimWithdrawalWithRoundLocks, which takes the round's locks.
   */
  @rpc({
    inputCodec: jsonCodec<ClaimWithdrawal>({ typeName: "ClaimWithdrawal" }),
    outputCodec: stringCodec,
  })
  public submitClaimWithdrawal(context: Context, withdrawal: ClaimWithdrawal): RPCResult<string> {
    const key = {
      roundId: withdrawal.roundId,
      eventType: EVENT_WITHDRAWAL,
      eventId: withdrawal.eventId,
    };
    return admitCandidate(context, key, WITHDRAWAL_RANK);
  }

  /**
   * Admits a reviewer's approval or denial into the named round.
   * Returns SUBMISSION_ROUND_CLOSED when that round is closed or unknown.
   * Call it only through submitReviewerDecisionWithRoundLocks, which takes the round's locks.
   */
  @rpc({
    inputCodec: jsonCodec<ReviewerDecision>({ typeName: "ReviewerDecision" }),
    outputCodec: stringCodec,
  })
  public submitReviewerDecision(context: Context, decision: ReviewerDecision): RPCResult<string> {
    const key = {
      roundId: decision.roundId,
      eventType: decision.approved ? EVENT_APPROVAL : EVENT_DENIAL,
      eventId: decision.eventId,
    };
    return admitCandidate(context, key, REVIEWER_DECISION_RANK);
  }

  /** Returns the ID of the latest round, or an empty string before the first opens. */
  @rpc({ outputCodec: stringCodec })
  public getCurrentRoundId(context: Context): RPCResult<string> {
    return { output: currentRoundId.get(context) ?? "" };
  }
}

export const claimDecisionFlow = new ClaimDecisionFlow();

/**
 * Submits a withdrawal to one run under the locks and loads of the round it names.
 * Pass the run ID that startFlow returned, so a late call never reaches a newer run.
 * Resolves to SUBMISSION_RECEIVED, or SUBMISSION_ROUND_CLOSED for a closed or unknown round of an active Flow.
 * A retry with the same request ID resolves to the recorded result while Dex retains that request.
 * A new request to a closed Flow, and an exhausted lock wait, reject with the client error.
 */
export function submitClaimWithdrawalWithRoundLocks(
  client: Client,
  flowId: string,
  runId: string,
  requestId: string,
  withdrawal: ClaimWithdrawal,
): Promise<string> {
  return client.invokeRPCWithOptions(
    claimDecisionFlow.submitClaimWithdrawal,
    flowId,
    withdrawal,
    roundInvokeOptions(withdrawal.roundId, requestId),
    runId,
  );
}

/**
 * Submits a reviewer decision to one run under the locks and loads of the round it names.
 * Resolves and rejects as submitClaimWithdrawalWithRoundLocks does.
 */
export function submitReviewerDecisionWithRoundLocks(
  client: Client,
  flowId: string,
  runId: string,
  requestId: string,
  decision: ReviewerDecision,
): Promise<string> {
  return client.invokeRPCWithOptions(
    claimDecisionFlow.submitReviewerDecision,
    flowId,
    decision,
    roundInvokeOptions(decision.roundId, requestId),
    runId,
  );
}
