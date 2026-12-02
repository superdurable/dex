// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package integ

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/stretchr/testify/require"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/agentstest"
	"github.com/superdurable/dex/agents/go/core/builtinloop"
	"github.com/superdurable/dex/sdk-go/dex"
)

// approvingAgentFlowType is the agent whose approval modes come from DEX_AGENTS_APPROVAL_MODES.
const approvingAgentFlowType = "ApprovingAgent"

// newApprovingAgentFlow builds an agent with edit_file (low risk), shell (rule argument command), and
// deploy (never).
//
// spec is "none" for no provider, "<allowed>[;<default>]" with comma-separated modes, or "" for
// "low_risk,all". A user text "call <tool> <json> && call <tool> <json>" asks for those calls.
func newApprovingAgentFlow(coordinationDir string, spec string) (dex.Flow, error) {
	tools := scriptedTools{coordinationDir: coordinationDir}
	var functionTools []*builtinloop.FunctionTool
	for _, name := range []string{"edit_file", "shell", "deploy"} {
		tool, err := builtinloop.NewFunctionTool(name, "Run "+name+".", json.RawMessage(`{"type":"object"}`),
			dexagents.ToolEffectNonIdempotentWrite,
			func(context.Context, json.RawMessage, builtinloop.ToolCallContext) (string, error) {
				return name + " ran", tools.recordCall(name)
			})
		if err != nil {
			return nil, err
		}
		functionTools = append(functionTools, tool)
	}
	isRequired := true
	sessionOptions := []dexagents.AgentSessionOption{dexagents.WithToolPolicies(map[string]dexagents.ToolPolicy{
		"edit_file": {Effect: dexagents.ToolEffectIdempotentWrite, RequiresApproval: &isRequired,
			AutoApprovalTag: dexagents.LowRiskApprovalMode},
		"shell":  {Effect: dexagents.ToolEffectNonIdempotentWrite, ApprovalRuleArgument: "command"},
		"deploy": {Effect: dexagents.ToolEffectNonIdempotentWrite, AutoApprovalTag: dexagents.AutoApprovalNever},
	})}
	if spec == "" {
		spec = "low_risk,all"
	}
	if spec != "none" {
		allowedText, defaultMode, _ := strings.Cut(spec, ";")
		modes, err := dexagents.NewStandardApprovalModes(strings.Split(allowedText, ","),
			dexagents.StandardApprovalModesOptions{DefaultMode: defaultMode})
		if err != nil {
			return nil, err
		}
		sessionOptions = append(sessionOptions, dexagents.WithApprovalModes(modes))
	}
	definition, err := builtinloop.NewAgentDefinition("approving", "You run the calls the user names.",
		agentstest.NewScriptedModelClient(respondWithNamedCalls), builtinloop.WithFunctionTools(functionTools...))
	if err != nil {
		return nil, err
	}
	return builtinloop.NewBuiltinAgentSessionFlow(definition, approvingAgentFlowType, sessionOptions...)
}

// respondWithNamedCalls asks for the calls the last user text names, with IDs "<turn>-call-<index>".
func respondWithNamedCalls(request builtinloop.ModelRequest) (agentstest.ScriptedModelReply, error) {
	userTexts := agentstest.UserTexts(request)
	lastText := userTexts[len(userTexts)-1]
	results := agentstest.ToolResults(request)
	if !strings.HasPrefix(lastText, "call ") {
		return agentstest.ScriptedModelReply{Text: "You said: " + lastText}, nil
	}
	if len(results) > 0 {
		outputs := []string{}
		for _, result := range results {
			outputs = append(outputs, result.Output)
		}
		return agentstest.ScriptedModelReply{Text: "Done: " + strings.Join(outputs, "; ")}, nil
	}
	calls := []agentstest.ScriptedToolCall{}
	for index, part := range strings.Split(lastText, " && ") {
		toolName, arguments, _ := strings.Cut(strings.TrimPrefix(part, "call "), " ")
		calls = append(calls, agentstest.ScriptedToolCall{
			ToolName: toolName, Arguments: arguments,
			ToolCallID: fmt.Sprintf("%s-call-%d", request.Metadata.TurnID, index),
		})
	}
	return toolCalls(calls...), nil
}

func (stack *agentTestStack) waitForApproval(sessionID string) dexagents.AgentSnapshot {
	stack.t.Helper()
	return stack.waitForSnapshot(approvingAgentFlowType, sessionID, "a pending approval",
		func(snapshot dexagents.AgentSnapshot) bool { return len(snapshot.PendingInterrupts) > 0 })
}

// autoApprovedPayloads returns the tool_call_auto_approved payloads of every turn through turnCount.
func (stack *agentTestStack) autoApprovedPayloads(sessionID string, turnCount int) []map[string]any {
	stack.t.Helper()
	lastTurn := fmt.Sprintf("turn-%d", turnCount)
	events := stack.eventsUntil(approvingAgentFlowType, sessionID, func(event dexagents.AgentEvent) bool {
		return event.TurnID != nil && *event.TurnID == lastTurn &&
			(event.Type == string(dexagents.AgentEventTypeTurnCompleted) || event.Type == string(dexagents.AgentEventTypeTurnFailed))
	})
	payloads := []map[string]any{}
	for _, event := range events {
		if event.Type == string(dexagents.AgentEventTypeToolCallAutoApproved) {
			var payload map[string]any
			require.NoError(stack.t, json.Unmarshal([]byte(event.Payload), &payload))
			payloads = append(payloads, payload)
		}
	}
	return payloads
}

func remember(interruptID string, isApproved bool, kind string) dexagents.ResolveInterruptRequest {
	return dexagents.ResolveInterruptRequest{InterruptID: interruptID, Approved: isApproved, RememberRuleKind: kind}
}

func modeNames(descriptors []dexagents.ApprovalModeDescriptor) []string {
	names := []string{}
	for _, descriptor := range descriptors {
		names = append(names, descriptor.Mode)
	}
	return names
}

// Without a provider, every call asks, and set_approval_policy and remember_rule_kind change nothing.
func TestASessionWithoutApprovalModesAsksAndRefusesEveryChange(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("none")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "no-modes", ptr(`call shell {"command": "ls"}`), dex.StartFlowOptions{})
	require.NoError(t, err)
	waiting := stack.waitForApproval("no-modes")

	require.Empty(t, waiting.State.ApprovalModes)
	ask := dexagents.AskApprovalMode
	isStored, err := sessions.SetApprovalPolicy(ctx, "no-modes", dexagents.SetApprovalPolicyRequest{Mode: &ask})
	require.NoError(t, err)
	require.False(t, isStored)
	isResolved, err := sessions.ResolveInterruptWithRequest(ctx, "no-modes",
		remember(waiting.PendingInterrupts[0].InterruptID, true, dexagents.ToolApprovalRule))
	require.NoError(t, err)
	require.False(t, isResolved)
	stillWaiting, err := sessions.GetAgentSnapshot(ctx, "no-modes")
	require.NoError(t, err)
	require.Len(t, stillWaiting.PendingInterrupts, 1)
	require.Nil(t, stillWaiting.ApprovalPolicy)
}

// A mode approves only the calls it covers, a waiting call keeps waiting, and never stays with a person.
func TestAModeApprovesOnlyTheCallsItCoversAndNeverLowersTheFloor(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("low_risk,all")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "modes", ptr(`call edit_file {"path": "a"}`), dex.StartFlowOptions{})
	require.NoError(t, err)
	waiting := stack.waitForApproval("modes")
	require.Equal(t, []string{"low_risk", "all"}, modeNames(waiting.State.ApprovalModes))
	edit := waiting.PendingInterrupts[0]
	unknown, lowRisk, all := "unknown", dexagents.LowRiskApprovalMode, dexagents.AllApprovalMode
	isStored, err := sessions.SetApprovalPolicy(ctx, "modes", dexagents.SetApprovalPolicyRequest{Mode: &unknown})
	require.NoError(t, err)
	require.False(t, isStored)
	isStored, err = sessions.SetApprovalPolicy(ctx, "modes", dexagents.SetApprovalPolicyRequest{Mode: &lowRisk})
	require.NoError(t, err)
	require.True(t, isStored)
	afterSwitch, err := sessions.GetAgentSnapshot(ctx, "modes")
	require.NoError(t, err)
	require.Len(t, afterSwitch.PendingInterrupts, 1, "a waiting call keeps waiting")
	require.Equal(t, edit.InterruptID, afterSwitch.PendingInterrupts[0].InterruptID)
	isResolved, err := sessions.ResolveInterrupt(ctx, "modes", edit.InterruptID, true, nil)
	require.NoError(t, err)
	require.True(t, isResolved)
	stack.waitForTurnCount(approvingAgentFlowType, "modes", 1)

	_, err = sessions.SendUserMessage(ctx, "modes", `call edit_file {"path": "b"} && call shell {"command": "ls"}`)
	require.NoError(t, err)
	waiting = stack.waitForApproval("modes")
	require.Equal(t, "shell", waiting.PendingInterrupts[0].ToolName)
	require.Len(t, waiting.PendingInterrupts, 1)
	isStored, err = sessions.SetApprovalPolicy(ctx, "modes", dexagents.SetApprovalPolicyRequest{Mode: &all})
	require.NoError(t, err)
	require.True(t, isStored)
	isResolved, err = sessions.ResolveInterrupt(ctx, "modes", waiting.PendingInterrupts[0].InterruptID, false, nil)
	require.NoError(t, err)
	require.True(t, isResolved)
	stack.waitForTurnCount(approvingAgentFlowType, "modes", 2)

	_, err = sessions.SendUserMessage(ctx, "modes", `call shell {"command": "ls"} && call deploy {"target": "prod"}`)
	require.NoError(t, err)
	waiting = stack.waitForApproval("modes")
	require.Len(t, waiting.PendingInterrupts, 1)
	deploy := waiting.PendingInterrupts[0]
	require.Equal(t, "deploy", deploy.ToolName)
	isResolved, err = sessions.ResolveInterruptWithRequest(ctx, "modes", remember(deploy.InterruptID, true, dexagents.ToolApprovalRule))
	require.NoError(t, err)
	require.False(t, isResolved, "a never call takes no rule")
	isResolved, err = sessions.ResolveInterrupt(ctx, "modes", deploy.InterruptID, true, nil)
	require.NoError(t, err)
	require.True(t, isResolved)
	snapshot := stack.waitForTurnCount(approvingAgentFlowType, "modes", 3)

	require.Equal(t, []map[string]any{
		{"tool_call_id": "turn-2-call-0", "source": "mode", "mode": "low_risk"},
		{"tool_call_id": "turn-3-call-0", "source": "mode", "mode": "all"},
	}, stack.autoApprovedPayloads("modes", 3))
	require.Equal(t, 2, stack.callCount("edit_file"))
	require.Equal(t, 1, stack.callCount("shell"))
	require.Equal(t, 1, stack.callCount("deploy"))
	require.Equal(t, "all", snapshot.ApprovalPolicy.Mode)
}

// The record of an auto-approved call keeps requires_approval and carries auto_approval and the tag.
func TestAnAutoApprovedRecordCarriesItsApproval(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("low_risk,all;low_risk")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "record", ptr(`call edit_file {"path": "a"} && call shell {"command": "ls"}`),
		dex.StartFlowOptions{})
	require.NoError(t, err)
	waiting := stack.waitForSnapshot(approvingAgentFlowType, "record", "the edit finished and the shell waiting",
		func(snapshot dexagents.AgentSnapshot) bool {
			return len(snapshot.PendingInterrupts) == 1 && slices.ContainsFunc(snapshot.ToolCalls,
				func(toolCall dexagents.AgentToolCall) bool {
					return toolCall.Status == dexagents.ToolCallStatusSucceeded
				})
		})
	records := map[string]dexagents.AgentToolCall{}
	for _, toolCall := range waiting.ToolCalls {
		records[toolCall.ToolName] = toolCall
	}
	lowRisk := dexagents.LowRiskApprovalMode
	require.True(t, records["edit_file"].RequiresApproval)
	require.Equal(t, &dexagents.AgentAutoApproval{Source: "mode", Mode: &lowRisk}, records["edit_file"].AutoApproval)
	require.Equal(t, &lowRisk, records["edit_file"].AutoApprovalTag)
	require.Nil(t, records["edit_file"].ResolverName)
	require.Nil(t, records["shell"].AutoApproval)
	require.Equal(t, ptr("command"), records["shell"].ApprovalRuleArgument)
	require.Equal(t, dexagents.ToolCallStatusAwaitingApproval, records["shell"].Status)
	require.Equal(t, &dexagents.AgentApprovalPolicy{Version: 1, Mode: lowRisk, Rules: []dexagents.AgentApprovalRule{}, NextRuleNumber: 1},
		waiting.ApprovalPolicy)
}

// A remembered exact command approves only that command, until a person removes the rule.
func TestARememberedExactCommandApprovesOnlyThatCommandUntilRemoved(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("low_risk,all")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "exact", ptr(`call shell {"command": "git status"}`), dex.StartFlowOptions{})
	require.NoError(t, err)
	interrupt := stack.waitForApproval("exact").PendingInterrupts[0]
	for _, refused := range []dexagents.ResolveInterruptRequest{
		remember(interrupt.InterruptID, false, dexagents.ExactArgumentApprovalRule),
		remember(interrupt.InterruptID, true, "prefix"),
	} {
		isResolved, err := sessions.ResolveInterruptWithRequest(ctx, "exact", refused)
		require.NoError(t, err)
		require.False(t, isResolved, refused)
	}
	request := remember(interrupt.InterruptID, true, dexagents.ExactArgumentApprovalRule)
	request.ResolverName = ptr("Alice")
	isResolved, err := sessions.ResolveInterruptWithRequest(ctx, "exact", request)
	require.NoError(t, err)
	require.True(t, isResolved)
	snapshot := stack.waitForTurnCount(approvingAgentFlowType, "exact", 1)
	require.NotNil(t, snapshot.ApprovalPolicy)
	require.Equal(t, "ask", snapshot.ApprovalPolicy.Mode)
	require.Len(t, snapshot.ApprovalPolicy.Rules, 1)
	rule := snapshot.ApprovalPolicy.Rules[0]
	require.Equal(t, []any{"rule-1", "exact_argument", "shell", "git status", "Alice"},
		[]any{rule.RuleID, rule.Kind, rule.ToolName, *rule.ArgumentValue, *rule.CreatedBy})
	require.NotEmpty(t, rule.CreatedAt)

	_, err = sessions.SendUserMessage(ctx, "exact", `call shell {"command": "git status"} && call shell {"command": "rm -rf ."}`)
	require.NoError(t, err)
	waiting := stack.waitForApproval("exact")
	require.Len(t, waiting.PendingInterrupts, 1)
	require.Equal(t, `{"command": "rm -rf ."}`, waiting.PendingInterrupts[0].Arguments)
	isResolved, err = sessions.ResolveInterrupt(ctx, "exact", waiting.PendingInterrupts[0].InterruptID, false, nil)
	require.NoError(t, err)
	require.True(t, isResolved)
	stack.waitForTurnCount(approvingAgentFlowType, "exact", 2)
	require.Equal(t, []map[string]any{{"tool_call_id": "turn-2-call-0", "source": "rule", "rule_id": "rule-1"}},
		stack.autoApprovedPayloads("exact", 2))

	isStored, err := sessions.SetApprovalPolicy(ctx, "exact", dexagents.SetApprovalPolicyRequest{RemoveRuleID: ptr("rule-9")})
	require.NoError(t, err)
	require.False(t, isStored)
	isStored, err = sessions.SetApprovalPolicy(ctx, "exact", dexagents.SetApprovalPolicyRequest{RemoveRuleID: ptr("rule-1")})
	require.NoError(t, err)
	require.True(t, isStored)
	_, err = sessions.SendUserMessage(ctx, "exact", `call shell {"command": "git status"}`)
	require.NoError(t, err)
	waiting = stack.waitForApproval("exact")
	require.Len(t, waiting.PendingInterrupts, 1)
	require.Equal(t, &dexagents.AgentApprovalPolicy{Version: 1, Mode: "ask", Rules: []dexagents.AgentApprovalRule{}, NextRuleNumber: 2},
		waiting.ApprovalPolicy)
}

// Two remembering approvals of one call race: one wins, and only its rule is added.
func TestTwoRememberingApprovalsOfOneCallAddOneRule(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("low_risk,all")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "race", ptr(`call shell {"command": "make"}`), dex.StartFlowOptions{})
	require.NoError(t, err)
	interrupt := stack.waitForApproval("race").PendingInterrupts[0]
	results := make([]bool, 2)
	errs := make([]error, 2)
	var group sync.WaitGroup
	for index := range results {
		group.Go(func() {
			results[index], errs[index] = sessions.ResolveInterruptWithRequest(ctx, "race",
				remember(interrupt.InterruptID, true, dexagents.ToolApprovalRule))
		})
	}
	group.Wait()
	require.NoError(t, errs[0])
	require.NoError(t, errs[1])
	slices.SortFunc(results, func(first bool, second bool) int {
		if first == second {
			return 0
		}
		if first {
			return 1
		}
		return -1
	})
	require.Equal(t, []bool{false, true}, results)
	snapshot := stack.waitForTurnCount(approvingAgentFlowType, "race", 1)
	require.NotNil(t, snapshot.ApprovalPolicy)
	require.Len(t, snapshot.ApprovalPolicy.Rules, 1)
	require.Equal(t, "rule-1", snapshot.ApprovalPolicy.Rules[0].RuleID)
}

// A stored mode the restarted Worker no longer offers counts as ask.
func TestAModeTheWorkerNoLongerOffersCountsAsAsk(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	worker := stack.startWorkerWithApprovalModes("low_risk,all")
	sessions := stack.sessions(approvingAgentFlowType)
	ctx := context.Background()
	_, err := sessions.StartSession(ctx, "removed-mode", ptr("hello"), dex.StartFlowOptions{})
	require.NoError(t, err)
	stack.waitForTurnCount(approvingAgentFlowType, "removed-mode", 1)
	all := dexagents.AllApprovalMode
	isStored, err := sessions.SetApprovalPolicy(ctx, "removed-mode", dexagents.SetApprovalPolicyRequest{Mode: &all})
	require.NoError(t, err)
	require.True(t, isStored)
	worker.Kill()

	stack.startWorkerWithApprovalModes("low_risk")
	_, err = sessions.SendUserMessage(ctx, "removed-mode", `call shell {"command": "ls"}`)
	require.NoError(t, err)
	waiting := stack.waitForSnapshot(approvingAgentFlowType, "removed-mode", "a pending approval in turn 2",
		func(snapshot dexagents.AgentSnapshot) bool {
			return len(snapshot.PendingInterrupts) > 0 && snapshot.State.ActiveTurnID != nil && *snapshot.State.ActiveTurnID == "turn-2"
		})
	require.Equal(t, []string{"low_risk"}, modeNames(waiting.State.ApprovalModes))
	require.Len(t, waiting.PendingInterrupts, 1)
	require.Equal(t, "all", waiting.ApprovalPolicy.Mode)
	isResolved, err := sessions.ResolveInterrupt(ctx, "removed-mode", waiting.PendingInterrupts[0].InterruptID, false, nil)
	require.NoError(t, err)
	require.True(t, isResolved)
	stack.waitForTurnCount(approvingAgentFlowType, "removed-mode", 2)
	require.Empty(t, stack.autoApprovedPayloads("removed-mode", 2))
}

// A default mode other than ask is stored when the session starts, and approves its first call.
func TestADefaultModeOtherThanAskIsStoredWhenTheSessionStarts(t *testing.T) {
	t.Parallel()
	stack := newAgentTestStack(t)
	stack.startWorkerWithApprovalModes("all;all")
	sessions := stack.sessions(approvingAgentFlowType)
	_, err := sessions.StartSession(context.Background(), "default-all", ptr(`call shell {"command": "ls"}`), dex.StartFlowOptions{})
	require.NoError(t, err)
	snapshot := stack.waitForTurnCount(approvingAgentFlowType, "default-all", 1)
	require.Equal(t, &dexagents.AgentApprovalPolicy{Version: 1, Mode: "all", Rules: []dexagents.AgentApprovalRule{}, NextRuleNumber: 1},
		snapshot.ApprovalPolicy)
	require.Equal(t, []map[string]any{{"tool_call_id": "turn-1-call-0", "source": "mode", "mode": "all"}},
		stack.autoApprovedPayloads("default-all", 1))
	require.Equal(t, 1, stack.callCount("shell"))
	require.NotContains(t, stack.executedStepTypes("default-all"), "AwaitToolApproval")
}
