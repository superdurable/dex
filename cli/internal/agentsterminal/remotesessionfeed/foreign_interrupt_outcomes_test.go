// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
)

// foreignStep is one input the model reads, and the resolutions it must show
// right after it.
type foreignStep struct {
	snapshot  *dexagents.AgentSnapshot
	event     string
	eventsOff bool
	waitPast  bool
	leave     bool
	want      []sessionfeed.InterruptResolved
}

var (
	foreignApproval = dexagents.AgentInterrupt{InterruptID: "call-1", Kind: dexagents.InterruptKindToolApproval, ToolCallID: "call-1", ToolName: "publish"}
	foreignQuestion = dexagents.AgentInterrupt{InterruptID: "call-1-input-1", Kind: dexagents.InterruptKindQuestion, ToolCallID: "call-1", ToolName: "publish"}
	askUserQuestion = dexagents.AgentInterrupt{InterruptID: "call-1", Kind: dexagents.InterruptKindQuestion, ToolCallID: "call-1", ToolName: "ask_user"}
)

const (
	approvedByAliceEvent  = `{"interrupt_id":"call-1","kind":"tool_approval","approved":true,"answered":false,"cancellation_reason":null,"resolver_name":"Alice"}`
	rejectedByBobEvent    = `{"interrupt_id":"call-1","kind":"tool_approval","approved":false,"answered":false,"cancellation_reason":null,"resolver_name":"Bob"}`
	steeredAwayEvent      = `{"interrupt_id":"call-1","kind":"tool_approval","approved":false,"answered":false,"cancellation_reason":"steered"}`
	turnCancelledEvent    = `{"interrupt_id":"call-1","kind":"tool_approval","approved":false,"answered":false,"cancellation_reason":"turn_cancelled"}`
	questionDeclinedEvent = `{"interrupt_id":"call-1-input-1","kind":"question","approved":false,"answered":false,"cancellation_reason":null,"resolver_name":"Bob"}`
	askUserAnsweredEvent  = `{"interrupt_id":"call-1","kind":"question","approved":true,"answered":true,"cancellation_reason":null,"resolver_name":"Bob"}`
)

// foreignRecord builds the publish call's record; an empty reason means none.
func foreignRecord(status dexagents.ToolCallStatus, reason dexagents.ToolCallCancellationReason, answers ...dexagents.QuestionAnswer) dexagents.AgentToolCall {
	record := dexagents.AgentToolCall{ToolCallID: "call-1", TurnID: "turn-1", ToolName: "publish", Status: status, RequiresApproval: true, InputAnswers: answers}
	if reason != "" {
		record.CancellationReason = &reason
	}
	return record
}

func foreignSnapshot(record dexagents.AgentToolCall, pending ...dexagents.AgentInterrupt) *dexagents.AgentSnapshot {
	snapshot := snapshotOf(runningState("turn-1", 0), message(1, "turn-1", dexagents.MessageRoleUser, "a"))
	snapshot.PendingInterrupts = pending
	snapshot.ToolCalls = []dexagents.AgentToolCall{record}
	return &snapshot
}

func resolvedByOther(interruptID string, resolution sessionfeed.InterruptResolution, resolverName string) []sessionfeed.InterruptResolved {
	return []sessionfeed.InterruptResolved{{InterruptID: interruptID, Resolution: resolution, ResolvedBy: otherClientOrigin, ResolverName: resolverName}}
}

func withdrawnSilently(interruptID string) []sessionfeed.InterruptResolved {
	return []sessionfeed.InterruptResolved{{InterruptID: interruptID, Resolution: sessionfeed.InterruptWithdrawn}}
}

// Another client's resolution shows the interrupt's own outcome: from its
// interrupt_resolved event in either arrival order, else from a decisive
// record once events are off or the wait for the event ran out.
func TestForeignInterruptOutcomes(t *testing.T) {
	awaitingApproval := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, "")
	handedBack := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, dexagents.ToolCallCancellationReasonTurnCancelled)
	approved := foreignRecord(dexagents.ToolCallStatusApproved, "")
	rejected := foreignRecord(dexagents.ToolCallStatusRejected, "")
	steered := foreignRecord(dexagents.ToolCallStatusRejected, dexagents.ToolCallCancellationReasonSteered)
	turnCancelled := foreignRecord(dexagents.ToolCallStatusRejected, dexagents.ToolCallCancellationReasonTurnCancelled)
	awaitingAnswer := foreignRecord(dexagents.ToolCallStatusAwaitingAnswer, "")
	rejectedAfterAnswer := foreignRecord(dexagents.ToolCallStatusRejected, "",
		dexagents.QuestionAnswer{InterruptID: "call-1-input-1", Question: "Which branch?", Answer: "main", Resolution: dexagents.QuestionResolutionAnswered})

	for _, testCase := range []struct {
		name    string
		pending dexagents.AgentInterrupt
		steps   []foreignStep
	}{
		// Case 1: resolve_interrupt removed the interrupt; the decision is not applied yet.
		{name: "intermediate snapshot, then the event", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{event: approvedByAliceEvent, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
			{snapshot: foreignSnapshot(approved)},
		}},
		{name: "event, then intermediate snapshot", steps: []foreignStep{
			{event: approvedByAliceEvent},
			{snapshot: foreignSnapshot(awaitingApproval), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "intermediate snapshot waits past the event wait", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{waitPast: true, snapshot: foreignSnapshot(awaitingApproval)},
			{event: rejectedByBobEvent, want: resolvedByOther("call-1", sessionfeed.InterruptRejected, "Bob")},
		}},
		{name: "intermediate snapshot without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(awaitingApproval)},
			{snapshot: foreignSnapshot(approved), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		// Case 2: cancel_turn hands a submitted decision back to its wait.
		{name: "cancel_turn handoff, then the approval", steps: []foreignStep{
			{snapshot: foreignSnapshot(handedBack)},
			{event: approvedByAliceEvent, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "cancel_turn handoff, then the rejection", steps: []foreignStep{
			{snapshot: foreignSnapshot(handedBack)},
			{event: rejectedByBobEvent, want: resolvedByOther("call-1", sessionfeed.InterruptRejected, "Bob")},
		}},
		{name: "approval event, then cancel_turn handoff", steps: []foreignStep{
			{event: approvedByAliceEvent},
			{snapshot: foreignSnapshot(handedBack), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "cancel_turn handoff without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(handedBack)},
			{snapshot: foreignSnapshot(approved), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		// Case 3: steering or cancel_turn withdrew the approval.
		{name: "steered event, then snapshot", steps: []foreignStep{
			{event: steeredAwayEvent},
			{snapshot: foreignSnapshot(steered), want: withdrawnSilently("call-1")},
		}},
		{name: "steered snapshot, then event", steps: []foreignStep{
			{snapshot: foreignSnapshot(steered)},
			{event: steeredAwayEvent, want: withdrawnSilently("call-1")},
		}},
		{name: "turn cancelled event, then snapshot", steps: []foreignStep{
			{event: turnCancelledEvent},
			{snapshot: foreignSnapshot(turnCancelled), want: withdrawnSilently("call-1")},
		}},
		{name: "steered snapshot without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(steered), want: withdrawnSilently("call-1")},
		}},
		// Case 4: Alice approved; Bob declined the tool's follow-up question.
		{name: "declined follow-up, then the approval event", steps: []foreignStep{
			{snapshot: foreignSnapshot(rejected)},
			{event: questionDeclinedEvent},
			{event: approvedByAliceEvent, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "approval event, then declined follow-up", steps: []foreignStep{
			{event: approvedByAliceEvent},
			{snapshot: foreignSnapshot(rejected), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "declined follow-up whose approval event never came", steps: []foreignStep{
			{snapshot: foreignSnapshot(rejected)},
			{event: questionDeclinedEvent},
			{waitPast: true, snapshot: foreignSnapshot(rejected), want: withdrawnSilently("call-1")},
			{event: approvedByAliceEvent},
		}},
		{name: "declined follow-up without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(rejected), want: withdrawnSilently("call-1")},
		}},
		{name: "declined later question after an answer, without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(rejectedAfterAnswer), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		// Case 5: the snapshot already shows the tool's follow-up question.
		{name: "follow-up question snapshot, then the approval event", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingAnswer, foreignQuestion)},
			{event: approvedByAliceEvent, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "approval event, then follow-up question snapshot", steps: []foreignStep{
			{event: approvedByAliceEvent},
			{snapshot: foreignSnapshot(awaitingAnswer, foreignQuestion), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "follow-up question snapshot without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(awaitingAnswer, foreignQuestion), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		// A missed event: a decisive record settles it once the wait ran out.
		{name: "approved record whose event never came", steps: []foreignStep{
			{snapshot: foreignSnapshot(approved)},
			{waitPast: true, snapshot: foreignSnapshot(approved), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
			{event: approvedByAliceEvent},
		}},
		{name: "held interrupt ends when the chat leaves the session", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{leave: true, want: withdrawnSilently("call-1")},
		}},
		// A question another client answered.
		{name: "answered question, snapshot first", pending: askUserQuestion, steps: []foreignStep{
			{snapshot: foreignSnapshot(foreignRecord(dexagents.ToolCallStatusAwaitingAnswer, ""))},
			{event: askUserAnsweredEvent, want: resolvedByOther("call-1", sessionfeed.InterruptAnswered, "Bob")},
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newModelHarness(t)
			startTurnOne(harness)
			pending := testCase.pending
			if pending.InterruptID == "" {
				pending = foreignApproval
			}
			startRecord := awaitingApproval
			if pending.Kind == dexagents.InterruptKindQuestion {
				startRecord = foreignRecord(dexagents.ToolCallStatusAwaitingAnswer, "")
			}
			harness.applySnapshot(*foreignSnapshot(startRecord, pending))
			harness.drain()
			for index, step := range testCase.steps {
				if step.eventsOff {
					harness.model.isEventsAvailable = false
				}
				if step.waitPast {
					harness.now = harness.now.Add(harness.feed.timings.TurnEndEventWait + time.Second)
				}
				if step.event != "" {
					harness.model.applyEvent(endEvent("turn-1", "interrupt_resolved", step.event))
				}
				if step.snapshot != nil {
					harness.applySnapshot(*step.snapshot)
				}
				if step.leave {
					harness.model.leave()
				}
				require.Equal(t, step.want, updatesOfType[sessionfeed.InterruptResolved](harness.drain()), "step %d", index)
			}
		})
	}
}
