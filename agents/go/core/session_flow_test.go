// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package dexagents

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/agents/go/core/internal/pythonjson"
	"github.com/superdurable/dex/sdk-go/dex"
)

// Every state that needs a contract addition this core lacks has a reason; a Go-only session has none.
func TestUnsupportedSessionReasonNamesEachAddition(t *testing.T) {
	t.Parallel()
	activeTurn := "turn-1"
	chatTurn := &AgentState{InteractionMode: InteractionModeChat, ActiveTurnID: &activeTurn}
	for name, testCase := range map[string]struct {
		state                *AgentState
		plan                 *AgentPlan
		pendingPlanExecution *PlanExecutionRequest
		summary              *ContextSummary
		cancellation         *TurnCancellationRequest
		expectedReason       string
	}{
		"Go-only session": {state: chatTurn},
		"steering turn": {state: &AgentState{InteractionMode: InteractionModeChat, AcceptsTurnControl: true},
			expectedReason: "a Worker with steering began the active turn"},
		"planning turn": {state: &AgentState{InteractionMode: InteractionModePlanning},
			expectedReason: "planning turn"},
		"cancelled turn": {state: chatTurn, cancellation: &TurnCancellationRequest{TurnID: activeTurn},
			expectedReason: "cancel_turn asked to stop the active turn"},
		"cancellation of an earlier turn": {state: chatTurn, cancellation: &TurnCancellationRequest{TurnID: "turn-0"}},
		"draft plan": {state: chatTurn, plan: &AgentPlan{Status: PlanStatusDraft},
			expectedReason: "draft plan"},
		"completed plan": {state: chatTurn, plan: &AgentPlan{Status: PlanStatusCompleted}},
		"pending plan execution": {state: chatTurn, pendingPlanExecution: &PlanExecutionRequest{Revision: 1},
			expectedReason: "plan execution is pending"},
		"context summary": {state: chatTurn, summary: &ContextSummary{Generation: 1},
			expectedReason: "context summary"},
	} {
		reason := unsupportedSessionReason(testCase.state, testCase.plan,
			testCase.pendingPlanExecution, testCase.summary, testCase.cancellation)
		if testCase.expectedReason == "" {
			require.Empty(t, reason, name)
			continue
		}
		require.Contains(t, reason, testCase.expectedReason, name)
	}
}

// A call whose tool never ran records failed; other failures keep the effect's status.
func TestRecoveredToolCallRecordsACallThatNeverRanAsFailed(t *testing.T) {
	t.Parallel()
	approved := AgentToolCall{
		ToolCallID: "call-1",
		TurnID:     "turn-1",
		ToolName:   "publish",
		Arguments:  "{}",
		Effect:     ToolEffectNonIdempotentWrite,
		Status:     ToolCallStatusApproved,
	}
	answered := approved
	answered.InputAnswers = []QuestionAnswer{{InterruptID: "call-1-input-1", Question: "Which list?", Answer: "news"}}
	failure := func(progress dex.StepAttemptProgress) *dex.RecoveryErrorInfo {
		return &dex.RecoveryErrorInfo{
			Detail:          "worker lost",
			ErrorType:       "FLOW_ERROR_TYPE_WORKER_API_FAIL",
			AttemptProgress: progress,
		}
	}
	notRunError := ToolCallNotRunErrorPrefix + ": worker lost"
	for name, testCase := range map[string]struct {
		toolCall       AgentToolCall
		recoveryError  *dex.RecoveryErrorInfo
		status         ToolCallStatus
		expectedStatus ToolCallStatus
		expectedError  string
	}{
		"single-attempt call that never started": {approved, failure(dex.StepAttemptProgressNotStarted),
			ToolCallStatusOutcomeUnknown, ToolCallStatusFailed, notRunError},
		"read call that never started": {approved, failure(dex.StepAttemptProgressNotStarted),
			ToolCallStatusFailed, ToolCallStatusFailed, notRunError},
		"call that may have run": {approved, failure(dex.StepAttemptProgressNotCompleted),
			ToolCallStatusOutcomeUnknown, ToolCallStatusOutcomeUnknown, "worker lost"},
		"call on an older Server": {approved, failure(dex.StepAttemptProgressUnspecified),
			ToolCallStatusOutcomeUnknown, ToolCallStatusOutcomeUnknown, "worker lost"},
		"call without a recovery error": {approved, nil,
			ToolCallStatusOutcomeUnknown, ToolCallStatusOutcomeUnknown, "unknown failure"},
		"call that asked a question": {answered, failure(dex.StepAttemptProgressNotStarted),
			ToolCallStatusOutcomeUnknown, ToolCallStatusOutcomeUnknown, "worker lost"},
	} {
		recorded := recoveredToolCall(testCase.toolCall, testCase.recoveryError, testCase.status)
		require.Equal(t, testCase.expectedStatus, recorded.Status, name)
		require.NotNil(t, recorded.Error, name)
		require.Equal(t, testCase.expectedError, *recorded.Error, name)
	}
}

// A ToolExecutionError records the status tool_execution_errors.json gives its effect, source, and attempt.
func TestToolExecutionErrorStatusMatchesTheConformanceSuite(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "tool_execution_errors.json"))
	require.NoError(t, err)
	var suite struct {
		Cases []struct {
			Name                string         `json:"name"`
			Effect              ToolEffect     `json:"effect"`
			ToolSourceReference *string        `json:"toolSourceReference"`
			Attempt             int32          `json:"attempt"`
			Status              ToolCallStatus `json:"status"`
		} `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(text, &suite))
	require.NotEmpty(t, suite.Cases)
	for _, testCase := range suite.Cases {
		toolCall := AgentToolCall{
			ToolCallID:          "call-1",
			TurnID:              "turn-1",
			ToolName:            "publish",
			Arguments:           "{}",
			Effect:              testCase.Effect,
			Status:              ToolCallStatusApproved,
			ToolSourceReference: testCase.ToolSourceReference,
		}
		require.Equal(t, testCase.Status, toolExecutionErrorStatus(toolCall, testCase.Attempt), testCase.Name)
	}
}

// Every conformance AgentMessage decodes, re-encodes to its canonical form, and keeps its origin.
func TestAgentMessageConformanceValuesKeepTheirOrigin(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "values", "AgentMessage.json"))
	require.NoError(t, err)
	var document struct {
		Cases []struct {
			Name      string `json:"name"`
			Wire      string `json:"wire"`
			Canonical string `json:"canonical"`
		} `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(text, &document))
	origins := map[string]*AgentMessageOrigin{}
	for _, testCase := range document.Cases {
		var message AgentMessage
		require.NoError(t, json.Unmarshal([]byte(testCase.Wire), &message), testCase.Name)
		encoded, err := json.Marshal(message)
		require.NoError(t, err, testCase.Name)
		canonical, err := pythonjson.Marshal(json.RawMessage(encoded),
			pythonjson.Options{IsCompact: true, ShouldSortKeys: true, ShouldEscapeNonASCII: true})
		require.NoError(t, err, testCase.Name)
		require.Equal(t, testCase.Canonical, canonical, testCase.Name)
		origins[testCase.Name] = message.Origin
	}
	require.Equal(t, ptr(AgentMessageOriginPlanExecution), origins["plan-execution"])
	require.Equal(t, ptr(AgentMessageOriginTurnFailureNote), origins["origin-turn_failure_note"])
	require.Equal(t, ptr(AgentMessageOrigin("later_origin")), origins["unknown-origin"])
	require.Contains(t, origins, "released-0.1.0")
	require.Nil(t, origins["released-0.1.0"], "a message stored before 0.6.0 has no origin")
	require.Nil(t, origins["user"], "a message a user sent has no origin")
}

func ptr[Value any](value Value) *Value {
	return &value
}

func TestToolCallNotRunErrorPrefixMatchesTheConformanceSuite(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "texts.json"))
	require.NoError(t, err)
	var texts struct {
		Constants map[string]string `json:"constants"`
	}
	require.NoError(t, json.Unmarshal(text, &texts))
	require.Equal(t, texts.Constants["tool_call_not_run_error_prefix"], ToolCallNotRunErrorPrefix)
}

func TestToolCallOutcomesMatchTheConformanceSuite(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "texts.json"))
	require.NoError(t, err)
	var texts struct {
		Templates struct {
			ToolCallOutcome []struct {
				Input struct {
					Record AgentToolCall `json:"record"`
				} `json:"input"`
				Text string `json:"text"`
			} `json:"tool_call_outcome"`
		} `json:"templates"`
	}
	require.NoError(t, json.Unmarshal(text, &texts))
	require.NotEmpty(t, texts.Templates.ToolCallOutcome)
	for index, textCase := range texts.Templates.ToolCallOutcome {
		outcome, err := DescribeToolCallOutcome(textCase.Input.Record)
		require.NoError(t, err, "tool_call_outcome[%d]", index)
		require.Equal(t, textCase.Text, outcome, "tool_call_outcome[%d]", index)
	}
}

func TestToolCallNotesMatchTheConformanceSuite(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "texts.json"))
	require.NoError(t, err)
	var texts struct {
		Constants map[string]string `json:"constants"`
		Templates map[string][]struct {
			Input struct {
				Records []AgentToolCall `json:"records"`
			} `json:"input"`
			Text string `json:"text"`
		} `json:"templates"`
	}
	require.NoError(t, json.Unmarshal(text, &texts))
	require.Equal(t, texts.Constants["tool_call_note_truncation_marker"], ToolCallNoteTruncationMarker)
	require.Equal(t, texts.Constants["omitted_output_tool_result"], OmittedOutputToolResult)
	namesText, err := os.ReadFile(filepath.Join("..", "..", "conformance", "names.json"))
	require.NoError(t, err)
	var names struct {
		Limits map[string]int `json:"limits"`
	}
	require.NoError(t, json.Unmarshal(namesText, &names))
	require.Equal(t, names.Limits["tool_call_note_max_output_bytes"], ToolCallNoteMaxOutputBytes)
	// The Go core has no steering or cancel_turn yet; their notes use the same builder.
	for template, header := range map[string]string{
		"turn_failure_note":   TurnFailureNoteHeader,
		"turn_steered_note":   texts.Constants["turn_steered_note_header"],
		"turn_cancelled_note": texts.Constants["turn_cancelled_note_header"],
	} {
		cases := texts.Templates[template]
		require.NotEmpty(t, cases, template)
		for index, textCase := range cases {
			note, err := BuildToolCallNote(header, textCase.Input.Records)
			require.NoError(t, err, "%s[%d]", template, index)
			require.Equal(t, textCase.Text, note, "%s[%d]", template, index)
		}
	}
}

// Only the three contract roles are valid; every reader of a stored message rejects any other.
func TestMessageRoleIsValidOnlyForTheContractValues(t *testing.T) {
	t.Parallel()
	for _, role := range []MessageRole{MessageRoleUser, MessageRoleAssistant, MessageRoleTool} {
		require.True(t, role.IsValid(), role)
		var decoded MessageRole
		require.NoError(t, json.Unmarshal([]byte(`"`+string(role)+`"`), &decoded))
	}
	for _, role := range []MessageRole{"", "system", "bot", "User", " user"} {
		require.False(t, role.IsValid(), role)
		var decoded MessageRole
		require.Error(t, json.Unmarshal([]byte(`"`+string(role)+`"`), &decoded), role)
	}
}

// Only server-zd's state-limit failure ends the session; a value over its own limit shares the type.
func TestStateLimitFailureNeedsTheTypeAndTheRunStateText(t *testing.T) {
	t.Parallel()
	for detail, isStateLimit := range map[string]bool{
		"run state of 140213 bytes exceeds the maximum of 131072 bytes":        true,
		"active run state of 183889 bytes exceeds the maximum of 131072 bytes": true,
		"value of 200000 bytes exceeds the maximum of 131072 bytes":            false,
	} {
		require.Equal(t, isStateLimit, isStateLimitFailure(&dex.RecoveryErrorInfo{ErrorType: "ValueTooLarge", Detail: detail}), detail)
		require.False(t, isStateLimitFailure(&dex.RecoveryErrorInfo{ErrorType: "FLOW_ERROR_TYPE_WORKER_API_FAIL", Detail: detail}), detail)
	}
	require.False(t, isStateLimitFailure(nil))
}
