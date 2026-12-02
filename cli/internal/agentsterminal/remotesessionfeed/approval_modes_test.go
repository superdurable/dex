// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
)

func offeredModes() []dexagents.ApprovalModeDescriptor {
	return []dexagents.ApprovalModeDescriptor{
		{Mode: "low_risk", Label: "Accept edits", Description: "Approves file edits in the workspace."},
		{Mode: "all", Label: "Auto-approve all"},
	}
}

func ruleSnapshot(state *dexagents.AgentState, mode string) dexagents.AgentSnapshot {
	snapshot := snapshotOf(state)
	snapshot.State.ApprovalModes = offeredModes()
	command := "git status"
	snapshot.ApprovalPolicy = &dexagents.AgentApprovalPolicy{Version: 1, Mode: mode, NextRuleNumber: 3, Rules: []dexagents.AgentApprovalRule{
		{RuleID: "rule-1", Kind: "exact_argument", ToolName: "run_shell_command", ArgumentValue: &command},
		{RuleID: "rule-2", Kind: "tool", ToolName: "web_fetch"},
	}}
	return snapshot
}

func lastOpened(t *testing.T, updates []sessionfeed.SessionUpdate) sessionfeed.SessionOpened {
	t.Helper()
	opened := updatesOfType[sessionfeed.SessionOpened](updates)
	require.NotEmpty(t, opened)
	return opened[len(opened)-1]
}

// The snapshot's offered modes, stored mode, and rules reach the screen.
func TestSessionOpenedCarriesTheApprovalPolicy(t *testing.T) {
	harness := newModelHarness(t)
	harness.applySnapshot(ruleSnapshot(idleState(0), "low_risk"))
	opened := lastOpened(t, harness.drain())
	require.Equal(t, []sessionfeed.ApprovalMode{
		{Mode: "low_risk", Label: "Accept edits", Description: "Approves file edits in the workspace."},
		{Mode: "all", Label: "Auto-approve all"},
	}, opened.ApprovalModes)
	require.Equal(t, "low_risk", opened.ApprovalMode)
	require.Equal(t, []sessionfeed.ApprovalRule{
		{RuleID: "rule-1", ToolName: "run_shell_command", ArgumentValue: "git status"},
		{RuleID: "rule-2", ToolName: "web_fetch"},
	}, opened.ApprovalRules)
}

// No stored policy, and a stored mode the session no longer offers, are ask.
func TestApprovalModeDefaultsToAsk(t *testing.T) {
	harness := newModelHarness(t)
	unset := snapshotOf(idleState(0))
	unset.State.ApprovalModes = offeredModes()
	harness.applySnapshot(unset)
	require.Equal(t, sessionfeed.AskApprovalMode, lastOpened(t, harness.drain()).ApprovalMode)

	harness.applySnapshot(ruleSnapshot(idleState(0), "classifier"))
	require.Equal(t, sessionfeed.AskApprovalMode, lastOpened(t, harness.drain()).ApprovalMode)
}

// An auto-approved call's row names the mode's label or the rule's value.
func TestAutoApprovedRowsNameTheModeOrRule(t *testing.T) {
	harness := newModelHarness(t)
	startTurnOne(harness)
	mode, ruleID, removedRuleID := "low_risk", "rule-1", "rule-7"
	snapshot := ruleSnapshot(runningState("turn-1", 0), "low_risk")
	snapshot.Messages = []dexagents.AgentMessage{message(1, "turn-1", dexagents.MessageRoleUser, "a")}
	snapshot.ToolCalls = []dexagents.AgentToolCall{
		{ToolCallID: "call-1", TurnID: "turn-1", ToolName: "edit_file", Arguments: `{"path":"a.go"}`, Status: dexagents.ToolCallStatusApproved,
			RequiresApproval: true, AutoApproval: &dexagents.AgentAutoApproval{Source: "mode", Mode: &mode}},
		{ToolCallID: "call-2", TurnID: "turn-1", ToolName: "run_shell_command", Arguments: `{"command":"git status"}`, Status: dexagents.ToolCallStatusApproved,
			RequiresApproval: true, AutoApproval: &dexagents.AgentAutoApproval{Source: "rule", RuleID: &ruleID}},
		{ToolCallID: "call-3", TurnID: "turn-1", ToolName: "web_fetch", Arguments: `{"url":"https://example.com"}`, Status: dexagents.ToolCallStatusApproved,
			RequiresApproval: true, AutoApproval: &dexagents.AgentAutoApproval{Source: "rule", RuleID: &removedRuleID}},
		{ToolCallID: "call-4", TurnID: "turn-1", ToolName: "read_file", Arguments: `{"path":"a.go"}`, Status: dexagents.ToolCallStatusApproved},
	}
	harness.applySnapshot(snapshot)
	approvedBy := map[string]string{}
	for _, row := range updatesOfType[sessionfeed.ToolCallChanged](harness.drain()) {
		approvedBy[row.ToolCallID] = row.AutoApprovedBy
	}
	require.Equal(t, map[string]string{"call-1": "Accept edits", "call-2": "rule: git status", "call-3": "rule: rule-7", "call-4": ""}, approvedBy)
}

// An approval offers the rule the call can get: its exact command, or the tool.
func TestApprovalRequestedCarriesTheRememberRule(t *testing.T) {
	argumentName := "command"
	cases := []struct {
		name     string
		modes    []dexagents.ApprovalModeDescriptor
		argument *string
		expected *sessionfeed.ApprovalRememberRule
	}{
		{name: "exact command", modes: offeredModes(), argument: &argumentName,
			expected: &sessionfeed.ApprovalRememberRule{Kind: "exact_argument", ArgumentValue: "git push"}},
		{name: "the tool", modes: offeredModes(), expected: &sessionfeed.ApprovalRememberRule{Kind: "tool"}},
		{name: "no modes, no rule", argument: &argumentName},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newModelHarness(t)
			startTurnOne(harness)
			waiting := snapshotOf(runningState("turn-1", 0), message(1, "turn-1", dexagents.MessageRoleUser, "a"))
			waiting.State.ApprovalModes = testCase.modes
			arguments := `{"command":"git push"}`
			waiting.PendingInterrupts = []dexagents.AgentInterrupt{{
				InterruptID: "call-1", Kind: dexagents.InterruptKindToolApproval, ToolCallID: "call-1", ToolName: "run_shell_command", Arguments: arguments,
			}}
			waiting.ToolCalls = []dexagents.AgentToolCall{{
				ToolCallID: "call-1", TurnID: "turn-1", ToolName: "run_shell_command", Arguments: arguments,
				Status: dexagents.ToolCallStatusAwaitingApproval, RequiresApproval: true, ApprovalRuleArgument: testCase.argument,
			}}
			harness.applySnapshot(waiting)
			approvals := updatesOfType[sessionfeed.ApprovalRequested](harness.drain())
			require.Len(t, approvals, 1)
			require.Equal(t, testCase.expected, approvals[0].RememberRule)
		})
	}
}

// "Always" sends remember_rule_kind; a refusal says so and leaves the call
// waiting.
func TestApproveAndRememberSendsTheRuleKind(t *testing.T) {
	sessions := &fakeSessions{snapshot: snapshotOf(idleState(0))}
	feed, refreshes := newSettingsFeed(t, settingsLaunch(), sessions)
	approve := sessionfeed.ResolveApproval{InterruptID: "call-1", IsApproved: true, RememberRuleKind: "exact_argument"}
	require.NoError(t, feed.SubmitUserAction(context.Background(), approve))
	require.Empty(t, updatesOfType[sessionfeed.ApprovalRememberRefused](drainFeed(feed)))

	sessions.resolveWithRequest = func(dexagents.ResolveInterruptRequest) (bool, error) { return false, nil }
	require.NoError(t, feed.SubmitUserAction(context.Background(), approve))
	updates := drainFeed(feed)
	require.Equal(t, []sessionfeed.ApprovalRememberRefused{{InterruptID: "call-1"}}, updatesOfType[sessionfeed.ApprovalRememberRefused](updates))
	require.Empty(t, updatesOfType[sessionfeed.NoticeRaised](updates), "the screen explains the refusal")
	require.Equal(t, []dexagents.ResolveInterruptRequest{
		{InterruptID: "call-1", Approved: true, RememberRuleKind: "exact_argument"},
		{InterruptID: "call-1", Approved: true, RememberRuleKind: "exact_argument"},
	}, sessions.resolveRequests)
	require.Eventually(t, func() bool { return refreshes.Load() == 2 }, time.Second, 5*time.Millisecond)
}

// A mode switch and a rule removal answer with what the session stored.
func TestSetApprovalPolicyAnswers(t *testing.T) {
	sessions := &fakeSessions{snapshot: snapshotOf(idleState(0))}
	feed, _ := newSettingsFeed(t, settingsLaunch(), sessions)
	switchMode := sessionfeed.SetApprovalPolicy{Mode: "low_risk"}
	require.NoError(t, feed.SubmitUserAction(context.Background(), switchMode))
	sessions.setApprovalPolicy = func(dexagents.SetApprovalPolicyRequest) (bool, error) { return false, nil }
	removeRule := sessionfeed.SetApprovalPolicy{RemoveRuleID: "rule-9", IsOutcomeShown: true}
	require.NoError(t, feed.SubmitUserAction(context.Background(), removeRule))
	require.Equal(t, []sessionfeed.ApprovalPolicyAnswered{
		{Request: switchMode, IsStored: true},
		{Request: removeRule},
	}, updatesOfType[sessionfeed.ApprovalPolicyAnswered](drainFeed(feed)))
	mode, ruleID := "low_risk", "rule-9"
	require.Equal(t, []dexagents.SetApprovalPolicyRequest{{Mode: &mode}, {RemoveRuleID: &ruleID}}, sessions.policyRequests)
}
