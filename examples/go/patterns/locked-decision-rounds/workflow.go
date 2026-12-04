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

package lockeddecisionrounds

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"time"

	"github.com/superdurable/dex/sdk-go/dex"
)

// ReviewRoundDeadline is how long one review round waits for a decision.
const ReviewRoundDeadline = 5 * 24 * time.Hour

// MaxReviewRounds is how many rounds may pass their deadline before the claim is escalated.
const MaxReviewRounds = 2

// The window of one round. A missing window reads as closed.
const (
	RoundWindowOpen   = "open"
	RoundWindowClosed = "closed"
)

// The outcomes of a submission RPC. Received confirms admission only.
const (
	SubmissionReceived    = "received"
	SubmissionRoundClosed = "closed"
)

// The event types of a candidate.
const (
	EventWithdrawal = "withdrawal"
	EventApproval   = "approval"
	EventDenial     = "denial"
)

// A lower rank wins: a withdrawal outranks a reviewer decision.
const (
	withdrawalRank       = 1
	reviewerDecisionRank = 2
)

// The decisions of a round that has no winning event.
const (
	DecisionDeadline          = "deadline"
	DecisionArbitrationFailed = "arbitration failed"
)

// The answers that the senders of candidates receive.
const (
	AnswerChosen      = "chosen"
	AnswerNotChosen   = "not chosen"
	AnswerRoundFailed = "round failed"
)

// A failing locked Execute holds the round's locks through its retries, so keep the budget short.
const (
	arbitrationRetryInterval = time.Second
	arbitrationMaxAttempts   = 3
	arbitrationRetryBudget   = time.Minute
	arbitrationMethodTimeout = 10 * time.Second
)

// ClaimReview starts the review of one insurance claim.
// FailArbitration makes every arbitration attempt of the first round fail, to show the failure route.
type ClaimReview struct {
	ClaimID         string `json:"claimId"`
	FailArbitration bool   `json:"failArbitration"`
}

// DecisionRound identifies one round. A round ID is unique within one Flow run.
type DecisionRound struct {
	ClaimID         string `json:"claimId"`
	RoundNumber     int    `json:"roundNumber"`
	RoundID         string `json:"roundId"`
	FailArbitration bool   `json:"failArbitration"`
}

// ClaimWithdrawal is the claimant's request to withdraw the claim in one round.
type ClaimWithdrawal struct {
	RoundID string `json:"roundId"`
	EventID string `json:"eventId"`
}

// ReviewerDecision is a reviewer's approval or denial in one round.
type ReviewerDecision struct {
	RoundID  string `json:"roundId"`
	EventID  string `json:"eventId"`
	Approved bool   `json:"approved"`
}

// CandidateKey identifies one admitted event within a Flow run. It deduplicates retried submissions.
type CandidateKey struct {
	RoundID   string `json:"roundId"`
	EventType string `json:"eventType"`
	EventID   string `json:"eventId"`
}

// RoundCandidate holds everything that decides the outcome of a round.
type RoundCandidate struct {
	Key            CandidateKey `json:"key"`
	PayloadRef     string       `json:"payloadRef"`
	Rank           int          `json:"rank"`
	AdmissionOrder int          `json:"admissionOrder"`
}

// CandidateAnswer is the answer for the sender of one candidate.
type CandidateAnswer struct {
	Key    CandidateKey `json:"key"`
	Answer string       `json:"answer"`
}

// RoundOutcome is the recorded decision of one round and the answer for every candidate.
type RoundOutcome struct {
	ClaimID     string            `json:"claimId"`
	RoundNumber int               `json:"roundNumber"`
	Decision    string            `json:"decision"`
	Answers     []CandidateAnswer `json:"answers"`
}

var (
	// RoundWindows and RoundCandidates are keyed by round ID. Locking both instances of one round
	// gives the round's locks.
	RoundWindows    = dex.DefineAttributeMap[string]("roundWindows")
	RoundCandidates = dex.DefineAttributeMap[[]RoundCandidate]("roundCandidates")
	RoundOutcomes   = dex.DefineAttributeMap[RoundOutcome]("roundOutcomes")
	// CurrentRoundID tells callers which round to name in a submission.
	CurrentRoundID = dex.DefineAttribute[string]("currentRoundId")
	// RoundWakeups carries one data-free wake-up per round, keyed by round ID.
	RoundWakeups = dex.DefineChannelMap[dex.None]("roundWakeups")

	errArbitrationFailed = errors.New("arbitration failed")
)

// ClaimDecisionFlow decides an insurance claim in review rounds. Within a round, a claimant's
// withdrawal outranks a reviewer's decision, and the earlier admission breaks a tie.
type ClaimDecisionFlow struct{ dex.FlowDefaults }

func NewClaimDecisionFlow() *ClaimDecisionFlow {
	return &ClaimDecisionFlow{}
}

func (*ClaimDecisionFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(StartClaimReview{}),
		dex.DefineStep(OpenDecisionRound{}),
		dex.DefineStep(ArbitrateDecisionRound{}),
		dex.DefineStep(RecoverDecisionRound{}),
		dex.DefineStep(AnswerRoundCandidates{}),
		dex.DefineStep(PayClaim{}),
		dex.DefineStep(CloseClaim{}),
		dex.DefineStep(EscalateClaim{}),
	}
}

func (flow *ClaimDecisionFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitClaimWithdrawal, nil),
		dex.DefineRPC(flow.SubmitReviewerDecision, nil),
		dex.DefineRPC(flow.GetCurrentRoundID, nil),
		dex.DefineRPC(flow.GetDexSummary, nil),
		dex.DefineRPC(flow.GetDexDisplay, nil),
	}
}

func (*ClaimDecisionFlow) GetDexSummary(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ClaimDecisionFlow) GetDexDisplay(_ dex.Context, _ dex.None) (*dex.RPCResult[map[string]any], error) {
	return &dex.RPCResult[map[string]any]{Output: map[string]any{}}, nil
}

func (*ClaimDecisionFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{RoundWindows, RoundCandidates, RoundOutcomes, CurrentRoundID},
		Channels:   []dex.ChannelDef{RoundWakeups},
	}
}

// RoundID returns the round ID of a round number.
func RoundID(roundNumber int) string {
	return fmt.Sprintf("round-%d", roundNumber)
}

// RoundLocks returns the round's locks: its instances of RoundWindows and RoundCandidates.
func RoundLocks(roundID string) []dex.AttributeLock {
	return []dex.AttributeLock{
		dex.LockAttributeMap(RoundWindows, roundID),
		dex.LockAttributeMap(RoundCandidates, roundID),
	}
}

func roundLoads(roundID string) []dex.AttributeMapLoad {
	return []dex.AttributeMapLoad{RoundWindows.Load(roundID), RoundCandidates.Load(roundID)}
}

// RoundInvokeOptions returns the options of a submission call: the named round's locks and loads.
func RoundInvokeOptions(roundID string) dex.RPCInvokeOptions {
	return dex.RPCInvokeOptions{
		LockAttributeMapInstances: RoundLocks(roundID),
		LoadAttributeMapInstances: roundLoads(roundID),
	}
}

// SubmitClaimWithdrawalWithRoundLocks submits a withdrawal under the locks and loads of the round it names.
// It returns SubmissionReceived, or SubmissionRoundClosed for a closed or unknown round of an active Flow.
// A retry with the same requestID returns the recorded result while the Flow ID names the same run
// and Dex retains that request. This SDK cannot pin the run, so do not reuse the Flow ID while a late
// retry can arrive. A new request to a closed Flow, and an exhausted lock wait, return the client error.
func SubmitClaimWithdrawalWithRoundLocks(
	ctx context.Context, client *dex.Client, flowID string, requestID string, withdrawal ClaimWithdrawal,
) (string, error) {
	return submitWithRoundLocks(ctx, client, flowID, requestID, NewClaimDecisionFlow().SubmitClaimWithdrawal, withdrawal.RoundID, withdrawal)
}

// SubmitReviewerDecisionWithRoundLocks submits a reviewer decision under the locks and loads of the round it names.
// It returns the same results and errors as SubmitClaimWithdrawalWithRoundLocks.
func SubmitReviewerDecisionWithRoundLocks(
	ctx context.Context, client *dex.Client, flowID string, requestID string, decision ReviewerDecision,
) (string, error) {
	return submitWithRoundLocks(ctx, client, flowID, requestID, NewClaimDecisionFlow().SubmitReviewerDecision, decision.RoundID, decision)
}

func submitWithRoundLocks(
	ctx context.Context, client *dex.Client, flowID string, requestID string, rpc any, roundID string, submission any,
) (string, error) {
	options := RoundInvokeOptions(roundID)
	options.RequestID = &requestID
	var outcome string
	err := client.InvokeRPCWithOptions(ctx, flowID, rpc, submission, &outcome, options)
	return outcome, err
}

// SubmitClaimWithdrawal admits the claimant's withdrawal into the named round.
// It returns SubmissionRoundClosed when that round is closed or unknown.
// Call it only through SubmitClaimWithdrawalWithRoundLocks, which takes the round's locks.
//
// dex:invocation-load attribute-map:roundWindows
// dex:invocation-load attribute-map:roundCandidates
func (*ClaimDecisionFlow) SubmitClaimWithdrawal(ctx dex.Context, withdrawal ClaimWithdrawal) (*dex.RPCResult[string], error) {
	key := CandidateKey{RoundID: withdrawal.RoundID, EventType: EventWithdrawal, EventID: withdrawal.EventID}
	return admitCandidate(ctx, key, withdrawalRank)
}

// SubmitReviewerDecision admits a reviewer's approval or denial into the named round.
// It returns SubmissionRoundClosed when that round is closed or unknown.
// Call it only through SubmitReviewerDecisionWithRoundLocks, which takes the round's locks.
//
// dex:invocation-load attribute-map:roundWindows
// dex:invocation-load attribute-map:roundCandidates
func (*ClaimDecisionFlow) SubmitReviewerDecision(ctx dex.Context, decision ReviewerDecision) (*dex.RPCResult[string], error) {
	eventType := EventDenial
	if decision.Approved {
		eventType = EventApproval
	}
	key := CandidateKey{RoundID: decision.RoundID, EventType: eventType, EventID: decision.EventID}
	return admitCandidate(ctx, key, reviewerDecisionRank)
}

// GetCurrentRoundID returns the ID of the latest round, or an empty string before the first opens.
func (*ClaimDecisionFlow) GetCurrentRoundID(ctx dex.Context, _ dex.None) (*dex.RPCResult[string], error) {
	roundID, err := CurrentRoundID.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[string]{Output: ""}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[string]{Output: roundID}, nil
}

// admitCandidate appends one candidate while its round is open, under the round's locks.
// The answer confirms admission only; the arbitration Step decides the outcome.
func admitCandidate(ctx dex.Context, key CandidateKey, rank int) (*dex.RPCResult[string], error) {
	window, err := readRoundWindow(ctx, key.RoundID)
	if err != nil {
		return nil, err
	}
	if window != RoundWindowOpen {
		return &dex.RPCResult[string]{Output: SubmissionRoundClosed}, nil
	}
	candidates, err := readRoundCandidates(ctx, key.RoundID)
	if err != nil {
		return nil, err
	}
	for _, candidate := range candidates {
		if candidate.Key == key {
			// A retried submission adds nothing.
			return &dex.RPCResult[string]{Output: SubmissionReceived}, nil
		}
	}
	candidates = append(candidates, RoundCandidate{
		Key:            key,
		PayloadRef:     key.EventID,
		Rank:           rank,
		AdmissionOrder: len(candidates) + 1,
	})
	if err := RoundCandidates.Set(ctx, key.RoundID, candidates); err != nil {
		return nil, err
	}
	if len(candidates) == 1 {
		// The first candidate wakes the arbitration wait; later admissions only append.
		if err := RoundWakeups.Publish(ctx, key.RoundID, nil); err != nil {
			return nil, err
		}
	}
	return &dex.RPCResult[string]{Output: SubmissionReceived}, nil
}

// readRoundWindow returns RoundWindowClosed for a round that was never opened.
func readRoundWindow(ctx dex.Context, roundID string) (string, error) {
	window, err := RoundWindows.Get(ctx, roundID)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return RoundWindowClosed, nil
	}
	return window, err
}

// readRoundCandidates returns no candidates for a round that has none yet.
func readRoundCandidates(ctx dex.Context, roundID string) ([]RoundCandidate, error) {
	candidates, err := RoundCandidates.Get(ctx, roundID)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return nil, nil
	}
	return candidates, err
}

// roundStepOptions locks and loads the round for Execute, and stores its writes before the next Step runs.
func roundStepOptions(roundID string) *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteLockAttributes:            RoundLocks(roundID),
		ExecuteLoadAttributeMapInstances: roundLoads(roundID),
		ExecuteDurability:                dex.StepDurabilitySync,
	}
}

// arbitrationStepOptions adds a short retry budget and the failure route to the round's options.
func arbitrationStepOptions(roundID string) *dex.StepOptions {
	options := roundStepOptions(roundID)
	options.ExecuteRetry = &dex.RetryPolicy{
		InitialInterval: arbitrationRetryInterval,
		MaximumAttempts: arbitrationMaxAttempts,
		TotalDuration:   arbitrationRetryBudget,
	}
	options.ExecuteMethodTimeout = arbitrationMethodTimeout
	options.ExecuteFailure = dex.ProceedToOnExecuteFailure(RecoverDecisionRound{}, roundStepOptions(roundID))
	return options
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Starts the claim review with its first decision round."
type StartClaimReview struct {
	dex.StepDefaultsNoWaitFor[ClaimReview]
}

func (StartClaimReview) Execute(_ dex.Context, review ClaimReview) (*dex.StepDecision, error) {
	firstRound := DecisionRound{
		ClaimID:         review.ClaimID,
		RoundNumber:     1,
		RoundID:         RoundID(1),
		FailArbitration: review.FailArbitration,
	}
	return dex.GoTo(OpenDecisionRound{}, firstRound, dex.WithStepOptions(roundStepOptions(firstRound.RoundID))), nil
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Opens the round's window under the round's locks and starts its arbitration wait."
type OpenDecisionRound struct {
	dex.StepDefaultsNoWaitFor[DecisionRound]
}

func (OpenDecisionRound) Execute(ctx dex.Context, round DecisionRound) (*dex.StepDecision, error) {
	if err := RoundWindows.Set(ctx, round.RoundID, RoundWindowOpen); err != nil {
		return nil, err
	}
	if err := CurrentRoundID.Set(ctx, round.RoundID); err != nil {
		return nil, err
	}
	return dex.GoTo(ArbitrateDecisionRound{}, round, dex.WithStepOptions(arbitrationStepOptions(round.RoundID))), nil
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Waits for the round's wake-up or deadline, closes the round, and picks the highest-ranked candidate."
type ArbitrateDecisionRound struct{ dex.StepDefaults }

func (ArbitrateDecisionRound) WaitFor(_ dex.Context, round DecisionRound) (*dex.Wait, error) {
	return dex.AnyOf(
		dex.Timer(ReviewRoundDeadline),
		RoundWakeups.ForOne(round.RoundID),
	), nil
}

func (ArbitrateDecisionRound) Execute(ctx dex.Context, round DecisionRound) (*dex.StepDecision, error) {
	window, err := readRoundWindow(ctx, round.RoundID)
	if err != nil {
		return nil, err
	}
	if window != RoundWindowOpen {
		return dex.DeadEnd(), nil
	}
	// While the Flow is active, a later submission for this round gets SubmissionRoundClosed.
	if err := RoundWindows.Set(ctx, round.RoundID, RoundWindowClosed); err != nil {
		return nil, err
	}
	candidates, err := readRoundCandidates(ctx, round.RoundID)
	if err != nil {
		return nil, err
	}
	outcome := decideRound(round, candidates)
	if err := RoundOutcomes.Set(ctx, round.RoundID, outcome); err != nil {
		return nil, err
	}
	// Failing after the staged writes shows that a failed attempt commits none of them.
	if round.FailArbitration {
		return nil, errArbitrationFailed
	}
	return dex.GoTo(AnswerRoundCandidates{}, outcome), nil
}

// decideRound picks the lowest rank; the earlier admission breaks a tie.
// With no candidate, the decision is the deadline branch.
func decideRound(round DecisionRound, candidates []RoundCandidate) RoundOutcome {
	outcome := RoundOutcome{
		ClaimID: round.ClaimID, RoundNumber: round.RoundNumber, Decision: DecisionDeadline, Answers: []CandidateAnswer{},
	}
	if len(candidates) == 0 {
		return outcome
	}
	ranked := append([]RoundCandidate(nil), candidates...)
	sort.SliceStable(ranked, func(left, right int) bool {
		if ranked[left].Rank != ranked[right].Rank {
			return ranked[left].Rank < ranked[right].Rank
		}
		return ranked[left].AdmissionOrder < ranked[right].AdmissionOrder
	})
	winner := ranked[0].Key
	outcome.Decision = winner.EventType
	for _, candidate := range candidates {
		answer := AnswerNotChosen
		if candidate.Key == winner {
			answer = AnswerChosen
		}
		outcome.Answers = append(outcome.Answers, CandidateAnswer{Key: candidate.Key, Answer: answer})
	}
	return outcome
}

// dex:group group-id:recover group-label:"Recover"
// dex:explanation text:"After arbitration exhausts its retries, closes the round and records the failure for every candidate."
type RecoverDecisionRound struct {
	dex.StepDefaultsNoWaitFor[DecisionRound]
}

func (RecoverDecisionRound) Execute(ctx dex.Context, round DecisionRound) (*dex.StepDecision, error) {
	window, err := readRoundWindow(ctx, round.RoundID)
	if err != nil {
		return nil, err
	}
	if window != RoundWindowOpen {
		return dex.DeadEnd(), nil
	}
	if err := RoundWindows.Set(ctx, round.RoundID, RoundWindowClosed); err != nil {
		return nil, err
	}
	candidates, err := readRoundCandidates(ctx, round.RoundID)
	if err != nil {
		return nil, err
	}
	outcome := RoundOutcome{
		ClaimID: round.ClaimID, RoundNumber: round.RoundNumber, Decision: DecisionArbitrationFailed,
		Answers: make([]CandidateAnswer, 0, len(candidates)),
	}
	for _, candidate := range candidates {
		outcome.Answers = append(outcome.Answers, CandidateAnswer{Key: candidate.Key, Answer: AnswerRoundFailed})
	}
	if err := RoundOutcomes.Set(ctx, round.RoundID, outcome); err != nil {
		return nil, err
	}
	return dex.GoTo(AnswerRoundCandidates{}, outcome), nil
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Sends every candidate's answer without holding a lock, then routes on the round's decision."
type AnswerRoundCandidates struct {
	dex.StepDefaultsNoWaitFor[RoundOutcome]
}

func (AnswerRoundCandidates) Execute(_ dex.Context, outcome RoundOutcome) (*dex.StepDecision, error) {
	for _, answer := range outcome.Answers {
		sendCandidateAnswer(answer)
	}
	switch outcome.Decision {
	case EventApproval:
		return dex.GoTo(PayClaim{}, outcome), nil
	case EventWithdrawal, EventDenial:
		return dex.GoTo(CloseClaim{}, outcome), nil
	case DecisionDeadline:
		if outcome.RoundNumber < MaxReviewRounds {
			next := outcome.RoundNumber + 1
			nextRound := DecisionRound{ClaimID: outcome.ClaimID, RoundNumber: next, RoundID: RoundID(next)}
			return dex.GoTo(OpenDecisionRound{}, nextRound, dex.WithStepOptions(roundStepOptions(nextRound.RoundID))), nil
		}
	}
	return dex.GoTo(EscalateClaim{}, outcome), nil
}

// sendCandidateAnswer logs in place of a notification. Key a real one by claim ID plus candidate key.
// A Step retry can send again, so the receiver deduplicates.
func sendCandidateAnswer(answer CandidateAnswer) {
	slog.Info("answer claim event",
		"roundId", answer.Key.RoundID,
		"eventType", answer.Key.EventType,
		"eventId", answer.Key.EventID,
		"answer", answer.Answer,
	)
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the approved claim."
type PayClaim struct {
	dex.StepDefaultsNoWaitFor[RoundOutcome]
}

func (PayClaim) Execute(_ dex.Context, outcome RoundOutcome) (*dex.StepDecision, error) {
	return dex.GracefulComplete(outcome), nil
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the withdrawn or denied claim."
type CloseClaim struct {
	dex.StepDefaultsNoWaitFor[RoundOutcome]
}

func (CloseClaim) Execute(_ dex.Context, outcome RoundOutcome) (*dex.StepDecision, error) {
	return dex.GracefulComplete(outcome), nil
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with a claim that no round decided."
type EscalateClaim struct {
	dex.StepDefaultsNoWaitFor[RoundOutcome]
}

func (EscalateClaim) Execute(_ dex.Context, outcome RoundOutcome) (*dex.StepDecision, error) {
	return dex.GracefulComplete(outcome), nil
}

var _ dex.Flow = (*ClaimDecisionFlow)(nil)
