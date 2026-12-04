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

package io.superdurable.dex.patterns.lockeddecisionrounds;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.AttributeLock;
import io.superdurable.dex.AttributeMap;
import io.superdurable.dex.ChannelMap;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCInvokeOptions;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Timer;
import io.superdurable.dex.Wait;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;

/**
 * Decides an insurance claim in review rounds. Within a round, a claimant's withdrawal outranks a
 * reviewer's decision, and the earlier admission breaks a tie.
 */
@Component
public class ClaimDecisionFlow implements Flow<ClaimDecisionFlow.ClaimReview> {
    private static final Logger LOGGER = LoggerFactory.getLogger(ClaimDecisionFlow.class);

    /** How long one review round waits for a decision. */
    public static final Duration REVIEW_ROUND_DEADLINE = Duration.ofDays(5);
    /** How many rounds may pass their deadline before the claim is escalated. */
    public static final int MAX_REVIEW_ROUNDS = 2;

    /** The window of one round. A missing window reads as closed. */
    public static final String ROUND_WINDOW_OPEN = "open";
    public static final String ROUND_WINDOW_CLOSED = "closed";

    /** The outcomes of a submission RPC. Received confirms admission only. */
    public static final String SUBMISSION_RECEIVED = "received";
    public static final String SUBMISSION_ROUND_CLOSED = "closed";

    /** The event types of a candidate. */
    public static final String EVENT_WITHDRAWAL = "withdrawal";
    public static final String EVENT_APPROVAL = "approval";
    public static final String EVENT_DENIAL = "denial";

    /** A lower rank wins: a withdrawal outranks a reviewer decision. */
    private static final int WITHDRAWAL_RANK = 1;
    private static final int REVIEWER_DECISION_RANK = 2;

    /** The decisions of a round that has no winning event. */
    public static final String DECISION_DEADLINE = "deadline";
    public static final String DECISION_ARBITRATION_FAILED = "arbitration failed";

    /** The answers that the senders of candidates receive. */
    public static final String ANSWER_CHOSEN = "chosen";
    public static final String ANSWER_NOT_CHOSEN = "not chosen";
    public static final String ANSWER_ROUND_FAILED = "round failed";

    // A failing locked execute holds the round's locks through its retries, so keep the budget short.
    private static final RetryPolicy ARBITRATION_RETRY = RetryPolicy.newBuilder()
            .initialInterval(Duration.ofSeconds(1))
            .maximumAttempts(3)
            .totalDuration(Duration.ofMinutes(1))
            .build();
    private static final Duration ARBITRATION_ATTEMPT_TIMEOUT = Duration.ofSeconds(10);

    /**
     * Starts the review of one insurance claim. failArbitration makes every arbitration attempt of
     * the first round fail, to show the failure route.
     */
    public record ClaimReview(String claimId, boolean failArbitration) {
    }

    /** Identifies one round. A round ID is unique within one Flow run. */
    public record DecisionRound(
            String claimId, int roundNumber, String roundId, boolean failArbitration) {
    }

    /** The claimant's request to withdraw the claim in one round. */
    public record ClaimWithdrawal(String roundId, String eventId) {
    }

    /** A reviewer's approval or denial in one round. */
    public record ReviewerDecision(String roundId, String eventId, boolean approved) {
    }

    /** Identifies one admitted event within a Flow run. It deduplicates retried submissions. */
    public record CandidateKey(String roundId, String eventType, String eventId) {
    }

    /** Holds everything that decides the outcome of a round. */
    public record RoundCandidate(
            CandidateKey key, String payloadRef, int rank, int admissionOrder) {
    }

    /** The answer for the sender of one candidate. */
    public record CandidateAnswer(CandidateKey key, String answer) {
    }

    /** The recorded decision of one round and the answer for every candidate. */
    public record RoundOutcome(
            String claimId, int roundNumber, String decision, List<CandidateAnswer> answers) {
    }

    /** Keyed by round ID. Locking both instances of one round gives the round's locks. */
    public static final AttributeMap<String> roundWindows =
            AttributeMap.define("roundWindows", String.class);
    public static final AttributeMap<RoundCandidate[]> roundCandidates =
            AttributeMap.define("roundCandidates", RoundCandidate[].class);
    public static final AttributeMap<RoundOutcome> roundOutcomes =
            AttributeMap.define("roundOutcomes", RoundOutcome.class);
    /** Tells callers which round to name in a submission. */
    public static final Attribute<String> currentRoundId =
            Attribute.define("currentRoundId", String.class);
    /** Carries one data-free wake-up per round, keyed by round ID. */
    public static final ChannelMap<Void> roundWakeups =
            ChannelMap.define("roundWakeups", Void.class);

    @Override
    public StepList<ClaimReview> getSteps() {
        return StepList.startStep(new StartClaimReview()).otherSteps(
                new OpenDecisionRound(),
                new ArbitrateDecisionRound(),
                new RecoverDecisionRound(),
                new AnswerRoundCandidates(),
                new PayClaim(),
                new CloseClaim(),
                new EscalateClaim());
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(
                roundWindows, roundCandidates, roundOutcomes, currentRoundId, roundWakeups);
    }

    /**
     * Admits the claimant's withdrawal into the named round. Call it only through
     * {@link #submitClaimWithdrawalWithRoundLocks}, which takes the round's locks.
     *
     * @return {@link #SUBMISSION_ROUND_CLOSED} when that round is closed or unknown
     */
    @RPC
    public RPCResult<String> submitClaimWithdrawal(
            final Context context, final ClaimWithdrawal withdrawal) {
        return RPCResult.of(admitClaimWithdrawal(context, withdrawal));
    }

    /** Admits a withdrawal under the round's locks and returns the submission outcome. */
    public static String admitClaimWithdrawal(
            final Context context, final ClaimWithdrawal withdrawal) {
        final CandidateKey key =
                new CandidateKey(withdrawal.roundId(), EVENT_WITHDRAWAL, withdrawal.eventId());
        return admitCandidate(context, key, WITHDRAWAL_RANK);
    }

    /**
     * Admits a reviewer's approval or denial into the named round. Call it only through
     * {@link #submitReviewerDecisionWithRoundLocks}, which takes the round's locks.
     *
     * @return {@link #SUBMISSION_ROUND_CLOSED} when that round is closed or unknown
     */
    @RPC
    public RPCResult<String> submitReviewerDecision(
            final Context context, final ReviewerDecision decision) {
        return RPCResult.of(admitReviewerDecision(context, decision));
    }

    /** Admits a reviewer decision under the round's locks and returns the submission outcome. */
    public static String admitReviewerDecision(
            final Context context, final ReviewerDecision decision) {
        final String eventType = decision.approved() ? EVENT_APPROVAL : EVENT_DENIAL;
        final CandidateKey key =
                new CandidateKey(decision.roundId(), eventType, decision.eventId());
        return admitCandidate(context, key, REVIEWER_DECISION_RANK);
    }

    /** Returns the ID of the latest round, or an empty string before the first opens. */
    @RPC
    public RPCResult<String> getCurrentRoundId(final Context context) {
        final String roundId = currentRoundId.get(context);
        return RPCResult.of(roundId == null ? "" : roundId);
    }

    /**
     * Submits a withdrawal to one run under the locks and loads of the round it names.
     *
     * <p>Pass the run ID that startFlow returned, so a late call never reaches a newer run. A new
     * request to a closed Flow, and an exhausted lock wait, throw the client exception. This Java
     * SDK release cannot supply a caller-chosen request ID. It sends a fresh request ID on each
     * call, so a retry is a new request.
     *
     * @return {@link #SUBMISSION_RECEIVED}, or {@link #SUBMISSION_ROUND_CLOSED} for a closed or
     *     unknown round of an active Flow
     */
    public static String submitClaimWithdrawalWithRoundLocks(
            final Client client,
            final String flowId,
            final String runId,
            final ClaimWithdrawal withdrawal) {
        final ClaimDecisionFlow stub = client.newRpcStub(ClaimDecisionFlow.class, flowId, runId);
        return client.invokeRPC(
                stub::submitClaimWithdrawal, withdrawal, roundInvokeOptions(withdrawal.roundId()));
    }

    /**
     * Submits a reviewer decision to one run under the locks and loads of the round it names.
     *
     * @return the outcomes of {@link #submitClaimWithdrawalWithRoundLocks}
     */
    public static String submitReviewerDecisionWithRoundLocks(
            final Client client,
            final String flowId,
            final String runId,
            final ReviewerDecision decision) {
        final ClaimDecisionFlow stub = client.newRpcStub(ClaimDecisionFlow.class, flowId, runId);
        return client.invokeRPC(
                stub::submitReviewerDecision, decision, roundInvokeOptions(decision.roundId()));
    }

    /** Returns the round ID of a round number. */
    public static String roundIdOf(final int roundNumber) {
        return "round-" + roundNumber;
    }

    /** Returns the options of a submission call: the named round's locks and loads. */
    public static RPCInvokeOptions roundInvokeOptions(final String roundId) {
        return RPCInvokeOptions.newBuilder()
                .addLockAttributeMapInstance(roundWindows, roundId)
                .addLockAttributeMapInstance(roundCandidates, roundId)
                .addLoadAttributeMapInstance(roundWindows, roundId)
                .addLoadAttributeMapInstance(roundCandidates, roundId)
                .build();
    }

    /**
     * Appends one candidate while its round is open, under the round's locks. The answer confirms
     * admission only; the arbitration Step decides the outcome.
     */
    private static String admitCandidate(
            final Context context, final CandidateKey key, final int rank) {
        if (!ROUND_WINDOW_OPEN.equals(readRoundWindow(context, key.roundId()))) {
            return SUBMISSION_ROUND_CLOSED;
        }
        final List<RoundCandidate> candidates = readRoundCandidates(context, key.roundId());
        if (candidates.stream().anyMatch(candidate -> candidate.key().equals(key))) {
            // A retried submission adds nothing.
            return SUBMISSION_RECEIVED;
        }
        candidates.add(new RoundCandidate(key, key.eventId(), rank, candidates.size() + 1));
        roundCandidates.set(context, key.roundId(), candidates.toArray(RoundCandidate[]::new));
        if (candidates.size() == 1) {
            // The first candidate wakes the arbitration wait; later admissions only append.
            roundWakeups.publish(context, key.roundId(), null);
        }
        return SUBMISSION_RECEIVED;
    }

    /** Returns {@link #ROUND_WINDOW_CLOSED} for a round that was never opened. */
    private static String readRoundWindow(final Context context, final String roundId) {
        final String window = roundWindows.get(context, roundId);
        return window == null ? ROUND_WINDOW_CLOSED : window;
    }

    /** Returns no candidates for a round that has none yet. */
    private static List<RoundCandidate> readRoundCandidates(
            final Context context, final String roundId) {
        final RoundCandidate[] candidates = roundCandidates.get(context, roundId);
        return candidates == null ? new ArrayList<>() : new ArrayList<>(Arrays.asList(candidates));
    }

    /** Locks and loads the round for execute, and stores its writes before the next Step runs. */
    private static StepOptions.Builder roundStepOptions(final String roundId) {
        return StepOptions.newBuilder()
                .addExecuteLock(AttributeLock.of(roundWindows, roundId))
                .addExecuteLock(AttributeLock.of(roundCandidates, roundId))
                .addExecuteLoadAttributeMapInstance(roundWindows, roundId)
                .addExecuteLoadAttributeMapInstance(roundCandidates, roundId)
                .executeDurability(StepDurability.SYNC);
    }

    /** Adds a short retry budget and the failure route to the round's options. */
    private static StepOptions arbitrationStepOptions(final String roundId) {
        return roundStepOptions(roundId)
                .executeRetry(ARBITRATION_RETRY)
                .executeMethodTimeout(ARBITRATION_ATTEMPT_TIMEOUT)
                .onExecuteFailureProceedTo(
                        RecoverDecisionRound.class, roundStepOptions(roundId).build())
                .build();
    }

    // dex:group group-id:round group-label:"Round"
    // dex:explanation text:"Starts the claim review with its first decision round."
    /** Starts the review with the first round. */
    public static final class StartClaimReview implements Step<ClaimReview> {
        @Override
        public Class<ClaimReview> getInputType() {
            return ClaimReview.class;
        }

        @Override
        public StepDecision execute(final Context context, final ClaimReview review) {
            final DecisionRound firstRound = new DecisionRound(
                    review.claimId(), 1, roundIdOf(1), review.failArbitration());
            return StepDecision.goToMany(StepMovement.of(
                    OpenDecisionRound.class,
                    firstRound,
                    roundStepOptions(firstRound.roundId()).build()));
        }
    }

    // dex:group group-id:round group-label:"Round"
    // dex:explanation text:"Opens the round's window under the round's locks and starts its arbitration wait."
    /** Opens one round's window. */
    public static final class OpenDecisionRound implements Step<DecisionRound> {
        @Override
        public Class<DecisionRound> getInputType() {
            return DecisionRound.class;
        }

        @Override
        public StepDecision execute(final Context context, final DecisionRound round) {
            roundWindows.set(context, round.roundId(), ROUND_WINDOW_OPEN);
            currentRoundId.set(context, round.roundId());
            return StepDecision.goToMany(StepMovement.of(
                    ArbitrateDecisionRound.class, round, arbitrationStepOptions(round.roundId())));
        }
    }

    // dex:group group-id:decide group-label:"Decide"
    // dex:explanation text:"Waits for the round's wake-up or deadline, closes the round, and picks the highest-ranked candidate."
    /** Closes one round and ranks its candidates. */
    public static final class ArbitrateDecisionRound implements Step<DecisionRound> {
        @Override
        public Class<DecisionRound> getInputType() {
            return DecisionRound.class;
        }

        @Override
        public Wait waitFor(final Context context, final DecisionRound round) {
            return Wait.anyOf(
                    Timer.byDuration(REVIEW_ROUND_DEADLINE),
                    roundWakeups.forOne(round.roundId()));
        }

        @Override
        public StepDecision execute(final Context context, final DecisionRound round) {
            if (!ROUND_WINDOW_OPEN.equals(readRoundWindow(context, round.roundId()))) {
                return StepDecision.deadEnd();
            }
            // While the Flow is active, a later submission for this round gets SUBMISSION_ROUND_CLOSED.
            roundWindows.set(context, round.roundId(), ROUND_WINDOW_CLOSED);
            final RoundOutcome outcome =
                    decideRound(round, readRoundCandidates(context, round.roundId()));
            roundOutcomes.set(context, round.roundId(), outcome);
            // Failing after the staged writes shows that a failed attempt commits none of them.
            if (round.failArbitration()) {
                throw new IllegalStateException("arbitration failed");
            }
            return StepDecision.goTo(AnswerRoundCandidates.class, outcome);
        }
    }

    /**
     * Picks the lowest rank; the earlier admission breaks a tie. With no candidate, the decision is
     * the deadline branch.
     */
    static RoundOutcome decideRound(final DecisionRound round, final List<RoundCandidate> candidates) {
        if (candidates.isEmpty()) {
            return new RoundOutcome(
                    round.claimId(), round.roundNumber(), DECISION_DEADLINE, List.of());
        }
        final CandidateKey winner = candidates.stream()
                .min(Comparator.comparingInt(RoundCandidate::rank)
                        .thenComparingInt(RoundCandidate::admissionOrder))
                .orElseThrow()
                .key();
        final List<CandidateAnswer> answers = candidates.stream()
                .map(candidate -> new CandidateAnswer(
                        candidate.key(),
                        candidate.key().equals(winner) ? ANSWER_CHOSEN : ANSWER_NOT_CHOSEN))
                .toList();
        return new RoundOutcome(round.claimId(), round.roundNumber(), winner.eventType(), answers);
    }

    // dex:group group-id:recover group-label:"Recover"
    // dex:explanation text:"After arbitration exhausts its retries, closes the round and records the failure for every candidate."
    /** Settles a round whose arbitration failed. */
    public static final class RecoverDecisionRound implements Step<DecisionRound> {
        @Override
        public Class<DecisionRound> getInputType() {
            return DecisionRound.class;
        }

        @Override
        public StepDecision execute(final Context context, final DecisionRound round) {
            if (!ROUND_WINDOW_OPEN.equals(readRoundWindow(context, round.roundId()))) {
                return StepDecision.deadEnd();
            }
            roundWindows.set(context, round.roundId(), ROUND_WINDOW_CLOSED);
            final List<CandidateAnswer> answers =
                    readRoundCandidates(context, round.roundId()).stream()
                            .map(candidate -> new CandidateAnswer(candidate.key(), ANSWER_ROUND_FAILED))
                            .toList();
            final RoundOutcome outcome = new RoundOutcome(
                    round.claimId(), round.roundNumber(), DECISION_ARBITRATION_FAILED, answers);
            roundOutcomes.set(context, round.roundId(), outcome);
            return StepDecision.goTo(AnswerRoundCandidates.class, outcome);
        }
    }

    // dex:group group-id:answer group-label:"Answer"
    // dex:explanation text:"Sends every candidate's answer without holding a lock, then routes on the round's decision."
    /** Answers every candidate, then routes on the decision. */
    public static final class AnswerRoundCandidates implements Step<RoundOutcome> {
        @Override
        public Class<RoundOutcome> getInputType() {
            return RoundOutcome.class;
        }

        @Override
        public StepDecision execute(final Context context, final RoundOutcome outcome) {
            outcome.answers().forEach(ClaimDecisionFlow::sendCandidateAnswer);
            switch (outcome.decision()) {
                case EVENT_APPROVAL:
                    return StepDecision.goTo(PayClaim.class, outcome);
                case EVENT_WITHDRAWAL:
                case EVENT_DENIAL:
                    return StepDecision.goTo(CloseClaim.class, outcome);
                case DECISION_DEADLINE:
                    if (outcome.roundNumber() < MAX_REVIEW_ROUNDS) {
                        final DecisionRound nextRound = new DecisionRound(
                                outcome.claimId(),
                                outcome.roundNumber() + 1,
                                roundIdOf(outcome.roundNumber() + 1),
                                false);
                        return StepDecision.goToMany(StepMovement.of(
                                OpenDecisionRound.class,
                                nextRound,
                                roundStepOptions(nextRound.roundId()).build()));
                    }
                    return StepDecision.goTo(EscalateClaim.class, outcome);
                default:
                    return StepDecision.goTo(EscalateClaim.class, outcome);
            }
        }
    }

    /**
     * Logs in place of a notification. Key a real one by claim ID plus candidate key. A Step retry
     * can send again, so the receiver deduplicates.
     */
    private static void sendCandidateAnswer(final CandidateAnswer answer) {
        LOGGER.info(
                "answer claim event: round {}, {} {}: {}",
                answer.key().roundId(),
                answer.key().eventType(),
                answer.key().eventId(),
                answer.answer());
    }

    // dex:group group-id:outcome group-label:"Outcome"
    // dex:explanation text:"Completes the Flow with the approved claim."
    /** Completes the Flow with the approved claim. */
    public static final class PayClaim implements Step<RoundOutcome> {
        @Override
        public Class<RoundOutcome> getInputType() {
            return RoundOutcome.class;
        }

        @Override
        public StepDecision execute(final Context context, final RoundOutcome outcome) {
            return StepDecision.gracefulComplete(outcome);
        }
    }

    // dex:group group-id:outcome group-label:"Outcome"
    // dex:explanation text:"Completes the Flow with the withdrawn or denied claim."
    /** Completes the Flow with the withdrawn or denied claim. */
    public static final class CloseClaim implements Step<RoundOutcome> {
        @Override
        public Class<RoundOutcome> getInputType() {
            return RoundOutcome.class;
        }

        @Override
        public StepDecision execute(final Context context, final RoundOutcome outcome) {
            return StepDecision.gracefulComplete(outcome);
        }
    }

    // dex:group group-id:outcome group-label:"Outcome"
    // dex:explanation text:"Completes the Flow with a claim that no round decided."
    /** Completes the Flow with a claim that no round decided. */
    public static final class EscalateClaim implements Step<RoundOutcome> {
        @Override
        public Class<RoundOutcome> getInputType() {
            return RoundOutcome.class;
        }

        @Override
        public StepDecision execute(final Context context, final RoundOutcome outcome) {
            return StepDecision.gracefulComplete(outcome);
        }
    }
}
