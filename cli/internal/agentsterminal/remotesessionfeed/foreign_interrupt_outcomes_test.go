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
	snapshot *dexagents.AgentSnapshot
	event    string
	// isTurnless sends the event without a turn, as older sessions may.
	isTurnless bool
	eventsOff  bool
	waitPast   bool
	// timer fires the loop's deadline timer without a new snapshot.
	timer bool
	// turnEnd delivers turn 1's turn_failed event.
	turnEnd bool
	leave   bool
	want    []sessionfeed.InterruptResolved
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

// questionDeclinedText is what Python and TypeScript sessions record for a declined question.
const questionDeclinedText = "The user declined to answer."

// foreignRecord builds the publish call's record; an empty reason means none.
func foreignRecord(status dexagents.ToolCallStatus, reason dexagents.ToolCallCancellationReason, answers ...dexagents.QuestionAnswer) dexagents.AgentToolCall {
	record := dexagents.AgentToolCall{ToolCallID: "call-1", TurnID: "turn-1", ToolName: "publish", Status: status, RequiresApproval: true, InputAnswers: answers}
	if reason != "" {
		record.CancellationReason = &reason
	}
	return record
}

func rejectedWithText(text string) dexagents.AgentToolCall {
	record := foreignRecord(dexagents.ToolCallStatusRejected, "")
	record.RejectionMessage = &text
	return record
}

func foreignSnapshot(record dexagents.AgentToolCall, pending ...dexagents.AgentInterrupt) *dexagents.AgentSnapshot {
	snapshot := snapshotOf(runningState("turn-1", 0), message(1, "turn-1", dexagents.MessageRoleUser, "a"))
	snapshot.PendingInterrupts = pending
	snapshot.ToolCalls = []dexagents.AgentToolCall{record}
	return &snapshot
}

func withoutRecords(snapshot *dexagents.AgentSnapshot) *dexagents.AgentSnapshot {
	snapshot.ToolCalls = nil
	return snapshot
}

func resolvedByOther(interruptID string, resolution sessionfeed.InterruptResolution, resolverName string) []sessionfeed.InterruptResolved {
	return []sessionfeed.InterruptResolved{{InterruptID: interruptID, Resolution: resolution, ResolvedBy: otherClientOrigin, ResolverName: resolverName}}
}

func withdrawnSilently(interruptID string) []sessionfeed.InterruptResolved {
	return []sessionfeed.InterruptResolved{{InterruptID: interruptID, Resolution: sessionfeed.InterruptWithdrawn}}
}

// Another client's resolution shows the interrupt's own outcome, or closes without a claim.
func TestForeignInterruptOutcomes(t *testing.T) {
	awaitingApproval := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, "")
	handedBack := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, dexagents.ToolCallCancellationReasonTurnCancelled)
	approved := foreignRecord(dexagents.ToolCallStatusApproved, "")
	rejected := rejectedWithText(questionDeclinedText)
	plainRejected := foreignRecord(dexagents.ToolCallStatusRejected, "")
	reasonedRejected := rejectedWithText("too risky")
	deadlinePassed := rejectedWithText(dexagents.ApprovalDeadlinePassed)
	steered := foreignRecord(dexagents.ToolCallStatusRejected, dexagents.ToolCallCancellationReasonSteered)
	turnCancelled := foreignRecord(dexagents.ToolCallStatusRejected, dexagents.ToolCallCancellationReasonTurnCancelled)
	awaitingAnswer := foreignRecord(dexagents.ToolCallStatusAwaitingAnswer, "")
	rejectedAfterAnswer := foreignRecord(dexagents.ToolCallStatusRejected, "",
		dexagents.QuestionAnswer{InterruptID: "call-1-input-1", Question: "Which branch?", Answer: "main", Resolution: dexagents.QuestionResolutionAnswered})
	rejectedAfterAnswer.RejectionMessage = rejected.RejectionMessage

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
		{name: "approved record settles at the timer without a new snapshot", steps: []foreignStep{
			{snapshot: foreignSnapshot(approved)},
			{timer: true},
			{waitPast: true, timer: true, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		{name: "follow-up evidence survives a later declined record", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingAnswer, foreignQuestion)},
			{snapshot: foreignSnapshot(rejected)},
			{waitPast: true, snapshot: foreignSnapshot(rejected), want: append(
				resolvedByOther("call-1", sessionfeed.InterruptApproved, ""),
				resolvedByOther("call-1-input-1", sessionfeed.InterruptDeclined, "")...)},
		}},
		{name: "evidence survives the record leaving the snapshot", steps: []foreignStep{
			{snapshot: foreignSnapshot(approved)},
			{snapshot: withoutRecords(foreignSnapshot(approved))},
			{waitPast: true, timer: true, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		{name: "evidence settles at once when live events turn off", steps: []foreignStep{
			{snapshot: foreignSnapshot(approved)},
			{eventsOff: true, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "")},
		}},
		// A rejection without text is the approval's own: follow-up declines always record text.
		{name: "plain rejection without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(plainRejected), want: resolvedByOther("call-1", sessionfeed.InterruptRejected, "")},
		}},
		{name: "plain rejection whose event never came", steps: []foreignStep{
			{snapshot: foreignSnapshot(plainRejected)},
			{waitPast: true, snapshot: foreignSnapshot(plainRejected), want: resolvedByOther("call-1", sessionfeed.InterruptRejected, "")},
		}},
		{name: "rejection with text without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(reasonedRejected), want: withdrawnSilently("call-1")},
		}},
		{name: "passed approval deadline without events", steps: []foreignStep{
			{eventsOff: true},
			{snapshot: foreignSnapshot(deadlinePassed), want: withdrawnSilently("call-1")},
		}},
		// An event without a turn still settles an ID only one turn used.
		{name: "turnless event, then snapshot", steps: []foreignStep{
			{event: approvedByAliceEvent, isTurnless: true},
			{snapshot: foreignSnapshot(awaitingApproval), want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
		}},
		{name: "snapshot, then turnless event", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{event: rejectedByBobEvent, isTurnless: true, want: resolvedByOther("call-1", sessionfeed.InterruptRejected, "Bob")},
		}},
		// A known turn end is the weakest evidence; a matching event within the wait still wins.
		{name: "turn end without the approval event", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{turnEnd: true},
			{waitPast: true, timer: true, want: withdrawnSilently("call-1")},
		}},
		{name: "turn end, then the approval event within the wait", steps: []foreignStep{
			{snapshot: foreignSnapshot(awaitingApproval)},
			{turnEnd: true},
			{event: approvedByAliceEvent, want: resolvedByOther("call-1", sessionfeed.InterruptApproved, "Alice")},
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
				if step.waitPast {
					harness.now = harness.now.Add(harness.feed.timings.TurnEndEventWait + time.Second)
				}
				if step.eventsOff {
					harness.model.isEventsAvailable = false
					harness.model.trySettle()
					harness.model.settleDueInterrupts()
				}
				if step.timer {
					harness.model.settleDueInterrupts()
				}
				if step.turnEnd {
					harness.model.applyEvent(endEvent("turn-1", "turn_failed", `{"error":"boom"}`))
				}
				switch {
				case step.event != "" && step.isTurnless:
					harness.model.applyEvent(turnlessEvent(step.event))
				case step.event != "":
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

func turnTwoSnapshot(record dexagents.AgentToolCall, pending ...dexagents.AgentInterrupt) dexagents.AgentSnapshot {
	snapshot := snapshotOf(runningState("turn-2", 1),
		message(1, "turn-1", dexagents.MessageRoleUser, "a"),
		message(2, "turn-2", dexagents.MessageRoleUser, "b"))
	record.TurnID = "turn-2"
	snapshot.PendingInterrupts = pending
	snapshot.ToolCalls = []dexagents.AgentToolCall{record}
	return snapshot
}

func turnlessEvent(payload string) dexagents.AgentEvent {
	return dexagents.AgentEvent{Type: "interrupt_resolved", Attempt: 1, Payload: payload}
}

// A reused tool call ID cannot consume the previous turn's late event.
func TestReusedToolCallIDInALaterTurn(t *testing.T) {
	awaitingApproval := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, "")
	// showTurnTwo leaves turn 1's approval undecided, then shows turn 2's with the same ID.
	showTurnTwo := func(t *testing.T) *modelHarness {
		harness := newModelHarness(t)
		startTurnOne(harness)
		harness.applySnapshot(*foreignSnapshot(awaitingApproval, foreignApproval))
		harness.drain()
		harness.applySnapshot(*foreignSnapshot(awaitingApproval))
		require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](harness.drain()))
		harness.model.applyEvent(endEvent("turn-1", "turn_completed", `{}`))
		harness.applySnapshot(turnTwoSnapshot(awaitingApproval, foreignApproval))
		updates := harness.drain()
		closed := updateIndex(t, updates, "turn 1's prompt closes", func(update sessionfeed.SessionUpdate) bool {
			resolved, isResolved := update.(sessionfeed.InterruptResolved)
			return isResolved && resolved == sessionfeed.InterruptResolved{InterruptID: "call-1", Resolution: sessionfeed.InterruptWithdrawn}
		})
		requested := updateIndex(t, updates, "turn 2's prompt", func(update sessionfeed.SessionUpdate) bool {
			_, isApproval := update.(sessionfeed.ApprovalRequested)
			return isApproval
		})
		require.Less(t, closed, requested)
		return harness
	}
	turnTwoRejected := resolvedByOther("call-1", sessionfeed.InterruptRejected, "Bob")

	for _, testCase := range []struct {
		name     string
		oldEvent dexagents.AgentEvent
		// isAfterLeaving delivers the old event after turn 2's approval left the snapshot.
		isAfterLeaving bool
	}{
		{name: "old event with its turn", oldEvent: endEvent("turn-1", "interrupt_resolved", approvedByAliceEvent)},
		{name: "turnless old event before turn 2's approval leaves", oldEvent: turnlessEvent(approvedByAliceEvent)},
		{name: "turnless old event after turn 2's approval leaves", oldEvent: turnlessEvent(approvedByAliceEvent), isAfterLeaving: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			harness := showTurnTwo(t)
			// Turn 2's approval waits for its answer past every wait.
			harness.now = harness.now.Add(harness.feed.timings.TurnEndEventWait + time.Second)
			harness.applySnapshot(turnTwoSnapshot(awaitingApproval, foreignApproval))
			harness.model.settleDueInterrupts()
			if !testCase.isAfterLeaving {
				harness.model.applyEvent(testCase.oldEvent)
				require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](harness.drain()), "turn 1's late event")
			}
			// Another client rejects turn 2's approval; only turn 2's event decides it.
			harness.applySnapshot(turnTwoSnapshot(awaitingApproval))
			require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](harness.drain()))
			if testCase.isAfterLeaving {
				harness.model.applyEvent(testCase.oldEvent)
				require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](harness.drain()), "turn 1's late event")
			}
			harness.model.applyEvent(endEvent("turn-2", "interrupt_resolved", rejectedByBobEvent))
			require.Equal(t, turnTwoRejected, updatesOfType[sessionfeed.InterruptResolved](harness.drain()))
		})
	}
}

// A turnless event for a waiting prompt settles it while the next turn waits for the previous end.
func TestTurnlessEventSettlesItsPromptWhileThePreviousTurnSettles(t *testing.T) {
	harness := newModelHarness(t)
	startTurnOne(harness)
	harness.applySnapshot(*foreignSnapshot(foreignRecord(dexagents.ToolCallStatusAwaitingApproval, ""), foreignApproval))
	harness.applySnapshot(*foreignSnapshot(rejectedWithText("too risky")))
	harness.drain()
	// Turn 1's end event is missed, so the next turn's snapshot waits.
	harness.applySnapshot(snapshotOf(runningState("turn-2", 1),
		message(1, "turn-1", dexagents.MessageRoleUser, "a"),
		message(2, "turn-2", dexagents.MessageRoleUser, "b")))
	require.Empty(t, updatesOfType[sessionfeed.TurnStarted](harness.drain()), "turn 2 waits")
	harness.model.applyEvent(turnlessEvent(rejectedByBobEvent))
	require.Equal(t, resolvedByOther("call-1", sessionfeed.InterruptRejected, "Bob"), updatesOfType[sessionfeed.InterruptResolved](harness.drain()))
	harness.now = harness.now.Add(harness.feed.timings.TurnEndEventWait + time.Second)
	harness.model.trySettle()
	harness.model.settleDueInterrupts()
	updates := harness.drain()
	require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](updates), "settled once")
	require.NotEmpty(t, updatesOfType[sessionfeed.TurnStarted](updates), "turn 2 starts after the wait")
}

// An approval still applying when its turn ends closes without a claim after the wait.
func TestUndecidedApprovalWhenItsTurnEnds(t *testing.T) {
	harness := newModelHarness(t)
	startTurnOne(harness)
	awaitingApproval := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, "")
	harness.applySnapshot(*foreignSnapshot(awaitingApproval, foreignApproval))
	harness.applySnapshot(*foreignSnapshot(awaitingApproval))
	harness.drain()
	harness.model.applyEvent(endEvent("turn-1", "turn_failed", `{"error":"boom"}`))
	ended := snapshotOf(idleState(1), message(1, "turn-1", dexagents.MessageRoleUser, "a"))
	ended.ToolCalls = []dexagents.AgentToolCall{awaitingApproval}
	harness.applySnapshot(ended)
	require.Empty(t, updatesOfType[sessionfeed.InterruptResolved](harness.drain()), "the event may still come")
	wait, hasWait := harness.model.nextUndecidedInterruptDeadline(harness.now)
	require.True(t, hasWait, "the loop wakes at the deadline")
	require.Equal(t, harness.feed.timings.TurnEndEventWait, wait)
	harness.now = harness.now.Add(wait)
	harness.model.settleDueInterrupts()
	require.Equal(t, withdrawnSilently("call-1"), updatesOfType[sessionfeed.InterruptResolved](harness.drain()))
}
