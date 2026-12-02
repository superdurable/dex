// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package chatscreen

import (
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
	"github.com/superdurable/dex/cli/internal/agentsterminal/terminaltheme"
)

// replaceUpdateControlCharacters cleans every text field, so session text
// cannot write escape sequences.
func replaceUpdateControlCharacters(update sessionfeed.SessionUpdate) sessionfeed.SessionUpdate {
	switch typed := update.(type) {
	case sessionfeed.SessionStartFinished:
		typed.SessionID = oneLine(typed.SessionID)
		return typed
	case sessionfeed.SessionOpened:
		typed.Command, typed.Model, typed.SessionID = oneLine(typed.Command), oneLine(typed.Model), oneLine(typed.SessionID)
		typed.Workspace, typed.WebURL = oneLine(typed.Workspace), oneLine(typed.WebURL)
		typed.Models, typed.ReasoningEffort = oneLineEach(typed.Models), oneLine(typed.ReasoningEffort)
		typed.ReasoningEffortValues = oneLineEach(typed.ReasoningEffortValues)
		typed.ApprovalModes, typed.ApprovalRules = cleanApprovalModes(typed.ApprovalModes), cleanApprovalRules(typed.ApprovalRules)
		typed.ApprovalMode = oneLine(typed.ApprovalMode)
		return typed
	case sessionfeed.UserMessageRecorded:
		typed.Text, typed.Origin, typed.SenderName = manyLines(typed.Text), oneLine(typed.Origin), oneLine(typed.SenderName)
		typed.Images = cleanAttachments(typed.Images)
		return typed
	case sessionfeed.UserMessageRejected:
		typed.Text, typed.Reason = manyLines(typed.Text), oneLine(typed.Reason)
		return typed
	case sessionfeed.EarlierMessagesRead:
		typed.SessionID, typed.FailureText = oneLine(typed.SessionID), oneLine(typed.FailureText)
		messages := make([]sessionfeed.SessionUpdate, 0, len(typed.Messages))
		for _, message := range typed.Messages {
			switch message.(type) {
			case sessionfeed.UserMessageRecorded, sessionfeed.AssistantMessageRecorded, sessionfeed.ToolCallChanged:
				messages = append(messages, replaceUpdateControlCharacters(message))
			}
		}
		typed.Messages = messages
		return typed
	case sessionfeed.ImageAttached:
		typed.Attachment = cleanAttachments([]sessionfeed.ImageAttachment{typed.Attachment})[0]
		return typed
	case sessionfeed.TurnEnded:
		typed.FailureText = oneLine(typed.FailureText)
		return typed
	case sessionfeed.AssistantTextDelta:
		typed.Text = manyLines(typed.Text)
		return typed
	case sessionfeed.AssistantMessageRecorded:
		typed.Text = manyLines(typed.Text)
		return typed
	case sessionfeed.ReasoningDelta:
		typed.Text = manyLines(typed.Text)
		return typed
	case sessionfeed.NoticeRaised:
		// The contract maps each control character, tabs included, to one space.
		typed.Text = terminaltheme.ReplaceControlCharacters(typed.Text)
		return typed
	case sessionfeed.CancelRequestAnswered:
		typed.Reason = oneLine(typed.Reason)
		return typed
	case sessionfeed.WorkerStateChanged:
		typed.ResumeCommand = oneLine(typed.ResumeCommand)
		return typed
	case sessionfeed.QueuedMessagesChanged:
		messages := make([]sessionfeed.QueuedMessage, len(typed.Messages))
		for index, message := range typed.Messages {
			messages[index] = sessionfeed.QueuedMessage{MessageID: message.MessageID, Text: oneLine(message.Text)}
		}
		typed.Messages = messages
		return typed
	case sessionfeed.PlanChanged:
		typed.Items = cleanPlanItems(typed.Items)
		return typed
	case sessionfeed.ToolCallChanged:
		return cleanToolCall(typed)
	case sessionfeed.ApprovalRequested:
		return cleanApproval(typed)
	case sessionfeed.QuestionAsked:
		typed.Question = manyLines(typed.Question)
		choices := make([]string, len(typed.Choices))
		for index, choice := range typed.Choices {
			choices[index] = oneLine(choice)
		}
		typed.Choices = choices
		return typed
	case sessionfeed.InterruptResolved:
		typed.ResolvedBy, typed.ResolverName = oneLine(typed.ResolvedBy), oneLine(typed.ResolverName)
		return typed
	default:
		return update
	}
}

func cleanToolCall(call sessionfeed.ToolCallChanged) sessionfeed.ToolCallChanged {
	call.ToolName, call.KeyArgument = oneLine(call.ToolName), oneLine(call.KeyArgument)
	call.Summary, call.Reason = oneLine(call.Summary), oneLine(call.Reason)
	outputTail := make([]string, len(call.OutputTail))
	for index, line := range call.OutputTail {
		outputTail[index] = oneLine(line)
	}
	call.OutputTail = outputTail
	call.Arguments = cleanArguments(call.Arguments)
	call.OutputText, call.AutoApprovedBy = manyLines(call.OutputText), oneLine(call.AutoApprovedBy)
	if call.PlanItems != nil {
		call.PlanItems = cleanPlanItems(call.PlanItems)
	}
	return call
}

func cleanPlanItems(items []sessionfeed.PlanItem) []sessionfeed.PlanItem {
	cleaned := make([]sessionfeed.PlanItem, len(items))
	for index, item := range items {
		cleaned[index] = sessionfeed.PlanItem{Title: oneLine(item.Title), Status: item.Status}
	}
	return cleaned
}

func cleanArguments(arguments []sessionfeed.ApprovalArgument) []sessionfeed.ApprovalArgument {
	cleaned := make([]sessionfeed.ApprovalArgument, len(arguments))
	for index, argument := range arguments {
		cleaned[index] = sessionfeed.ApprovalArgument{Name: oneLine(argument.Name), Value: manyLines(argument.Value)}
	}
	return cleaned
}

func cleanApproval(approval sessionfeed.ApprovalRequested) sessionfeed.ApprovalRequested {
	approval.ToolName, approval.SourceLabel = oneLine(approval.ToolName), oneLine(approval.SourceLabel)
	approval.ScopeLabel, approval.EffectLabel = oneLine(approval.ScopeLabel), oneLine(approval.EffectLabel)
	approval.EffectSummary = oneLine(approval.EffectSummary)
	approval.Arguments = cleanArguments(approval.Arguments)
	if approval.RememberRule != nil {
		rule := *approval.RememberRule
		rule.ArgumentValue = oneLine(rule.ArgumentValue)
		approval.RememberRule = &rule
	}
	if approval.Preview != nil {
		preview := *approval.Preview
		preview.Path = oneLine(preview.Path)
		lines := make([]sessionfeed.DiffLine, len(preview.Lines))
		for index, line := range preview.Lines {
			line.Text = oneLine(terminaltheme.ExpandTabs(line.Text))
			lines[index] = line
		}
		preview.Lines = lines
		approval.Preview = &preview
	}
	return approval
}

// cleanApprovalModes returns a new slice; nil stays nil.
func cleanApprovalModes(modes []sessionfeed.ApprovalMode) []sessionfeed.ApprovalMode {
	if modes == nil {
		return nil
	}
	cleaned := make([]sessionfeed.ApprovalMode, len(modes))
	for index, mode := range modes {
		cleaned[index] = sessionfeed.ApprovalMode{Mode: oneLine(mode.Mode), Label: oneLine(mode.Label), Description: oneLine(mode.Description)}
	}
	return cleaned
}

// cleanApprovalRules returns a new slice; nil stays nil.
func cleanApprovalRules(rules []sessionfeed.ApprovalRule) []sessionfeed.ApprovalRule {
	if rules == nil {
		return nil
	}
	cleaned := make([]sessionfeed.ApprovalRule, len(rules))
	for index, rule := range rules {
		cleaned[index] = sessionfeed.ApprovalRule{RuleID: oneLine(rule.RuleID), ToolName: oneLine(rule.ToolName), ArgumentValue: oneLine(rule.ArgumentValue)}
	}
	return cleaned
}

func cleanAttachments(attachments []sessionfeed.ImageAttachment) []sessionfeed.ImageAttachment {
	cleaned := make([]sessionfeed.ImageAttachment, len(attachments))
	for index, attachment := range attachments {
		attachment.Name, attachment.MimeType = oneLine(attachment.Name), oneLine(attachment.MimeType)
		cleaned[index] = attachment
	}
	return cleaned
}

func oneLine(text string) string {
	return terminaltheme.ReplaceControlCharacters(terminaltheme.ExpandTabs(text))
}

// oneLineEach returns a new slice of texts as one line each; nil stays nil.
func oneLineEach(texts []string) []string {
	if texts == nil {
		return nil
	}
	cleaned := make([]string, len(texts))
	for index, text := range texts {
		cleaned[index] = oneLine(text)
	}
	return cleaned
}

func manyLines(text string) string {
	return terminaltheme.ReplaceControlCharactersKeepingLines(text)
}
