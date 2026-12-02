// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package chatscreen

import (
	"testing"
	"time"

	tea "charm.land/bubbletea/v2"
	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
)

var shiftTab = tea.KeyPressMsg{Code: tea.KeyTab, Mod: tea.ModShift}

// openSessionWithModes reopens the harness session with low_risk and all
// offered, in mode.
func openSessionWithModes(harness *screenHarness, mode string, rules ...sessionfeed.ApprovalRule) {
	opened := harness.screen.session
	opened.ApprovalModes = []sessionfeed.ApprovalMode{
		{Mode: "low_risk", Label: "Accept edits"},
		{Mode: "all", Label: "Auto-approve all"},
	}
	opened.ApprovalMode, opened.ApprovalRules = mode, rules
	harness.feed(opened)
}

func TestShiftTabCyclesTheOfferedApprovalModes(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	require.Contains(t, harness.plainFrame(), "ready · Ask every time")

	harness.press(shiftTab)
	require.Equal(t, sessionfeed.SetApprovalPolicy{Mode: "low_risk"}, harness.lastAction())
	require.Contains(t, harness.plainFrame(), "ready · Accept edits", "the footer shows the mode being set")
	harness.press(shiftTab)
	require.Equal(t, sessionfeed.SetApprovalPolicy{Mode: "all"}, harness.lastAction(), "a second press goes on from the pending mode")
	harness.press(shiftTab)
	require.Equal(t, sessionfeed.SetApprovalPolicy{Mode: "ask"}, harness.lastAction(), "after the last mode comes ask")

	harness.feed(sessionfeed.ApprovalPolicyAnswered{Request: sessionfeed.SetApprovalPolicy{Mode: "ask"}, IsStored: true})
	require.Contains(t, harness.plainFrame(), "ready · Ask every time")
	require.NotContains(t, harness.plainFrame(), "Approval mode:", "Shift+Tab changes only the footer")
}

func TestShiftTabRefusalKeepsTheOldMode(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{width: 100})
	openSessionWithModes(harness, "ask")
	harness.press(shiftTab)
	harness.feed(sessionfeed.ApprovalPolicyAnswered{Request: sessionfeed.SetApprovalPolicy{Mode: "low_risk"}})
	frame := harness.plainFrame()
	require.Contains(t, frame, "! The session did not take approval mode Accept edits; it stays Ask every time.")
	require.Contains(t, frame, "ready · Ask every time")
}

func TestShiftTabWithoutModesDoesNothing(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	harness.press(shiftTab)
	require.Empty(t, harness.source.recordedActions())
	require.NotContains(t, harness.plainFrame(), "Ask every time", "no mode control, no footer mode")
	harness.typeText("/approvals")
	harness.press(key(tea.KeyEnter))
	require.Contains(t, harness.plainFrame(), "Unknown command /approvals.")
}

func TestFooterMarksModesOtherThanAsk(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	ask := harness.frame()
	openSessionWithModes(harness, "low_risk")
	lowRisk := harness.frame()
	openSessionWithModes(harness, "all")
	all := harness.frame()
	require.Contains(t, ask, "\x1b[2mAsk every time")
	require.Contains(t, lowRisk, "\x1b[1;33mAccept edits")
	require.Contains(t, all, "\x1b[1;31m! Auto-approve all")
}

func TestStoredModeNotOfferedShowsAsk(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	harness.typeText("/approvals")
	harness.press(key(tea.KeyEnter))
	frame := harness.plainFrame()
	require.Contains(t, frame, "* ask: Ask every time")
	require.Contains(t, frame, "  low_risk: Accept edits")
	require.Contains(t, frame, "no rules")
}

func TestApprovalsCommand(t *testing.T) {
	cases := []struct {
		name     string
		line     string
		expected sessionfeed.UserAction
		notice   string
	}{
		{name: "switches the mode", line: "/approvals low_risk", expected: sessionfeed.SetApprovalPolicy{Mode: "low_risk", IsOutcomeShown: true}},
		{name: "switches back to ask", line: "/approvals ask", expected: sessionfeed.SetApprovalPolicy{Mode: "ask", IsOutcomeShown: true}},
		{name: "removes a rule", line: "/approvals remove rule-2", expected: sessionfeed.SetApprovalPolicy{RemoveRuleID: "rule-2", IsOutcomeShown: true}},
		{name: "refuses an unknown mode", line: "/approvals plan", notice: "usage: /approvals [ask | <mode> | remove <rule ID>]; /approvals alone lists the modes and rules"},
		{name: "refuses remove without an ID", line: "/approvals remove", notice: "usage: /approvals"},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			harness := newScreenHarness(t, harnessOptions{width: 120})
			openSessionWithModes(harness, "all")
			harness.typeText(testCase.line)
			harness.press(key(tea.KeyEnter))
			if testCase.expected != nil {
				require.Equal(t, testCase.expected, harness.lastAction())
				return
			}
			require.Empty(t, harness.source.recordedActions())
			require.Contains(t, harness.plainFrame(), testCase.notice)
		})
	}
}

func TestApprovalsCommandListsModesAndRules(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "low_risk",
		sessionfeed.ApprovalRule{RuleID: "rule-1", ToolName: "run_shell_command", ArgumentValue: "git status"},
		sessionfeed.ApprovalRule{RuleID: "rule-2", ToolName: "web_fetch"},
	)
	harness.typeText("/approvals")
	harness.press(key(tea.KeyEnter))
	frame := harness.plainFrame()
	for _, line := range []string{
		"  Approval modes\n",
		"    ask: Ask every time\n",
		"  * low_risk: Accept edits\n",
		"    all: Auto-approve all\n",
		"  Rules\n",
		"    rule-1: run_shell_command git status\n",
		"    rule-2: web_fetch\n",
	} {
		require.Contains(t, frame, line)
	}
}

func TestApprovalsCommandShowsTheAnswer(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	harness.feed(
		sessionfeed.ApprovalPolicyAnswered{Request: sessionfeed.SetApprovalPolicy{Mode: "all", IsOutcomeShown: true}, IsStored: true},
		sessionfeed.ApprovalPolicyAnswered{Request: sessionfeed.SetApprovalPolicy{RemoveRuleID: "rule-1", IsOutcomeShown: true}, IsStored: true},
		sessionfeed.ApprovalPolicyAnswered{Request: sessionfeed.SetApprovalPolicy{RemoveRuleID: "rule-9", IsOutcomeShown: true}},
	)
	frame := harness.plainFrame()
	require.Contains(t, frame, "· Approval mode: Auto-approve all.")
	require.Contains(t, frame, "· Removed rule-1.")
	require.Contains(t, frame, "! No rule rule-9; /approvals lists the rules.")
}

func TestApprovalsCommandIsInCompletionAndHelp(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	harness.typeText("/appr")
	require.Contains(t, harness.plainFrame(), "/approvals [MODE]")
	harness.press(key(tea.KeyEsc), ctrlKey('c'))
	harness.press(key(tea.KeyF1))
	harness.press(key(tea.KeyPgDown))
	require.Contains(t, harness.plainFrame(), "Shift-Tab")
}

func rememberingApproval(interruptID string, rule sessionfeed.ApprovalRememberRule) sessionfeed.ApprovalRequested {
	return sessionfeed.ApprovalRequested{
		InterruptID: interruptID, ToolCallID: "call-7", ToolName: "run_shell_command",
		SourceLabel: "local shell", EffectLabel: "write",
		Arguments:     []sessionfeed.ApprovalArgument{{Name: "command", Value: "git status"}},
		EffectSummary: "Runs git status in the workspace.",
		RememberRule:  &rule,
	}
}

func TestApprovalAlwaysRemembersTheExactCommand(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	startTurn(harness, "Check the repo.")
	harness.feed(rememberingApproval("approval-1", sessionfeed.ApprovalRememberRule{Kind: sessionfeed.RememberExactArgumentRule, ArgumentValue: "git status"}))
	frame := harness.plainFrame()
	require.Contains(t, frame, "Always approve git status in this session")
	require.Contains(t, frame, "a always")

	harness.press(textKey('a'))
	require.Equal(t, sessionfeed.ResolveApproval{InterruptID: "approval-1", IsApproved: true, RememberRuleKind: "exact_argument"}, harness.lastAction())
	harness.feed(sessionfeed.InterruptResolved{InterruptID: "approval-1", Resolution: sessionfeed.InterruptApproved})
	require.Contains(t, harness.plainFrame(), "· approved; git status is approved for the rest of the session")
}

func TestApprovalAlwaysForATool(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	startTurn(harness, "Fetch it.")
	approval := rememberingApproval("approval-1", sessionfeed.ApprovalRememberRule{Kind: sessionfeed.RememberToolRule})
	approval.ToolName = "web_fetch"
	harness.feed(approval)
	require.Contains(t, harness.plainFrame(), "Always approve web_fetch in this session")
	harness.press(key(tea.KeyDown), key(tea.KeyDown), key(tea.KeyDown), key(tea.KeyEnter))
	require.Equal(t, sessionfeed.ResolveApproval{InterruptID: "approval-1", IsApproved: true, RememberRuleKind: "tool"}, harness.lastAction())
}

func TestApprovalWithoutModesHasNoAlways(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	startTurn(harness, "Post it.")
	harness.feed(connectorApproval("approval-1"))
	require.NotContains(t, harness.plainFrame(), "Always approve")
	harness.press(textKey('a'))
	require.True(t, harness.screen.isPopupOpen, "a does nothing")
	require.Empty(t, harness.source.recordedActions()[1:], "only the message was sent")
}

func TestApprovalAlwaysRefusedReopensThePanel(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{})
	openSessionWithModes(harness, "ask")
	startTurn(harness, "Check the repo.")
	harness.feed(rememberingApproval("approval-1", sessionfeed.ApprovalRememberRule{Kind: sessionfeed.RememberToolRule}))
	harness.press(textKey('a'))
	require.False(t, harness.screen.isPopupOpen)
	harness.feed(sessionfeed.ApprovalRememberRefused{InterruptID: "approval-1"})
	require.True(t, harness.screen.isPopupOpen, "the call still waits, so the panel is back")
	require.Contains(t, harness.plainFrame(), "! Not remembered: this call cannot get a rule. Approve or reject it once.")
	harness.press(textKey('y'))
	require.Equal(t, sessionfeed.ResolveApproval{InterruptID: "approval-1", IsApproved: true}, harness.lastAction())
}

func TestAutoApprovedToolRowNamesTheModeOrRule(t *testing.T) {
	harness := newScreenHarness(t, harnessOptions{width: 100})
	startTurn(harness, "Edit and check.")
	edit := finishedTool("call-1", "edit_file", "src/retry.go", sessionfeed.ToolCallSucceeded, "1 change", 200*time.Millisecond)
	edit.AutoApprovedBy = "Accept edits"
	shell := finishedTool("call-2", "run_shell_command", "git status", sessionfeed.ToolCallSucceeded, "exit 0", 300*time.Millisecond)
	shell.AutoApprovedBy = "rule: git status"
	harness.feed(edit, shell)
	frame := harness.plainFrame()
	require.Contains(t, frame, "auto-approved (Accept edits)")
	require.Contains(t, frame, "auto-approved (rule: git status)")
}
