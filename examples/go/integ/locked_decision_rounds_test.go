// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

package integ

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	lockeddecisionrounds "github.com/superdurable/dex/examples/go/patterns/locked-decision-rounds"
	"github.com/superdurable/dex/examples/go/registry"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

// ClaimDecisionProbeFlow runs the ClaimDecisionFlow Steps with RPCs that admit several events in
// one commit, or hold the round's locks, so a test controls what arbitration sees.
type ClaimDecisionProbeFlow struct {
	lockeddecisionrounds.ClaimDecisionFlow
}

// ProbeClaimEvent is one submission of SubmitProbeClaimEvents.
type ProbeClaimEvent struct {
	Withdrawal *lockeddecisionrounds.ClaimWithdrawal  `json:"withdrawal,omitempty"`
	Decision   *lockeddecisionrounds.ReviewerDecision `json:"decision,omitempty"`
}

// Each test that uses the held withdrawal RPC creates fresh channels before it starts.
var (
	heldWithdrawalEntered  chan struct{}
	heldWithdrawalReleased chan struct{}
)

func (flow *ClaimDecisionProbeFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitProbeClaimEvents, nil),
		dex.DefineRPC(flow.SubmitClaimWithdrawalWhenReleased, nil),
	}
}

// SubmitProbeClaimEvents admits every event in order, in one commit.
func (flow *ClaimDecisionProbeFlow) SubmitProbeClaimEvents(ctx dex.Context, events []ProbeClaimEvent) (*dex.RPCResult[[]string], error) {
	outcomes := make([]string, 0, len(events))
	for _, event := range events {
		var result *dex.RPCResult[string]
		var err error
		if event.Withdrawal != nil {
			result, err = flow.SubmitClaimWithdrawal(ctx, *event.Withdrawal)
		} else {
			result, err = flow.SubmitReviewerDecision(ctx, *event.Decision)
		}
		if err != nil {
			return nil, err
		}
		outcomes = append(outcomes, result.Output)
	}
	return &dex.RPCResult[[]string]{Output: outcomes}, nil
}

// SubmitClaimWithdrawalWhenReleased holds the round's locks until the test releases it.
func (flow *ClaimDecisionProbeFlow) SubmitClaimWithdrawalWhenReleased(
	ctx dex.Context,
	withdrawal lockeddecisionrounds.ClaimWithdrawal,
) (*dex.RPCResult[string], error) {
	close(heldWithdrawalEntered)
	<-heldWithdrawalReleased
	return flow.SubmitClaimWithdrawal(ctx, withdrawal)
}

// submitToRound calls a submission RPC with the round's locks and retries lock conflicts.
func submitToRound(t *testing.T, flowID string, roundID string, rpc any, input any, output any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), workflowPatternWaitTimeout)
	defer cancel()
	for {
		err := integClient.InvokeRPCWithOptions(ctx, flowID, rpc, input, output, lockeddecisionrounds.RoundInvokeOptions(roundID))
		var lockConflict *dex.RPCLockConflictError
		if !errors.As(err, &lockConflict) {
			require.NoError(t, err, "Flow %s", flowID)
			return
		}
		select {
		case <-ctx.Done():
			require.NoError(t, err, "Flow %s: lock conflict did not clear", flowID)
		case <-time.After(workflowPatternPollInterval):
		}
	}
}

// submitThroughRoundEntry calls a submission entry and retries lock conflicts until the suite's wait timeout.
func submitThroughRoundEntry(t *testing.T, flowID string, submit func(context.Context) (string, error)) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), workflowPatternWaitTimeout)
	defer cancel()
	for {
		outcome, err := submit(ctx)
		var lockConflict *dex.RPCLockConflictError
		if !errors.As(err, &lockConflict) {
			require.NoError(t, err, "Flow %s", flowID)
			return outcome
		}
		select {
		case <-ctx.Done():
			require.NoError(t, err, "Flow %s: lock conflict did not clear", flowID)
		case <-time.After(workflowPatternPollInterval):
		}
	}
}

// submitReviewerDecision submits a decision through the entry with the given request ID.
func submitReviewerDecision(t *testing.T, flowID string, requestID string, decision lockeddecisionrounds.ReviewerDecision) string {
	t.Helper()
	return submitThroughRoundEntry(t, flowID, func(ctx context.Context) (string, error) {
		return lockeddecisionrounds.SubmitReviewerDecisionWithRoundLocks(ctx, integClient, flowID, requestID, decision)
	})
}

// readRoundRecord reads one round's window and outcome directly from the Flow.
func readRoundRecord(t *testing.T, flowID string, roundID string) (string, lockeddecisionrounds.RoundOutcome) {
	t.Helper()
	var window string
	var outcome lockeddecisionrounds.RoundOutcome
	_, err := integClient.GetAttributes(integrationContext(t), flowID,
		dex.ReadAttributeMapInstance(lockeddecisionrounds.RoundWindows, roundID, &window),
		dex.ReadAttributeMapInstance(lockeddecisionrounds.RoundOutcomes, roundID, &outcome))
	require.NoError(t, err)
	return window, outcome
}

// waitForOpenRound waits until the given execution of OpenDecisionRound completes.
func waitForOpenRound(t *testing.T, flowID string, roundNumber int32) {
	t.Helper()
	waitForWorkflowPatternStepExecution(t, flowID, "OpenDecisionRound", roundNumber)
}

// skipRoundDeadline skips the deadline Timer of one ArbitrateDecisionRound execution.
func skipRoundDeadline(t *testing.T, flowID string, roundNumber int32) {
	t.Helper()
	timerIndex := int32(0)
	require.Eventually(t, func() bool {
		return integClient.SkipTimer(
			integrationContext(t),
			flowID,
			dex.StepExecutionID{StepType: "ArbitrateDecisionRound", ExecutionNumber: &roundNumber},
			dex.TimerID{Index: &timerIndex},
		) == nil
	}, workflowPatternWaitTimeout, workflowPatternPollInterval)
}

// requireClaimOutcome waits for the Flow and returns the outcome of its only completion Step.
func requireClaimOutcome(t *testing.T, flowID string, stepType string) lockeddecisionrounds.RoundOutcome {
	t.Helper()
	result := waitForCompletedWorkflowPattern(t, flowID)
	require.Equal(t, []string{stepType}, completionStepTypes(result))
	outcomes := decodeStepOutputs[lockeddecisionrounds.RoundOutcome](t, result, stepType)
	require.Len(t, outcomes, 1)
	return outcomes[0]
}

func candidateAnswer(eventType string, eventID string, answer string) lockeddecisionrounds.CandidateAnswer {
	return lockeddecisionrounds.CandidateAnswer{
		Key: lockeddecisionrounds.CandidateKey{
			RoundID:   lockeddecisionrounds.RoundID(1),
			EventType: eventType,
			EventID:   eventID,
		},
		Answer: answer,
	}
}

func TestLockedDecisionRoundsApprovesTheAdmittedDecision(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-approve", lockeddecisionrounds.ClaimReview{ClaimID: "claim-1"})
	waitForOpenRound(t, flowID, 1)
	var roundID string
	invokeWorkflowPatternRPC(t, flowID, flow.GetCurrentRoundID, nil, &roundID)
	require.Equal(t, lockeddecisionrounds.RoundID(1), roundID)

	outcome := submitReviewerDecision(t, flowID, "review-1-submit",
		lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true})
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, outcome)

	claim := requireClaimOutcome(t, flowID, "PayClaim")
	require.Equal(t, lockeddecisionrounds.EventApproval, claim.Decision)
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{
		candidateAnswer(lockeddecisionrounds.EventApproval, "review-1", lockeddecisionrounds.AnswerChosen),
	}, claim.Answers)
}

func TestLockedDecisionRoundsUnknownRoundSubmissionIsClosed(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-unknown", lockeddecisionrounds.ClaimReview{ClaimID: "claim-7"})
	waitForOpenRound(t, flowID, 1)

	// A submission that names a round other than the open one is never received.
	outcome := submitThroughRoundEntry(t, flowID, func(ctx context.Context) (string, error) {
		return lockeddecisionrounds.SubmitClaimWithdrawalWithRoundLocks(ctx, integClient, flowID, "withdraw-wrong-submit",
			lockeddecisionrounds.ClaimWithdrawal{RoundID: lockeddecisionrounds.RoundID(9), EventID: "withdraw-wrong"})
	})
	require.Equal(t, lockeddecisionrounds.SubmissionRoundClosed, outcome)

	roundID := lockeddecisionrounds.RoundID(1)
	outcome = submitReviewerDecision(t, flowID, "review-1-submit",
		lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true})
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, outcome)
	claim := requireClaimOutcome(t, flowID, "PayClaim")
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{
		candidateAnswer(lockeddecisionrounds.EventApproval, "review-1", lockeddecisionrounds.AnswerChosen),
	}, claim.Answers)
}

func TestLockedDecisionRoundsSameRequestIDRetryReturnsTheRecordedResult(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-retry", lockeddecisionrounds.ClaimReview{ClaimID: "claim-8"})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)
	approval := lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true}
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, submitReviewerDecision(t, flowID, "review-1-submit", approval))
	claim := requireClaimOutcome(t, flowID, "PayClaim")

	// The round is closed now, yet the retry returns the recorded result and adds nothing.
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, submitReviewerDecision(t, flowID, "review-1-submit", approval))
	window, recorded := readRoundRecord(t, flowID, roundID)
	require.Equal(t, lockeddecisionrounds.RoundWindowClosed, window)
	require.Equal(t, claim, recorded)
	require.Len(t, recorded.Answers, 1)
}

func TestLockedDecisionRoundsNewSubmissionAfterTheFlowClosedFails(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-closed-flow", lockeddecisionrounds.ClaimReview{ClaimID: "claim-9"})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, submitReviewerDecision(t, flowID, "review-1-submit",
		lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true}))
	requireClaimOutcome(t, flowID, "PayClaim")

	// Dex rejects a new request before the handler runs, so the caller gets an error, not "closed".
	outcome, err := lockeddecisionrounds.SubmitClaimWithdrawalWithRoundLocks(integrationContext(t), integClient, flowID,
		"withdraw-late-submit", lockeddecisionrounds.ClaimWithdrawal{RoundID: roundID, EventID: "withdraw-late"})
	var notActive *dex.FlowNotActiveOrNotFoundError
	require.ErrorAs(t, err, &notActive)
	require.Empty(t, outcome)
}

func TestLockedDecisionRoundsWithdrawalOutranksDecisions(t *testing.T) {
	flow := &ClaimDecisionProbeFlow{}
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-rank", lockeddecisionrounds.ClaimReview{ClaimID: "claim-2"})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)
	approval := &lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true}
	var outcomes []string
	submitToRound(t, flowID, roundID, flow.SubmitProbeClaimEvents, []ProbeClaimEvent{
		{Decision: approval},
		{Decision: approval},
		{Decision: &lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-2"}},
		{Withdrawal: &lockeddecisionrounds.ClaimWithdrawal{RoundID: roundID, EventID: "withdraw-1"}},
	}, &outcomes)
	require.Equal(t, []string{"received", "received", "received", "received"}, outcomes)

	claim := requireClaimOutcome(t, flowID, "CloseClaim")
	require.Equal(t, lockeddecisionrounds.EventWithdrawal, claim.Decision)
	// The retried approval added no second candidate.
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{
		candidateAnswer(lockeddecisionrounds.EventApproval, "review-1", lockeddecisionrounds.AnswerNotChosen),
		candidateAnswer(lockeddecisionrounds.EventDenial, "review-2", lockeddecisionrounds.AnswerNotChosen),
		candidateAnswer(lockeddecisionrounds.EventWithdrawal, "withdraw-1", lockeddecisionrounds.AnswerChosen),
	}, claim.Answers)
}

func TestLockedDecisionRoundsAdmissionOrderBreaksATie(t *testing.T) {
	flow := &ClaimDecisionProbeFlow{}
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-tie", lockeddecisionrounds.ClaimReview{ClaimID: "claim-3"})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)
	var outcomes []string
	submitToRound(t, flowID, roundID, flow.SubmitProbeClaimEvents, []ProbeClaimEvent{
		{Decision: &lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1"}},
		{Decision: &lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-2", Approved: true}},
	}, &outcomes)
	require.Equal(t, []string{"received", "received"}, outcomes)

	claim := requireClaimOutcome(t, flowID, "CloseClaim")
	require.Equal(t, lockeddecisionrounds.EventDenial, claim.Decision)
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{
		candidateAnswer(lockeddecisionrounds.EventDenial, "review-1", lockeddecisionrounds.AnswerChosen),
		candidateAnswer(lockeddecisionrounds.EventApproval, "review-2", lockeddecisionrounds.AnswerNotChosen),
	}, claim.Answers)
}

func TestLockedDecisionRoundsClosedRoundRejectsLateSubmissions(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-deadline", lockeddecisionrounds.ClaimReview{ClaimID: "claim-4"})
	waitForOpenRound(t, flowID, 1)
	skipRoundDeadline(t, flowID, 1)
	waitForOpenRound(t, flowID, 2)
	var roundID string
	invokeWorkflowPatternRPC(t, flowID, flow.GetCurrentRoundID, nil, &roundID)
	require.Equal(t, lockeddecisionrounds.RoundID(2), roundID)

	// A late submission for the first round never reaches the second.
	firstRoundID := lockeddecisionrounds.RoundID(1)
	outcome := submitThroughRoundEntry(t, flowID, func(ctx context.Context) (string, error) {
		return lockeddecisionrounds.SubmitClaimWithdrawalWithRoundLocks(ctx, integClient, flowID, "withdraw-late-submit",
			lockeddecisionrounds.ClaimWithdrawal{RoundID: firstRoundID, EventID: "withdraw-late"})
	})
	require.Equal(t, lockeddecisionrounds.SubmissionRoundClosed, outcome)

	skipRoundDeadline(t, flowID, 2)
	claim := requireClaimOutcome(t, flowID, "EscalateClaim")
	require.Equal(t, lockeddecisionrounds.DecisionDeadline, claim.Decision)
	require.Equal(t, 2, claim.RoundNumber)
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{}, claim.Answers)
}

func TestLockedDecisionRoundsCandidateAdmittedAfterTheTimerFiredIsEligible(t *testing.T) {
	heldWithdrawalEntered = make(chan struct{})
	heldWithdrawalReleased = make(chan struct{})
	var release sync.Once
	releaseHeldWithdrawal := func() { release.Do(func() { close(heldWithdrawalReleased) }) }
	t.Cleanup(releaseHeldWithdrawal)
	flow := &ClaimDecisionProbeFlow{}
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-late", lockeddecisionrounds.ClaimReview{ClaimID: "claim-5"})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)

	type heldOutcome struct {
		outcome string
		err     error
	}
	held := make(chan heldOutcome, 1)
	go func() {
		var outcome string
		err := integClient.InvokeRPCWithOptions(integrationContext(t), flowID, flow.SubmitClaimWithdrawalWhenReleased,
			lockeddecisionrounds.ClaimWithdrawal{RoundID: roundID, EventID: "withdraw-1"}, &outcome,
			lockeddecisionrounds.RoundInvokeOptions(roundID))
		held <- heldOutcome{outcome: outcome, err: err}
	}()
	select {
	case <-heldWithdrawalEntered:
	case <-time.After(workflowPatternWaitTimeout):
		t.Fatalf("Flow %s: the held withdrawal RPC never ran", flowID)
	}
	// The Timer wins while the RPC holds the round's locks, so Execute waits for the RPC.
	skipRoundDeadline(t, flowID, 1)
	requireArbitrationWaitingForLocks(t, flowID)
	releaseHeldWithdrawal()
	response := <-held
	require.NoError(t, response.err)
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, response.outcome)

	claim := requireClaimOutcome(t, flowID, "CloseClaim")
	require.Equal(t, lockeddecisionrounds.EventWithdrawal, claim.Decision)
	require.Equal(t, 1, claim.RoundNumber)
}

func TestLockedDecisionRoundsFailureRouteClosesTheRound(t *testing.T) {
	flow := registry.ClaimDecision
	flowID := startWorkflowPattern(t, flow, "pattern-locked-rounds-failure",
		lockeddecisionrounds.ClaimReview{ClaimID: "claim-6", FailArbitration: true})
	waitForOpenRound(t, flowID, 1)
	roundID := lockeddecisionrounds.RoundID(1)
	outcome := submitReviewerDecision(t, flowID, "review-1-submit",
		lockeddecisionrounds.ReviewerDecision{RoundID: roundID, EventID: "review-1", Approved: true})
	require.Equal(t, lockeddecisionrounds.SubmissionReceived, outcome)

	claim := requireClaimOutcome(t, flowID, "EscalateClaim")
	require.Equal(t, lockeddecisionrounds.DecisionArbitrationFailed, claim.Decision)
	require.Equal(t, []lockeddecisionrounds.CandidateAnswer{
		candidateAnswer(lockeddecisionrounds.EventApproval, "review-1", lockeddecisionrounds.AnswerRoundFailed),
	}, claim.Answers)
	// The failed attempts staged a closed window and an approval; recovery found the window open.
	window, recorded := readRoundRecord(t, flowID, roundID)
	require.Equal(t, lockeddecisionrounds.RoundWindowClosed, window)
	require.Equal(t, claim, recorded)
}

// requireArbitrationWaitingForLocks polls until ArbitrateDecisionRound Execute waits for the round's locks.
func requireArbitrationWaitingForLocks(t *testing.T, flowID string) {
	t.Helper()
	connection, err := grpc.NewClient(flowServiceAddress(), grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	defer connection.Close()
	flowService := dexpb.NewFlowServiceClient(connection)
	require.Eventually(t, func() bool {
		state, stateErr := flowService.GetFlowState(integrationContext(t), &dexpb.GetFlowStateRequest{FlowId: flowID})
		if stateErr != nil {
			return false
		}
		for _, step := range state.GetActiveStepExecutions() {
			invocation := step.GetExecuteInvocation()
			if step.GetStepType() == "ArbitrateDecisionRound" && invocation != nil &&
				invocation.GetPendingReason() == dexpb.StepMethodPendingReason_STEP_METHOD_PENDING_REASON_WAITING_FOR_LOCKS {
				return true
			}
		}
		return false
	}, workflowPatternWaitTimeout, workflowPatternPollInterval, "Flow %s: Execute never waited for the round's locks", flowID)
}
