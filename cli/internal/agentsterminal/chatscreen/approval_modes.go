// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package chatscreen

import (
	"strings"

	tea "charm.land/bubbletea/v2"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
	"github.com/superdurable/dex/cli/internal/agentsterminal/terminaltheme"
)

const (
	approvalsCommandName = "approvals"
	// approvalsRemoveWord starts "/approvals remove <rule ID>".
	approvalsRemoveWord = "remove"
	// approvalsUsageText matches the plain chat's usage line.
	approvalsUsageText = "usage: /approvals [ask | <mode> | remove <rule ID>]; /approvals alone lists the modes and rules"
)

// approvalsCommand exists only for a session that offers approval modes.
var approvalsCommand = sessionfeed.SlashCommand{
	Name: approvalsCommandName, ArgumentHint: "MODE", IsArgumentOptional: true,
	Description: "list the approval modes and rules, switch the mode, or remove a rule with remove ID",
}

// offersApprovalModes reports a session with a mode control.
func (screen *ChatScreen) offersApprovalModes() bool {
	return len(screen.session.ApprovalModes) > 0
}

// shownApprovalMode is the mode a Shift+Tab in flight asks for, else the
// session's mode.
func (screen *ChatScreen) shownApprovalMode() string {
	if screen.pendingApprovalMode != "" {
		return screen.pendingApprovalMode
	}
	if screen.session.ApprovalMode == "" {
		return sessionfeed.AskApprovalMode
	}
	return screen.session.ApprovalMode
}

// approvalModeChoices are ask followed by the offered modes.
func (screen *ChatScreen) approvalModeChoices() []sessionfeed.ApprovalMode {
	ask := sessionfeed.ApprovalMode{Mode: sessionfeed.AskApprovalMode, Label: sessionfeed.AskApprovalModeLabel}
	return append([]sessionfeed.ApprovalMode{ask}, screen.session.ApprovalModes...)
}

func (screen *ChatScreen) approvalModeLabel(mode string) string {
	for _, choice := range screen.approvalModeChoices() {
		if choice.Mode == mode {
			return choice.Label
		}
	}
	return mode
}

// renderApprovalModeStatus is the footer's mode, or empty without a mode
// control. Any mode but ask stands out; all stands out most.
func (screen *ChatScreen) renderApprovalModeStatus() string {
	if !screen.offersApprovalModes() {
		return ""
	}
	mode := screen.shownApprovalMode()
	label := screen.approvalModeLabel(mode)
	switch mode {
	case sessionfeed.AskApprovalMode:
		return screen.theme.Secondary.Render(label)
	case sessionfeed.AllApprovalMode:
		// The symbol keeps it apart without colors too.
		return screen.theme.Error.Bold(true).Render(screen.theme.Symbols.Warning + " " + label)
	default:
		return screen.theme.Warning.Bold(true).Render(label)
	}
}

// cycleApprovalMode moves to the next mode: ask, the offered modes in
// order, then ask again.
func (screen *ChatScreen) cycleApprovalMode() tea.Cmd {
	choices := screen.approvalModeChoices()
	current := screen.shownApprovalMode()
	next := choices[0].Mode
	for index, choice := range choices {
		if choice.Mode == current {
			next = choices[(index+1)%len(choices)].Mode
			break
		}
	}
	screen.pendingApprovalMode = next
	return screen.submitAction(sessionfeed.SetApprovalPolicy{Mode: next})
}

// runApprovalsCommand lists, switches, or removes, as the plain chat's
// /approvals does.
func (screen *ChatScreen) runApprovalsCommand(argument string) tea.Cmd {
	words := strings.Fields(argument)
	switch {
	case len(words) == 0:
		screen.appendBlock(transcriptBlockNotice, approvalsBlock{
			modes: screen.approvalModeChoices(), current: screen.shownApprovalMode(), rules: screen.session.ApprovalRules,
		})
		return nil
	case len(words) == 2 && words[0] == approvalsRemoveWord:
		return screen.submitAction(sessionfeed.SetApprovalPolicy{RemoveRuleID: words[1], IsOutcomeShown: true})
	case len(words) == 1 && screen.isApprovalModeChoice(words[0]):
		screen.pendingApprovalMode = words[0]
		return screen.submitAction(sessionfeed.SetApprovalPolicy{Mode: words[0], IsOutcomeShown: true})
	}
	screen.printNotice(sessionfeed.NoticeSeverityError, approvalsUsageText)
	return nil
}

func (screen *ChatScreen) isApprovalModeChoice(mode string) bool {
	for _, choice := range screen.approvalModeChoices() {
		if choice.Mode == mode {
			return true
		}
	}
	return false
}

// applyApprovalPolicyAnswer shows the session's answer; a refused mode
// leaves the footer on the old one.
func (screen *ChatScreen) applyApprovalPolicyAnswer(answer sessionfeed.ApprovalPolicyAnswered) {
	request := answer.Request
	if request.Mode != "" {
		if screen.pendingApprovalMode == request.Mode {
			screen.pendingApprovalMode = ""
			if answer.IsStored {
				// The next snapshot confirms it; until then the footer must not flip back.
				screen.session.ApprovalMode = request.Mode
			}
		}
		label := screen.approvalModeLabel(request.Mode)
		switch {
		case !answer.IsStored:
			screen.printNotice(sessionfeed.NoticeSeverityWarning,
				"The session did not take approval mode "+label+"; it stays "+screen.approvalModeLabel(screen.shownApprovalMode())+".")
		case request.IsOutcomeShown:
			screen.printNotice(sessionfeed.NoticeSeverityInfo, "Approval mode: "+label+".")
		}
	}
	if request.RemoveRuleID != "" {
		if answer.IsStored {
			screen.printNotice(sessionfeed.NoticeSeverityInfo, "Removed "+request.RemoveRuleID+".")
		} else {
			screen.printNotice(sessionfeed.NoticeSeverityWarning, "No rule "+request.RemoveRuleID+"; /approvals lists the rules.")
		}
	}
}

// applyApprovalRememberRefused reopens the approval, which still waits for
// a plain answer.
func (screen *ChatScreen) applyApprovalRememberRefused(interruptID string) {
	screen.restoreInterrupt(interruptID)
	screen.printNotice(sessionfeed.NoticeSeverityWarning, "Not remembered: this call cannot get a rule. Approve or reject it once.")
	if screen.isPopupOpen {
		return
	}
	for index, interrupt := range screen.interrupts {
		if interrupt.InterruptID() == interruptID {
			screen.openPopup(index)
			return
		}
	}
}

// rememberRuleTarget is what an "always" answer approves from now on: the
// exact command, or the tool.
func rememberRuleTarget(approval sessionfeed.ApprovalRequested) string {
	if rule := approval.RememberRule; rule != nil && rule.Kind == sessionfeed.RememberExactArgumentRule && rule.ArgumentValue != "" {
		return rule.ArgumentValue
	}
	return approval.ToolName
}

// approvalsBlock is the /approvals list: the modes with the current one
// marked, then the rules.
type approvalsBlock struct {
	modes   []sessionfeed.ApprovalMode
	current string
	rules   []sessionfeed.ApprovalRule
}

func (block approvalsBlock) Render(width int, theme terminaltheme.Theme) []string {
	truncate := func(text string) string {
		return terminaltheme.TruncateToWidth(text, width, theme.Symbols.Ellipsis)
	}
	lines := []string{truncate(contentIndent + theme.Title.Render("Approval modes"))}
	for _, mode := range block.modes {
		marker, label := "  ", mode.Mode+": "+mode.Label
		if mode.Mode == block.current {
			marker, label = theme.Accent.Render("*")+" ", theme.Strong.Render(label)
		}
		lines = append(lines, truncate(contentIndent+marker+label))
	}
	if len(block.rules) == 0 {
		return append(lines, truncate(contentIndent+theme.Secondary.Render("no rules")))
	}
	lines = append(lines, truncate(contentIndent+theme.Title.Render("Rules")))
	for _, rule := range block.rules {
		target := rule.ToolName
		if rule.ArgumentValue != "" {
			target += " " + rule.ArgumentValue
		}
		lines = append(lines, truncate(contentIndent+"  "+rule.RuleID+": "+target))
	}
	return lines
}
