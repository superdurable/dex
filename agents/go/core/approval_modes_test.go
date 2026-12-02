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
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/sdk-go/dex"
)

func newBothModes(t *testing.T) *StandardApprovalModes {
	t.Helper()
	modes, err := NewStandardApprovalModes([]string{LowRiskApprovalMode, AllApprovalMode}, StandardApprovalModesOptions{})
	require.NoError(t, err)
	return modes
}

func approvalCall(toolName string, arguments string, tag string, ruleArgument string) AgentToolCall {
	return AgentToolCall{
		ToolCallID: "call-1", TurnID: "turn-1", ToolName: toolName, Arguments: arguments,
		Effect: ToolEffectNonIdempotentWrite, RequiresApproval: true, Status: ToolCallStatusAwaitingApproval,
		AutoApprovalTag: optionalText(tag), ApprovalRuleArgument: optionalText(ruleArgument),
	}
}

func TestStandardApprovalModesRefusesUnknownRepeatedAndUnallowedDefaultModes(t *testing.T) {
	t.Parallel()
	for name, testCase := range map[string]struct {
		allowed     []string
		defaultMode string
	}{
		"unknown mode":          {allowed: []string{"classifier"}},
		"repeated mode":         {allowed: []string{AllApprovalMode, AllApprovalMode}},
		"default not allowed":   {allowed: []string{LowRiskApprovalMode}, defaultMode: AllApprovalMode},
		"ask is not selectable": {allowed: []string{AskApprovalMode}},
	} {
		_, err := NewStandardApprovalModes(testCase.allowed, StandardApprovalModesOptions{DefaultMode: testCase.defaultMode})
		require.Error(t, err, name)
	}
	modes, err := NewStandardApprovalModes([]string{AllApprovalMode, LowRiskApprovalMode}, StandardApprovalModesOptions{
		DefaultMode: AllApprovalMode, Labels: map[string]string{LowRiskApprovalMode: "Accept edits"},
	})
	require.NoError(t, err)
	require.Equal(t, []ApprovalModeDescriptor{
		{Mode: AllApprovalMode, Label: "Auto-approve all", Description: "Approves every call except those that always need a person."},
		{Mode: LowRiskApprovalMode, Label: "Accept edits", Description: "Approves calls the application marks low risk."},
	}, OfferedApprovalModes(modes))
	require.Equal(t, &AgentApprovalPolicy{Version: 1, Mode: AllApprovalMode, Rules: []AgentApprovalRule{}, NextRuleNumber: 1},
		InitialApprovalPolicy(modes))
	require.Nil(t, InitialApprovalPolicy(newBothModes(t)))
	require.Nil(t, InitialApprovalPolicy(nil))
}

// A mode approves only the calls it covers, and nothing lowers the never floor.
func TestDecideAutoApprovalFollowsTheDecisionOrder(t *testing.T) {
	t.Parallel()
	modes := newBothModes(t)
	edit := approvalCall("edit_file", `{"path": "a"}`, LowRiskApprovalMode, "")
	shell := approvalCall("shell", `{"command": "ls"}`, "", "command")
	deploy := approvalCall("deploy", `{"target": "prod"}`, AutoApprovalNever, "")
	policy := func(mode string, rules ...AgentApprovalRule) *AgentApprovalPolicy {
		return &AgentApprovalPolicy{Version: 1, Mode: mode, Rules: rules, NextRuleNumber: int64(len(rules) + 1)}
	}
	lowRisk, all := LowRiskApprovalMode, AllApprovalMode

	require.Nil(t, DecideAutoApproval(nil, policy(AllApprovalMode), edit), "no provider")
	require.Nil(t, DecideAutoApproval(modes, nil, edit), "unset policy uses the default mode ask")
	require.Equal(t, &AgentAutoApproval{Source: "mode", Mode: &lowRisk}, DecideAutoApproval(modes, policy(lowRisk), edit))
	require.Nil(t, DecideAutoApproval(modes, policy(lowRisk), shell))
	require.Equal(t, &AgentAutoApproval{Source: "mode", Mode: &all}, DecideAutoApproval(modes, policy(all), shell))
	require.Nil(t, DecideAutoApproval(modes, policy(all), deploy), "never stays with a person")
	notRequired := shell
	notRequired.RequiresApproval = false
	require.Nil(t, DecideAutoApproval(modes, policy(all), notRequired))

	toolRule := AgentApprovalRule{RuleID: "rule-1", Kind: ToolApprovalRule, ToolName: "deploy"}
	require.Nil(t, DecideAutoApproval(modes, policy(AskApprovalMode, toolRule), deploy), "a rule never passes never")
	shellRule := AgentApprovalRule{RuleID: "rule-2", Kind: ToolApprovalRule, ToolName: "shell"}
	ruleID := "rule-2"
	require.Equal(t, &AgentAutoApproval{Source: "rule", RuleID: &ruleID},
		DecideAutoApproval(modes, policy(AskApprovalMode, shellRule), shell))
	unknownKind := AgentApprovalRule{RuleID: "rule-3", Kind: "prefix", ToolName: "shell"}
	require.Nil(t, DecideAutoApproval(modes, policy(AskApprovalMode, unknownKind), shell))
	future := policy(AllApprovalMode, shellRule)
	future.Version = 2
	require.Nil(t, DecideAutoApproval(modes, future, shell), "an unknown layout version asks")
	require.Nil(t, DecideAutoApproval(modes, policy("classifier"), shell), "a mode the Worker does not offer asks")
}

// failingProvider panics or fails in the methods its fields name; it offers mode "trusted".
type failingProvider struct {
	panicsIn   string
	failsIn    string
	reason     string
	isAccepted bool
}

func (provider failingProvider) fail(method string) error {
	if provider.panicsIn == method {
		panic("provider bug in " + method)
	}
	if provider.failsIn == method {
		return errors.New("provider error in " + method)
	}
	return nil
}

func (provider failingProvider) Modes() []ApprovalModeDescriptor {
	_ = provider.fail("Modes")
	return []ApprovalModeDescriptor{
		{Mode: "trusted", Label: "Trusted"}, {Mode: "trusted", Label: "Again"},
		{Mode: AskApprovalMode, Label: "Ask"}, {Mode: "Bad-Mode", Label: "Bad"},
	}
}

func (provider failingProvider) DefaultMode() string {
	_ = provider.fail("DefaultMode")
	return "trusted"
}

func (provider failingProvider) Decide(AgentToolCall, string) (*AutoApprovalDecision, error) {
	if err := provider.fail("Decide"); err != nil {
		return nil, err
	}
	return &AutoApprovalDecision{Reason: provider.reason}, nil
}

func (provider failingProvider) AcceptsRule(AgentApprovalRule, AgentToolCall) (bool, error) {
	if err := provider.fail("AcceptsRule"); err != nil {
		return false, err
	}
	return provider.isAccepted, nil
}

// A provider that panics or fails counts as "ask a person"; invalid and repeated modes are dropped.
func TestAProviderThatPanicsOrFailsAsksAPerson(t *testing.T) {
	t.Parallel()
	call := approvalCall("shell", `{"command": "ls"}`, "", "command")
	require.Equal(t, []ApprovalModeDescriptor{{Mode: "trusted", Label: "Trusted"}}, OfferedApprovalModes(failingProvider{}))
	require.Equal(t, "trusted", EffectiveApprovalMode(failingProvider{}, nil))
	require.Nil(t, OfferedApprovalModes(failingProvider{panicsIn: "Modes"}))
	require.Equal(t, AskApprovalMode, EffectiveApprovalMode(failingProvider{panicsIn: "DefaultMode"}, nil))
	for _, provider := range []failingProvider{{panicsIn: "Decide"}, {failsIn: "Decide"}, {panicsIn: "Modes"}} {
		require.Nil(t, DecideAutoApproval(provider, nil, call), provider)
	}
	rule := AgentApprovalRule{RuleID: "rule-1", Kind: ToolApprovalRule, ToolName: "shell"}
	askWithRule := &AgentApprovalPolicy{Version: 1, Mode: AskApprovalMode, Rules: []AgentApprovalRule{rule}, NextRuleNumber: 2}
	for _, provider := range []failingProvider{{panicsIn: "AcceptsRule"}, {failsIn: "AcceptsRule"}, {isAccepted: false}} {
		require.Nil(t, DecideAutoApproval(provider, askWithRule, call), provider)
		require.Nil(t, NewApprovalRule(provider, nil, call, ToolApprovalRule, nil, "2026-12-02T00:00:00.000Z"), provider)
	}

	long := failingProvider{reason: strings.Repeat("é", MaxAutoApprovalReasonChars+10)}
	approval := DecideAutoApproval(long, nil, call)
	require.NotNil(t, approval)
	require.Equal(t, strings.Repeat("é", MaxAutoApprovalReasonChars), *approval.Reason)
	require.Nil(t, DecideAutoApproval(failingProvider{}, nil, call).Reason, "an empty reason is not stored")
}

func TestRuleArgumentValueReadsOnlyATopLevelString(t *testing.T) {
	t.Parallel()
	for arguments, expected := range map[string]*string{
		`{"command": "git status"}`:        ptr("git status"),
		`{"command": "a", "command": "b"}`: ptr("b"),
		`{"command": ""}`:                  ptr(""),
		`{"command": null}`:                nil,
		`{"command": ["ls"]}`:              nil,
		`{"command": 1}`:                   nil,
		`{"other": "ls"}`:                  nil,
		`["command"]`:                      nil,
		`null`:                             nil,
		`not json`:                         nil,
		`{"nested": {"command": "ls"}}`:    nil,
		`{"command": "café 😀"}`:            ptr("café 😀"),
	} {
		value, hasValue := RuleArgumentValue(approvalCall("shell", arguments, "", "command"))
		if expected == nil {
			require.False(t, hasValue, arguments)
			continue
		}
		require.True(t, hasValue, arguments)
		require.Equal(t, *expected, value, arguments)
	}
	_, hasValue := RuleArgumentValue(approvalCall("shell", `{"command": "ls"}`, "", ""))
	require.False(t, hasValue, "no rule argument")
}

// NewApprovalRule adds rule-<n> once per kind, tool, and value, and refuses each documented case.
func TestNewApprovalRuleAddsEachRuleOnceWithinItsLimits(t *testing.T) {
	t.Parallel()
	modes := newBothModes(t)
	createdAt := "2026-12-02T00:00:00.000Z"
	alice := "Alice"
	shell := approvalCall("shell", `{"command": "git status"}`, "", "command")

	added := NewApprovalRule(modes, nil, shell, ExactArgumentApprovalRule, &alice, createdAt)
	require.NotNil(t, added)
	value := "git status"
	require.Equal(t, &AgentApprovalPolicy{Version: 1, Mode: AskApprovalMode, NextRuleNumber: 2, Rules: []AgentApprovalRule{{
		RuleID: "rule-1", Kind: ExactArgumentApprovalRule, ToolName: "shell", ArgumentValue: &value,
		CreatedBy: &alice, CreatedAt: createdAt,
	}}}, added)
	require.Equal(t, added, NewApprovalRule(modes, added, shell, ExactArgumentApprovalRule, nil, createdAt), "an equal rule is not added again")
	withTool := NewApprovalRule(modes, added, shell, ToolApprovalRule, nil, createdAt)
	require.Equal(t, []string{"rule-1", "rule-2"}, ruleIDs(withTool))
	require.Equal(t, int64(3), withTool.NextRuleNumber)
	require.Len(t, added.Rules, 1, "the input policy is not changed")

	full := &AgentApprovalPolicy{Version: 1, Mode: AskApprovalMode, NextRuleNumber: MaxApprovalRules + 1}
	for index := range MaxApprovalRules {
		full.Rules = append(full.Rules, AgentApprovalRule{RuleID: "rule-x", Kind: ToolApprovalRule, ToolName: string(rune('a' + index%26))})
	}
	future := &AgentApprovalPolicy{Version: 2, Mode: AskApprovalMode, Rules: []AgentApprovalRule{}, NextRuleNumber: 1}
	onlyLowRisk, err := NewStandardApprovalModes([]string{LowRiskApprovalMode}, StandardApprovalModesOptions{})
	require.NoError(t, err)
	none, err := NewStandardApprovalModes(nil, StandardApprovalModesOptions{})
	require.NoError(t, err)
	for name, testCase := range map[string]struct {
		provider ApprovalModeProvider
		policy   *AgentApprovalPolicy
		call     AgentToolCall
		kind     string
	}{
		"no provider":             {nil, nil, shell, ToolApprovalRule},
		"never":                   {modes, nil, approvalCall("deploy", `{}`, AutoApprovalNever, ""), ToolApprovalRule},
		"unknown kind":            {modes, nil, shell, "prefix"},
		"no string rule argument": {modes, nil, approvalCall("shell", `{"command": 1}`, "", "command"), ExactArgumentApprovalRule},
		"value too long":          {modes, nil, approvalCall("shell", `{"command": "`+strings.Repeat("x", MaxApprovalRuleArgumentBytes+1)+`"}`, "", "command"), ExactArgumentApprovalRule},
		"rule limit":              {modes, full, shell, ToolApprovalRule},
		"unknown version":         {modes, future, shell, ToolApprovalRule},
		"tool rule past low risk": {onlyLowRisk, nil, shell, ToolApprovalRule},
		"no allowed mode":         {none, nil, shell, ExactArgumentApprovalRule},
	} {
		require.Nil(t, NewApprovalRule(testCase.provider, testCase.policy, testCase.call, testCase.kind, nil, createdAt), name)
	}
	atLimit := approvalCall("shell", `{"command": "`+strings.Repeat("é", MaxApprovalRuleArgumentBytes/2)+`"}`, "", "command")
	require.NotNil(t, NewApprovalRule(modes, nil, atLimit, ExactArgumentApprovalRule, nil, createdAt), "4096 UTF-8 bytes fit")
	require.NotNil(t, NewApprovalRule(onlyLowRisk, nil, shell, ExactArgumentApprovalRule, nil, createdAt))
	edit := approvalCall("edit_file", `{}`, LowRiskApprovalMode, "")
	require.NotNil(t, NewApprovalRule(onlyLowRisk, nil, edit, ToolApprovalRule, nil, createdAt))
}

func TestChangedApprovalPolicySwitchesModesAndRemovesRules(t *testing.T) {
	t.Parallel()
	modes := newBothModes(t)
	all, ask, unknown := AllApprovalMode, AskApprovalMode, "classifier"
	ruleOne, ruleNine := "rule-1", "rule-9"
	require.Nil(t, ChangedApprovalPolicy(nil, nil, &ask, nil), "no provider")
	require.Nil(t, ChangedApprovalPolicy(modes, nil, nil, nil), "nothing to change")
	require.Nil(t, ChangedApprovalPolicy(modes, nil, &unknown, nil))
	switched := ChangedApprovalPolicy(modes, nil, &all, nil)
	require.Equal(t, &AgentApprovalPolicy{Version: 1, Mode: all, Rules: []AgentApprovalRule{}, NextRuleNumber: 1}, switched)

	withRule := &AgentApprovalPolicy{Version: 1, Mode: all, NextRuleNumber: 2,
		Rules: []AgentApprovalRule{{RuleID: ruleOne, Kind: "later_kind", ToolName: "shell"}}}
	require.Nil(t, ChangedApprovalPolicy(modes, withRule, nil, &ruleNine))
	require.Equal(t, &AgentApprovalPolicy{Version: 1, Mode: ask, Rules: []AgentApprovalRule{}, NextRuleNumber: 2},
		ChangedApprovalPolicy(modes, withRule, &ask, &ruleOne), "a rule of an unknown kind can be removed")
	require.Len(t, withRule.Rules, 1, "the input policy is not changed")
	withRule.Version = 2
	require.Nil(t, ChangedApprovalPolicy(modes, withRule, &ask, nil))
}

func ruleIDs(policy *AgentApprovalPolicy) []string {
	ids := []string{}
	for _, rule := range policy.Rules {
		ids = append(ids, rule.RuleID)
	}
	return ids
}

func TestResolveToolPolicyKeepsTheApprovalFields(t *testing.T) {
	t.Parallel()
	resolved := ResolveToolPolicy("shell", map[string]ToolPolicy{"shell": {
		Effect: ToolEffectNonIdempotentWrite, AutoApprovalTag: LowRiskApprovalMode, ApprovalRuleArgument: "command",
	}}, ToolEffectUnclassified, nil)
	require.Equal(t, LowRiskApprovalMode, resolved.AutoApprovalTag)
	require.Equal(t, "command", resolved.ApprovalRuleArgument)
	require.True(t, *resolved.RequiresApproval)
}

func TestNewAgentSessionFlowRefusesBlankApprovalPolicyFields(t *testing.T) {
	t.Parallel()
	for name, policy := range map[string]ToolPolicy{
		"blank tag":           {Effect: ToolEffectRead, AutoApprovalTag: "  "},
		"blank rule argument": {Effect: ToolEffectRead, ApprovalRuleArgument: "\t"},
	} {
		_, err := NewAgentSessionFlow(noopRunner{}, "Agent", WithToolPolicies(map[string]ToolPolicy{"tool": policy}))
		require.Error(t, err, name)
	}
}

// noopRunner is a runner that the tests only pass to NewAgentSessionFlow.
type noopRunner struct {
	AgentFrameworkRunner
}

// The RPCs this core serves have the names, locks, and loads that names.json records.
func TestServedRPCDeclarationsMatchTheConformanceSuite(t *testing.T) {
	t.Parallel()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "names.json"))
	require.NoError(t, err)
	var names struct {
		RPCs []struct {
			Name              string   `json:"name"`
			IsTransactional   bool     `json:"is_transactional"`
			Locks             []string `json:"locks"`
			LoadAttributeMaps []string `json:"load_attribute_maps"`
			LoadChannels      []string `json:"load_channels"`
		} `json:"rpcs"`
	}
	require.NoError(t, json.Unmarshal(text, &names))
	flow, err := NewAgentSessionFlow(noopRunner{}, "Agent")
	require.NoError(t, err)
	served := map[string]*dex.RPCOptions{}
	for _, definition := range flow.GetRPCs() {
		options := rpcOptionsOf(definition)
		served[options.Name] = options
	}
	require.Contains(t, served, SetApprovalPolicyRPCName)
	matched := 0
	for _, expected := range names.RPCs {
		options, isServed := served[expected.Name]
		if !isServed {
			continue
		}
		matched++
		require.Equal(t, expected.IsTransactional, options.IsTransactional, expected.Name)
		locks := []string{}
		for _, lock := range options.LockAttributes {
			locks = append(locks, reflect.ValueOf(lock).FieldByName("name").String())
		}
		slices.Sort(locks)
		require.Equal(t, expected.Locks, locks, expected.Name)
		maps := []string{}
		for _, definition := range options.LoadAttributeMaps {
			maps = append(maps, reflect.ValueOf(definition).MethodByName("AttributeName").Call(nil)[0].String())
		}
		slices.Sort(maps)
		require.Equal(t, expected.LoadAttributeMaps, maps, expected.Name)
		channels := []string{}
		for _, definition := range options.LoadChannels {
			channels = append(channels, reflect.ValueOf(definition).MethodByName("ChannelName").Call(nil)[0].String())
		}
		slices.Sort(channels)
		require.Equal(t, expected.LoadChannels, channels, expected.Name)
	}
	require.Equal(t, len(served), matched, "every served RPC is in names.json")
}

// rpcOptionsOf reads the options a dex.RPCDef keeps; the SDK does not export them.
func rpcOptionsOf(definition dex.RPCDef) *dex.RPCOptions {
	field := reflect.ValueOf(definition).FieldByName("options")
	return (*dex.RPCOptions)(field.UnsafePointer())
}

// Values written before 0.6.20 decode, and encoding omits the approval fields they lack.
func TestValuesWithoutApprovalFieldsDecodeAndOmitThem(t *testing.T) {
	t.Parallel()
	var state AgentState
	require.NoError(t, json.Unmarshal([]byte(`{"status":"waiting_for_user_message"}`), &state))
	require.Empty(t, state.ApprovalModes)
	encoded, err := json.Marshal(state)
	require.NoError(t, err)
	require.NotContains(t, string(encoded), "approval_modes")

	var record AgentToolCall
	require.NoError(t, json.Unmarshal([]byte(`{"tool_call_id":"call-1","turn_id":"turn-1","tool_name":"shell",`+
		`"arguments":"{}","effect":"non_idempotent_write","requires_approval":true,"status":"awaiting_approval"}`), &record))
	encoded, err = json.Marshal(record)
	require.NoError(t, err)
	for _, field := range []string{"auto_approval", "auto_approval_tag", "approval_rule_argument"} {
		require.NotContains(t, string(encoded), `"`+field+`"`)
	}
	encoded, err = json.Marshal(ResolveInterruptRequest{InterruptID: "call-1", Approved: true})
	require.NoError(t, err)
	require.NotContains(t, string(encoded), "remember_rule_kind")

	var future AgentApprovalPolicy
	require.NoError(t, json.Unmarshal([]byte(`{"version":2,"mode":"classifier","rules":[],"next_rule_number":1,"new":1}`), &future))
	require.Equal(t, int64(2), future.Version)
	require.Nil(t, DecideAutoApproval(newBothModes(t), &future, approvalCall("shell", `{}`, "", "")))
}
