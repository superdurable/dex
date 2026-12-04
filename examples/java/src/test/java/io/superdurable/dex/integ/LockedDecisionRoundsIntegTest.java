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

package io.superdurable.dex.integ;

import io.superdurable.dex.AttributeMapInstance;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.FlowResult;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RpcDefinitions;
import io.superdurable.dex.StepCompletion;
import io.superdurable.dex.StepExecutionId;
import io.superdurable.dex.StepList;
import io.superdurable.dex.TimerId;
import io.superdurable.dex.WaitForStepCompletionOptions;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.CandidateAnswer;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.CandidateKey;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ClaimReview;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ClaimWithdrawal;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ReviewerDecision;
import io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.RoundOutcome;
import io.superdurable.gen.ActiveStepExecutionState;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.GetFlowStateRequest;
import io.superdurable.gen.GetFlowStateResponse;
import io.superdurable.gen.StepMethodPendingReason;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;

import java.time.Duration;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Supplier;

import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ANSWER_CHOSEN;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ANSWER_NOT_CHOSEN;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.ANSWER_ROUND_FAILED;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.EVENT_APPROVAL;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.EVENT_DENIAL;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.EVENT_WITHDRAWAL;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.SUBMISSION_RECEIVED;
import static io.superdurable.dex.patterns.lockeddecisionrounds.ClaimDecisionFlow.SUBMISSION_ROUND_CLOSED;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * Asserts the Locked Decision Rounds example. A probe Flow runs the example's Steps with RPCs that
 * admit several events in one commit, or hold the round's locks.
 */
@ExtendWith(SharedIntegExtension.class)
public class LockedDecisionRoundsIntegTest {
    private static final Duration WAIT_TIMEOUT = Duration.ofSeconds(45);
    private static final String FIRST_ROUND = ClaimDecisionFlow.roundIdOf(1);

    // Each test that uses the held withdrawal RPC creates fresh latches before it starts.
    private static volatile CountDownLatch heldWithdrawalEntered = new CountDownLatch(1);
    private static volatile CountDownLatch heldWithdrawalReleased = new CountDownLatch(1);

    private static final ClaimDecisionProbeFlow claimDecisionProbeFlow = new ClaimDecisionProbeFlow();

    static Flow<?> claimDecisionProbeFlow() {
        return claimDecisionProbeFlow;
    }

    @Test
    void approvesTheAdmittedDecision() {
        final ClaimReviewRun run = startClaimReview(
                environment().workflowPatternFlow(ClaimDecisionFlow.class),
                "approve",
                new ClaimReview("claim-1", false));
        final ClaimDecisionFlow stub = client().newRpcStub(ClaimDecisionFlow.class, run.flowId());
        final String roundId = client().invokeRPC(stub::getCurrentRoundId);
        assertEquals(FIRST_ROUND, roundId);

        assertEquals(SUBMISSION_RECEIVED, submitReviewerDecision(
                run, new ReviewerDecision(roundId, "review-1", true)));

        final RoundOutcome claim = claimOutcome(run.flowId(), "PayClaim");
        assertEquals(EVENT_APPROVAL, claim.decision());
        assertEquals(List.of(answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)), claim.answers());
    }

    @Test
    void unknownRoundSubmissionIsClosed() {
        final ClaimReviewRun run = startClaimReview(
                environment().workflowPatternFlow(ClaimDecisionFlow.class),
                "unknown",
                new ClaimReview("claim-7", false));
        // A submission that names a round other than the open one is never received.
        assertEquals(SUBMISSION_ROUND_CLOSED, submitClaimWithdrawal(
                run, new ClaimWithdrawal(ClaimDecisionFlow.roundIdOf(9), "withdraw-wrong")));

        assertEquals(SUBMISSION_RECEIVED, submitReviewerDecision(
                run, new ReviewerDecision(FIRST_ROUND, "review-1", true)));
        final RoundOutcome claim = claimOutcome(run.flowId(), "PayClaim");
        assertEquals(List.of(answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)), claim.answers());
    }

    @Test
    void newSubmissionAfterTheFlowClosedFails() {
        final ClaimReviewRun run = startClaimReview(
                environment().workflowPatternFlow(ClaimDecisionFlow.class),
                "closed-flow",
                new ClaimReview("claim-9", false));
        assertEquals(SUBMISSION_RECEIVED, submitReviewerDecision(
                run, new ReviewerDecision(FIRST_ROUND, "review-1", true)));
        claimOutcome(run.flowId(), "PayClaim");

        // Dex rejects a new request before the handler runs, so the caller gets an error, not "closed".
        final long deadline = System.nanoTime() + WAIT_TIMEOUT.toNanos();
        assertThrows(FlowNotActiveOrNotFoundException.class, () -> callBeforeDeadline(
                run.flowId() + " " + FIRST_ROUND,
                deadline,
                () -> ClaimDecisionFlow.submitClaimWithdrawalWithRoundLocks(
                        client(), run.flowId(), run.runId(), new ClaimWithdrawal(FIRST_ROUND, "withdraw-late"))));
    }

    @Test
    void withdrawalOutranksDecisions() {
        final String flowId = startProbe("rank", "claim-2", false);
        final ReviewerDecision approval = new ReviewerDecision(FIRST_ROUND, "review-1", true);
        final String[] outcomes = submitToRound(probeStub(flowId)::submitProbeClaimEvents, FIRST_ROUND,
                new ProbeClaimEvent[] {
                    ProbeClaimEvent.of(approval),
                    ProbeClaimEvent.of(approval),
                    ProbeClaimEvent.of(new ReviewerDecision(FIRST_ROUND, "review-2", false)),
                    ProbeClaimEvent.of(new ClaimWithdrawal(FIRST_ROUND, "withdraw-1")),
                });
        assertEquals(List.of(SUBMISSION_RECEIVED, SUBMISSION_RECEIVED, SUBMISSION_RECEIVED,
                SUBMISSION_RECEIVED), Arrays.asList(outcomes));

        final RoundOutcome claim = claimOutcome(flowId, "CloseClaim");
        assertEquals(EVENT_WITHDRAWAL, claim.decision());
        // The retried approval added no second candidate.
        assertEquals(List.of(
                answer(EVENT_APPROVAL, "review-1", ANSWER_NOT_CHOSEN),
                answer(EVENT_DENIAL, "review-2", ANSWER_NOT_CHOSEN),
                answer(EVENT_WITHDRAWAL, "withdraw-1", ANSWER_CHOSEN)), claim.answers());
    }

    @Test
    void admissionOrderBreaksATie() {
        final String flowId = startProbe("tie", "claim-3", false);
        final String[] outcomes = submitToRound(probeStub(flowId)::submitProbeClaimEvents, FIRST_ROUND,
                new ProbeClaimEvent[] {
                    ProbeClaimEvent.of(new ReviewerDecision(FIRST_ROUND, "review-1", false)),
                    ProbeClaimEvent.of(new ReviewerDecision(FIRST_ROUND, "review-2", true)),
                });
        assertEquals(List.of(SUBMISSION_RECEIVED, SUBMISSION_RECEIVED), Arrays.asList(outcomes));

        final RoundOutcome claim = claimOutcome(flowId, "CloseClaim");
        assertEquals(EVENT_DENIAL, claim.decision());
        assertEquals(List.of(
                answer(EVENT_DENIAL, "review-1", ANSWER_CHOSEN),
                answer(EVENT_APPROVAL, "review-2", ANSWER_NOT_CHOSEN)), claim.answers());
    }

    @Test
    void closedRoundRejectsLateSubmissions() throws InterruptedException {
        final ClaimReviewRun run = startClaimReview(
                environment().workflowPatternFlow(ClaimDecisionFlow.class),
                "deadline",
                new ClaimReview("claim-4", false));
        final String flowId = run.flowId();
        final ClaimDecisionFlow stub = client().newRpcStub(ClaimDecisionFlow.class, flowId);
        skipRoundDeadline(flowId, 1);
        waitForOpenRound(flowId, 2);
        assertEquals(ClaimDecisionFlow.roundIdOf(2), client().invokeRPC(stub::getCurrentRoundId));

        // A late submission for the first round never reaches the second.
        assertEquals(SUBMISSION_ROUND_CLOSED, submitClaimWithdrawal(
                run, new ClaimWithdrawal(FIRST_ROUND, "withdraw-late")));

        skipRoundDeadline(flowId, 2);
        final RoundOutcome claim = claimOutcome(flowId, "EscalateClaim");
        assertEquals(ClaimDecisionFlow.DECISION_DEADLINE, claim.decision());
        assertEquals(2, claim.roundNumber());
        assertTrue(claim.answers().isEmpty());
    }

    @Test
    void candidateAdmittedAfterTheTimerFiredIsEligible() throws Exception {
        heldWithdrawalEntered = new CountDownLatch(1);
        heldWithdrawalReleased = new CountDownLatch(1);
        final String flowId = startProbe("late", "claim-5", false);
        final ClaimDecisionProbeFlow stub = probeStub(flowId);

        final CompletableFuture<String> held = CompletableFuture.supplyAsync(() -> submitToRound(
                stub::submitClaimWithdrawalWhenReleased,
                FIRST_ROUND,
                new ClaimWithdrawal(FIRST_ROUND, "withdraw-1")));
        try {
            assertTrue(
                    heldWithdrawalEntered.await(WAIT_TIMEOUT.toSeconds(), TimeUnit.SECONDS),
                    flowId + ": the held withdrawal RPC never ran");
            // The Timer wins while the RPC holds the round's locks, so execute waits for the RPC.
            skipRoundDeadline(flowId, 1);
            awaitArbitrationWaitingForLocks(flowId);
        } finally {
            heldWithdrawalReleased.countDown();
        }
        assertEquals(SUBMISSION_RECEIVED, held.get(WAIT_TIMEOUT.toSeconds(), TimeUnit.SECONDS));

        final RoundOutcome claim = claimOutcome(flowId, "CloseClaim");
        assertEquals(EVENT_WITHDRAWAL, claim.decision());
        assertEquals(1, claim.roundNumber());
    }

    @Test
    void failureRouteClosesTheRound() {
        final ClaimReviewRun run = startClaimReview(
                environment().workflowPatternFlow(ClaimDecisionFlow.class),
                "failure",
                new ClaimReview("claim-6", true));
        final String flowId = run.flowId();
        assertEquals(SUBMISSION_RECEIVED, submitReviewerDecision(
                run, new ReviewerDecision(FIRST_ROUND, "review-1", true)));

        final RoundOutcome claim = claimOutcome(flowId, "EscalateClaim");
        assertEquals(ClaimDecisionFlow.DECISION_ARBITRATION_FAILED, claim.decision());
        assertEquals(List.of(answer(EVENT_APPROVAL, "review-1", ANSWER_ROUND_FAILED)), claim.answers());
        // The failed attempts staged a closed window and an approval; recovery found the window open.
        final AttributeMapInstance<String> window = ClaimDecisionFlow.roundWindows.instance(FIRST_ROUND);
        final AttributeMapInstance<RoundOutcome> recorded =
                ClaimDecisionFlow.roundOutcomes.instance(FIRST_ROUND);
        final AttributeValues values = client().getAttributes(flowId, window, recorded);
        assertEquals(Optional.of(ClaimDecisionFlow.ROUND_WINDOW_CLOSED), values.get(window));
        assertEquals(Optional.of(claim), values.get(recorded));
    }

    private static IntegEnvironment environment() {
        return SharedIntegExtension.environment();
    }

    private static Client client() {
        return environment().client();
    }

    private static ClaimDecisionProbeFlow probeStub(final String flowId) {
        return client().newRpcStub(ClaimDecisionProbeFlow.class, flowId);
    }

    private static String startProbe(
            final String prefix, final String claimId, final boolean failArbitration) {
        return startClaimReview(
                claimDecisionProbeFlow, prefix, new ClaimReview(claimId, failArbitration)).flowId();
    }

    /** Identifies the run a claim review test submits to. */
    private record ClaimReviewRun(String flowId, String runId) {
    }

    private static ClaimReviewRun startClaimReview(
            final Flow<ClaimReview> flow, final String prefix, final ClaimReview review) {
        final String flowId = environment().newFlowId("pattern-locked-rounds-" + prefix);
        final String runId = client().startFlow(flow, flowId, review, environment().startOptions());
        waitForOpenRound(flowId, 1);
        return new ClaimReviewRun(flowId, runId);
    }

    private static void waitForOpenRound(final String flowId, final int roundNumber) {
        client().waitForStepCompletion(
                flowId,
                StepExecutionId.of("OpenDecisionRound", roundNumber),
                WaitForStepCompletionOptions.newBuilder().requestTimeout(WAIT_TIMEOUT).build());
    }

    /** Calls a probe submission RPC with the round's locks and retries lock conflicts. */
    private static <I, O> O submitToRound(
            final RpcDefinitions.RpcFunc1<I, O> rpc, final String roundId, final I input) {
        return retryLockConflicts(
                roundId, () -> client().invokeRPC(rpc, input, ClaimDecisionFlow.roundInvokeOptions(roundId)));
    }

    private static String submitReviewerDecision(final ClaimReviewRun run, final ReviewerDecision decision) {
        return retryLockConflicts(run.flowId() + " " + decision.roundId(),
                () -> ClaimDecisionFlow.submitReviewerDecisionWithRoundLocks(
                        client(), run.flowId(), run.runId(), decision));
    }

    private static String submitClaimWithdrawal(final ClaimReviewRun run, final ClaimWithdrawal withdrawal) {
        return retryLockConflicts(run.flowId() + " " + withdrawal.roundId(),
                () -> ClaimDecisionFlow.submitClaimWithdrawalWithRoundLocks(
                        client(), run.flowId(), run.runId(), withdrawal));
    }

    /** Runs one call on another thread and fails when it has no answer by the deadline. */
    private static <O> O callBeforeDeadline(
            final String target, final long deadlineNanos, final Supplier<O> call) {
        final CompletableFuture<O> answer = CompletableFuture.supplyAsync(call);
        try {
            return answer.get(Math.max(0, deadlineNanos - System.nanoTime()), TimeUnit.NANOSECONDS);
        } catch (final TimeoutException timeout) {
            answer.cancel(true);
            throw new AssertionError(target + ": no answer within " + WAIT_TIMEOUT, timeout);
        } catch (final ExecutionException failed) {
            if (failed.getCause() instanceof RuntimeException callError) {
                throw callError;
            }
            throw new IllegalStateException(failed.getCause());
        } catch (final InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(interrupted);
        }
    }

    /** Retries lock conflicts, and fails when the calls take longer than WAIT_TIMEOUT. */
    private static <O> O retryLockConflicts(final String target, final Supplier<O> call) {
        final long deadline = System.nanoTime() + WAIT_TIMEOUT.toNanos();
        while (true) {
            try {
                return callBeforeDeadline(target, deadline, call);
            } catch (final RpcLockConflictException busy) {
                if (System.nanoTime() >= deadline) {
                    throw new AssertionError(target + ": lock conflict did not clear", busy);
                }
                try {
                    Thread.sleep(50);
                } catch (final InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(interrupted);
                }
            }
        }
    }

    // Retries until the deadline Timer of one ArbitrateDecisionRound execution is registered.
    private static void skipRoundDeadline(final String flowId, final int roundNumber)
            throws InterruptedException {
        environment().awaitCondition(() -> {
            try {
                client().skipTimer(
                        flowId,
                        StepExecutionId.of("ArbitrateDecisionRound", roundNumber),
                        TimerId.byConditionIndex(0));
                return true;
            } catch (final DexServiceException notReady) {
                return false;
            }
        }, Boolean::booleanValue, WAIT_TIMEOUT,
                flowId + " round " + roundNumber + " deadline Timer was never skipped");
    }

    // Fails unless ArbitrateDecisionRound execute reports waiting for its locks.
    private static void awaitArbitrationWaitingForLocks(final String flowId)
            throws InterruptedException {
        final ManagedChannel channel = ManagedChannelBuilder
                .forTarget(System.getenv().getOrDefault("DEX_FLOW_SERVICE_ADDRESS", "127.0.0.1:8801"))
                .usePlaintext()
                .build();
        try {
            final FlowServiceGrpc.FlowServiceBlockingStub flowService =
                    FlowServiceGrpc.newBlockingStub(channel);
            environment().awaitCondition(
                    () -> flowService.getFlowState(
                            GetFlowStateRequest.newBuilder().setFlowId(flowId).build()),
                    LockedDecisionRoundsIntegTest::isArbitrationWaitingForLocks,
                    WAIT_TIMEOUT,
                    flowId + ": ArbitrateDecisionRound execute never waited for the round's locks");
        } finally {
            channel.shutdownNow();
        }
    }

    private static boolean isArbitrationWaitingForLocks(final GetFlowStateResponse state) {
        for (final ActiveStepExecutionState step : state.getActiveStepExecutionsList()) {
            if (step.getStepType().equals("ArbitrateDecisionRound")
                    && step.hasExecuteInvocation()
                    && step.getExecuteInvocation().getPendingReason()
                            == StepMethodPendingReason.STEP_METHOD_PENDING_REASON_WAITING_FOR_LOCKS) {
                return true;
            }
        }
        return false;
    }

    private static RoundOutcome claimOutcome(final String flowId, final String stepType) {
        final FlowResult result = client().waitForFlow(flowId, WAIT_TIMEOUT);
        assertEquals(FlowStatus.COMPLETED, result.getStatus(), flowId + ": " + result.getErrorMessage());
        final List<StepCompletion> completions = result.getCompletions();
        assertEquals(List.of(stepType), completions.stream().map(StepCompletion::getStepType).toList());
        return completions.get(0).getOutput(RoundOutcome.class);
    }

    private static CandidateAnswer answer(
            final String eventType, final String eventId, final String text) {
        return new CandidateAnswer(new CandidateKey(FIRST_ROUND, eventType, eventId), text);
    }

    /** One submission of submitProbeClaimEvents: a withdrawal or a reviewer decision. */
    public record ProbeClaimEvent(ClaimWithdrawal withdrawal, ReviewerDecision decision) {
        static ProbeClaimEvent of(final ClaimWithdrawal withdrawal) {
            return new ProbeClaimEvent(withdrawal, null);
        }

        static ProbeClaimEvent of(final ReviewerDecision decision) {
            return new ProbeClaimEvent(null, decision);
        }
    }

    /** Runs the ClaimDecisionFlow Steps with RPCs that control what arbitration sees. */
    public static class ClaimDecisionProbeFlow implements Flow<ClaimReview> {
        private final ClaimDecisionFlow claimDecisionFlow = new ClaimDecisionFlow();

        @Override
        public StepList<ClaimReview> getSteps() {
            return claimDecisionFlow.getSteps();
        }

        @Override
        public PersistenceSchema getPersistenceSchema() {
            return claimDecisionFlow.getPersistenceSchema();
        }

        /** Admits every event in order, in one commit. */
        @RPC
        public RPCResult<String[]> submitProbeClaimEvents(
                final Context context, final ProbeClaimEvent[] events) {
            final String[] outcomes = new String[events.length];
            for (int index = 0; index < events.length; index++) {
                final ProbeClaimEvent event = events[index];
                outcomes[index] = event.withdrawal() != null
                        ? ClaimDecisionFlow.admitClaimWithdrawal(context, event.withdrawal())
                        : ClaimDecisionFlow.admitReviewerDecision(context, event.decision());
            }
            return RPCResult.of(outcomes);
        }

        /** Holds the round's locks until the test releases it. */
        @RPC
        public RPCResult<String> submitClaimWithdrawalWhenReleased(
                final Context context, final ClaimWithdrawal withdrawal) {
            heldWithdrawalEntered.countDown();
            try {
                if (!heldWithdrawalReleased.await(WAIT_TIMEOUT.toSeconds(), TimeUnit.SECONDS)) {
                    throw new IllegalStateException("the test never released the held withdrawal");
                }
            } catch (final InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("interrupted holding the withdrawal", interrupted);
            }
            return RPCResult.of(ClaimDecisionFlow.admitClaimWithdrawal(context, withdrawal));
        }
    }
}
