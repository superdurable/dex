// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"encoding/json"
	"slices"
	"time"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
)

// interruptKey names one interrupt: frameworks may reuse a tool call ID in a later turn.
type interruptKey struct {
	turnID      string
	interruptID string
}

// shownInterrupt is a prompt on the screen and the turn it belongs to.
type shownInterrupt struct {
	interrupt dexagents.AgentInterrupt
	turnID    string
}

type undecidedInterrupt struct {
	shownInterrupt
	// eventDeadline ends the wait for the interrupt's own event.
	eventDeadline time.Time
	// recordEvidence is the strongest record outcome seen so far, or nil.
	recordEvidence *sessionfeed.InterruptResolution
}

// interruptTurnID uses the tool call's turn or falls back to the active turn.
func interruptTurnID(interrupt dexagents.AgentInterrupt, calls []dexagents.AgentToolCall, activeTurnID string) string {
	for _, call := range calls {
		if call.ToolCallID == interrupt.ToolCallID {
			return call.TurnID
		}
	}
	return activeTurnID
}

// endShownInterrupt takes a prompt off the pending list: a local answer
// reports at once, another client's waits as undecided.
func (model *sessionModel) endShownInterrupt(interruptID string) {
	shown := model.pendingInterrupts[interruptID]
	delete(model.pendingInterrupts, interruptID)
	if own, isOwn := model.ownResolutions[interruptID]; isOwn {
		delete(model.ownResolutions, interruptID)
		model.emit(sessionfeed.InterruptResolved{InterruptID: interruptID, Resolution: own})
		return
	}
	model.undecidedInterrupts[interruptID] = undecidedInterrupt{
		shownInterrupt: shown,
		eventDeadline:  model.feed.now().Add(model.feed.timings.TurnEndEventWait),
	}
}

// recordUndecidedEvidence keeps the record's outcome. An outcome that makes
// a claim is never replaced.
func (model *sessionModel) recordUndecidedEvidence(interruptID string, calls []dexagents.AgentToolCall, activeTurnID string) {
	undecided := model.undecidedInterrupts[interruptID]
	resolution, isDecided := recordedResolution(undecided.shownInterrupt, calls, activeTurnID)
	if !isDecided || (undecided.recordEvidence != nil && *undecided.recordEvidence != sessionfeed.InterruptWithdrawn) {
		return
	}
	undecided.recordEvidence = &resolution
	model.undecidedInterrupts[interruptID] = undecided
}

// settleDueInterrupts reports from events, and from record evidence once events are off or late.
func (model *sessionModel) settleDueInterrupts() {
	now := model.feed.now()
	for _, interruptID := range sortedInterruptIDs(model.undecidedInterrupts) {
		if model.reportResolutionFromEvent(interruptID) {
			continue
		}
		undecided := model.undecidedInterrupts[interruptID]
		if undecided.recordEvidence == nil || (model.isEventsAvailable && now.Before(undecided.eventDeadline)) {
			continue
		}
		model.reportForeignResolution(interruptID, *undecided.recordEvidence, "")
	}
}

// nextUndecidedInterruptDeadline returns the wait until an undecided
// interrupt with record evidence may settle, and whether there is one.
func (model *sessionModel) nextUndecidedInterruptDeadline(now time.Time) (time.Duration, bool) {
	var earliest time.Duration
	hasDeadline := false
	for _, undecided := range model.undecidedInterrupts {
		if undecided.recordEvidence == nil || !model.isEventsAvailable {
			continue
		}
		wait := max(undecided.eventDeadline.Sub(now), 0)
		if !hasDeadline || wait < earliest {
			earliest, hasDeadline = wait, true
		}
	}
	return earliest, hasDeadline
}

// closeUndecidedInterrupt reports an undecided interrupt now, with its best
// evidence or without a claim.
func (model *sessionModel) closeUndecidedInterrupt(interruptID string) {
	if model.reportResolutionFromEvent(interruptID) {
		return
	}
	resolution := sessionfeed.InterruptWithdrawn
	if evidence := model.undecidedInterrupts[interruptID].recordEvidence; evidence != nil {
		resolution = *evidence
	}
	model.reportForeignResolution(interruptID, resolution, "")
}

// interruptIDTurns keeps constant space per ID, however often later turns reuse it.
type interruptIDTurns struct {
	firstTurnID string
	lastTurnID  string
	isReused    bool
}

func (model *sessionModel) recordInterruptIDTurn(interruptID string, turnID string) {
	history, isKnown := model.interruptIDHistory[interruptID]
	if !isKnown {
		history.firstTurnID = turnID
	}
	history.isReused = history.isReused || (isKnown && history.firstTurnID != turnID)
	history.lastTurnID = turnID
	model.interruptIDHistory[interruptID] = history
}

// interruptResolvedEvent decodes an interrupt_resolved event and names its
// prompt. It returns false for a malformed event, or a turnless one whose
// ID no single turn showed.
func (model *sessionModel) interruptResolvedEvent(event dexagents.AgentEvent) (interruptKey, interruptResolvedPayload, bool) {
	var fields map[string]any
	var resolved interruptResolvedPayload
	if json.Unmarshal([]byte(event.Payload), &fields) != nil || json.Unmarshal([]byte(event.Payload), &resolved) != nil {
		return interruptKey{}, resolved, false
	}
	interruptID, isString := fields["interrupt_id"].(string)
	if !isString {
		return interruptKey{}, resolved, false
	}
	// A malformed name must not discard the outcome.
	resolved.ResolverName, _ = fields["resolver_name"].(string)
	key := interruptKey{interruptID: interruptID}
	if event.TurnID != nil {
		key.turnID = *event.TurnID
	}
	if key.turnID == "" {
		history, isShown := model.interruptIDHistory[interruptID]
		if !isShown || history.isReused {
			return key, resolved, false
		}
		key.turnID = history.firstTurnID
	}
	return key, resolved, true
}

// recordInterruptResolvedEvent keeps an event for its prompt and reports that prompt when it waits.
func (model *sessionModel) recordInterruptResolvedEvent(key interruptKey, payload interruptResolvedPayload) {
	if !model.isPromptOf(key) && model.isInterruptClosed(key) {
		return
	}
	model.resolvedByEvent[key] = payload
	model.reportResolutionFromEvent(key.interruptID)
}

// isPromptOf reports whether key names a prompt the screen shows now.
func (model *sessionModel) isPromptOf(key interruptKey) bool {
	if shown, isShown := model.pendingInterrupts[key.interruptID]; isShown && shown.turnID == key.turnID {
		return true
	}
	undecided, isUndecided := model.undecidedInterrupts[key.interruptID]
	return isUndecided && undecided.turnID == key.turnID
}

// isInterruptClosed reports an event no later prompt can use: its turn ended,
// or its turn already showed and closed this ID.
func (model *sessionModel) isInterruptClosed(key interruptKey) bool {
	history, isShown := model.interruptIDHistory[key.interruptID]
	return model.finishedTurns[key.turnID] || (isShown && history.lastTurnID == key.turnID)
}

// dropOwnerlessInterruptEvents forgets the kept events of an ended turn that no prompt uses.
func (model *sessionModel) dropOwnerlessInterruptEvents(turnID string) {
	for key := range model.resolvedByEvent {
		if key.turnID == turnID && !model.isPromptOf(key) {
			delete(model.resolvedByEvent, key)
		}
	}
}

// recordTurnEndEvidence gives each undecided prompt of an ended turn the weakest evidence.
func (model *sessionModel) recordTurnEndEvidence(turnID string) {
	for interruptID, undecided := range model.undecidedInterrupts {
		if undecided.turnID != turnID || undecided.recordEvidence != nil {
			continue
		}
		withdrawn := sessionfeed.InterruptWithdrawn
		undecided.recordEvidence = &withdrawn
		model.undecidedInterrupts[interruptID] = undecided
	}
}

// nextSettlingTurnDeadline returns the wait until the settling turn's end-event wait runs out.
func (model *sessionModel) nextSettlingTurnDeadline(now time.Time) (time.Duration, bool) {
	deadline, isWaiting := model.turnEndDeadlines[model.settlingTurnID]
	if model.settlingTurnID == "" || !isWaiting {
		return 0, false
	}
	return max(deadline.Sub(now), 0), true
}

// reportResolutionFromEvent returns true when it reported the interrupt from its own event.
func (model *sessionModel) reportResolutionFromEvent(interruptID string) bool {
	undecided, isUndecided := model.undecidedInterrupts[interruptID]
	if !isUndecided {
		return false
	}
	key := interruptKey{turnID: undecided.turnID, interruptID: interruptID}
	payload, hasEvent := model.resolvedByEvent[key]
	if !hasEvent {
		return false
	}
	delete(model.resolvedByEvent, key)
	isQuestion := undecided.interrupt.Kind == dexagents.InterruptKindQuestion
	resolution := sessionfeed.InterruptRejected
	switch {
	case payload.CancellationReason != nil:
		resolution = sessionfeed.InterruptWithdrawn
	case isQuestion && payload.Answered:
		resolution = sessionfeed.InterruptAnswered
	case isQuestion:
		resolution = sessionfeed.InterruptDeclined
	case payload.Approved:
		resolution = sessionfeed.InterruptApproved
	}
	model.reportForeignResolution(interruptID, resolution, payload.ResolverName)
	return true
}

// reportForeignResolution ends an undecided interrupt; Withdrawn closes it without a claim.
func (model *sessionModel) reportForeignResolution(interruptID string, resolution sessionfeed.InterruptResolution, resolverName string) {
	delete(model.undecidedInterrupts, interruptID)
	resolved := sessionfeed.InterruptResolved{InterruptID: interruptID, Resolution: resolution}
	if resolution != sessionfeed.InterruptWithdrawn {
		resolved.ResolvedBy, resolved.ResolverName = otherClientOrigin, resolverName
	}
	model.emit(resolved)
}

// recordedResolution returns false while a decision may still apply, and
// InterruptWithdrawn when the same-turn record cannot tell the outcome.
func recordedResolution(shown shownInterrupt, calls []dexagents.AgentToolCall, activeTurnID string) (sessionfeed.InterruptResolution, bool) {
	index := slices.IndexFunc(calls, func(call dexagents.AgentToolCall) bool {
		return call.ToolCallID == shown.interrupt.ToolCallID && call.TurnID == shown.turnID
	})
	if index < 0 {
		return sessionfeed.InterruptWithdrawn, true
	}
	call := calls[index]
	isTurnOver := shown.turnID != activeTurnID
	if shown.interrupt.Kind == dexagents.InterruptKindQuestion {
		return recordedQuestionResolution(shown.interrupt.InterruptID, call, isTurnOver)
	}
	switch {
	case call.Status == dexagents.ToolCallStatusAwaitingApproval:
		// A decision may still apply, as after the cancel_turn handoff.
		return sessionfeed.InterruptWithdrawn, isTurnOver
	case len(call.InputAnswers) > 0:
		// A tool asks questions only after its approval.
		return sessionfeed.InterruptApproved, true
	case call.Status == dexagents.ToolCallStatusRejected && call.CancellationReason == nil &&
		(call.RejectionMessage == nil || *call.RejectionMessage == ""):
		// Question declines and deadlines always record text.
		return sessionfeed.InterruptRejected, true
	case call.Status == dexagents.ToolCallStatusRejected || call.Status == dexagents.ToolCallStatusFailed:
		// Withdrawals, reasoned rejections, follow-up declines, and unrun calls look alike.
		return sessionfeed.InterruptWithdrawn, true
	default:
		return sessionfeed.InterruptApproved, true
	}
}

func recordedQuestionResolution(interruptID string, call dexagents.AgentToolCall, isTurnOver bool) (sessionfeed.InterruptResolution, bool) {
	for _, answer := range call.InputAnswers {
		if answer.InterruptID != interruptID {
			continue
		}
		if answer.Resolution == dexagents.QuestionResolutionAnswered {
			return sessionfeed.InterruptAnswered, true
		}
		return sessionfeed.InterruptDeclined, true
	}
	switch {
	case call.Status == dexagents.ToolCallStatusAwaitingAnswer:
		// An answer may still apply, as after the cancel_turn handoff.
		return sessionfeed.InterruptWithdrawn, isTurnOver
	case call.Status == dexagents.ToolCallStatusRejected && call.CancellationReason == nil:
		// Without a recorded answer, this was the call's last question.
		return sessionfeed.InterruptDeclined, true
	case call.Status == dexagents.ToolCallStatusSucceeded:
		// ask_user records its answer as the call's output.
		return sessionfeed.InterruptAnswered, true
	default:
		return sessionfeed.InterruptWithdrawn, true
	}
}
