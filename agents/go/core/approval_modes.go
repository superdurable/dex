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
	"fmt"
	"log/slog"
	"regexp"
	"slices"
)

// The approval mode and approval rule names of the session contract, shared with the Python and
// TypeScript cores. Since 0.6.20.
const (
	// AskApprovalMode is the mode that asks a person for every call. Every session offers it.
	AskApprovalMode = "ask"
	// AutoApprovalNever is the ToolPolicy.AutoApprovalTag that makes every call of a tool wait for
	// a person, whatever the session's mode and rules say.
	AutoApprovalNever = "never"
	// LowRiskApprovalMode is the StandardApprovalModes mode, and the ToolPolicy.AutoApprovalTag,
	// for calls the application marks low risk.
	LowRiskApprovalMode = "low_risk"
	// AllApprovalMode is the StandardApprovalModes mode that approves every call above the
	// AutoApprovalNever floor.
	AllApprovalMode = "all"
	// ToolApprovalRule is the AgentApprovalRule.Kind that approves every call of one tool.
	ToolApprovalRule = "tool"
	// ExactArgumentApprovalRule is the AgentApprovalRule.Kind that approves calls whose approval
	// rule argument has one exact string value.
	ExactArgumentApprovalRule = "exact_argument"
	// RuleAutoApprovalSource is the AgentAutoApproval.Source of a call that a session rule approved.
	RuleAutoApprovalSource = "rule"
	// ModeAutoApprovalSource is the AgentAutoApproval.Source of a call that the session's approval
	// mode approved.
	ModeAutoApprovalSource = "mode"
	// ApprovalPolicyVersion is the AgentApprovalPolicy.Version this release reads and writes.
	ApprovalPolicyVersion = 1
	// MaxApprovalRules is the most rules one session keeps; adding one more is refused.
	MaxApprovalRules = 100
	// MaxApprovalRuleArgumentBytes is the longest "exact_argument" value, in UTF-8 bytes, that a
	// rule may hold.
	MaxApprovalRuleArgumentBytes = 4096
	// MaxAutoApprovalReasonChars is the longest AgentAutoApproval.Reason, in Unicode code points;
	// the session cuts longer text.
	MaxAutoApprovalReasonChars = 500
)

var approvalModePattern = regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)

// AutoApprovalDecision approves one call without asking, as ApprovalModeProvider.Decide returns it.
//
// Since 0.6.20.
type AutoApprovalDecision struct {
	// Reason is optional text on why the mode approves the call, stored in
	// AgentAutoApproval.Reason. The session keeps the first MaxAutoApprovalReasonChars code
	// points. "" stores no reason.
	Reason string
}

// ApprovalModeProvider decides which calls that need approval a session approves on its own.
//
// Pass one to NewAgentSessionFlow with WithApprovalModes. The people who
// operate a session then pick an approval mode with the set_approval_policy
// RPC and keep approval rules that resolve_interrupt adds with
// ResolveInterruptRequest.RememberRuleKind. The session decides when it would
// raise a call's approval, in this order:
//
//  1. A call whose ToolPolicy.AutoApprovalTag is AutoApprovalNever waits for a
//     person. No provider can change that.
//  2. A session rule that matches the call, and that AcceptsRule accepts for
//     it, approves it.
//  3. Decide approves it under the session's mode.
//  4. Otherwise the call waits for a person, as without a provider.
//
// The session calls the provider inside the Step that would raise a call's
// approval and inside resolve_interrupt and set_approval_policy, so each
// method must be fast, must not do I/O, must be safe for concurrent use, and
// must return the same answer for the same input. A method that panics or
// returns an error counts as "ask a person"; the session logs it.
// StandardApprovalModes implements the common case; implement this interface
// for anything else, such as a classifier.
//
//	type trustedMode struct{}
//
//	func (trustedMode) Modes() []dexagents.ApprovalModeDescriptor {
//		return []dexagents.ApprovalModeDescriptor{{Mode: "trusted", Label: "Trusted"}}
//	}
//	func (trustedMode) DefaultMode() string { return dexagents.AskApprovalMode }
//	func (trustedMode) Decide(_ dexagents.AgentToolCall, mode string) (*dexagents.AutoApprovalDecision, error) {
//		if mode == "trusted" {
//			return &dexagents.AutoApprovalDecision{}, nil
//		}
//		return nil, nil
//	}
//	func (trustedMode) AcceptsRule(dexagents.AgentApprovalRule, dexagents.AgentToolCall) (bool, error) {
//		return true, nil
//	}
//
// Since 0.6.20.
type ApprovalModeProvider interface {
	// Modes returns the modes the session offers besides "ask", in display order. A mode whose ID
	// is "ask", is not valid for IsValidApprovalMode, or repeats an earlier one is dropped.
	Modes() []ApprovalModeDescriptor
	// DefaultMode returns the mode of a session nobody has changed: "ask" or one of Modes.
	// Anything else counts as "ask".
	DefaultMode() string
	// Decide reports whether the session's mode approves one call. The session never calls it for
	// a call that needs no approval, for a call tagged AutoApprovalNever, or for mode "ask". call is
	// the call's record, with its arguments, effect, AutoApprovalTag, and ApprovalRuleArgument; mode
	// is one of Modes. It returns a decision to approve the call, or nil to ask a person. An error
	// also asks a person.
	Decide(call AgentToolCall, mode string) (*AutoApprovalDecision, error)
	// AcceptsRule reports whether a session rule, of a kind the session knows, may approve one call
	// it matches. The session asks before it adds a rule for the call a person approves, and again
	// each time the rule matches a later call, so a change of this answer applies to rules that
	// sessions already keep. It returns true to let the rule approve the call. An error refuses it.
	AcceptsRule(rule AgentApprovalRule, call AgentToolCall) (bool, error)
}

// StandardApprovalModesOptions configures NewStandardApprovalModes.
//
// The zero value keeps mode "ask" for new sessions and the built-in labels
// and descriptions. Since 0.6.20.
type StandardApprovalModesOptions struct {
	// DefaultMode is the mode of a new session: "ask", the default when "", or one of the allowed
	// modes.
	DefaultMode string
	// Labels replace "Auto-approve low risk" and "Auto-approve all", by mode.
	Labels map[string]string
	// Descriptions replace the built-in descriptions, by mode.
	Descriptions map[string]string
}

// StandardApprovalModes offers the "low_risk" and "all" approval modes, as the application allows.
//
// "low_risk" approves calls whose ToolPolicy.AutoApprovalTag is "low_risk".
// "all" approves every call above the AutoApprovalNever floor. A rule for a
// whole tool is accepted only for calls an allowed mode would approve, so a
// rule never goes past the application's limit. A rule for one exact argument
// value is accepted whenever any mode is allowed. It is immutable and safe for
// concurrent use.
//
//	modes, err := dexagents.NewStandardApprovalModes([]string{dexagents.LowRiskApprovalMode},
//		dexagents.StandardApprovalModesOptions{Labels: map[string]string{"low_risk": "Accept edits"}})
//	if err != nil {
//		return err
//	}
//	yes := true
//	flow, err := dexagents.NewAgentSessionFlow(runner, "CodingAgent",
//		dexagents.WithToolPolicies(map[string]dexagents.ToolPolicy{
//			"write_file": {Effect: dexagents.ToolEffectIdempotentWrite, RequiresApproval: &yes,
//				AutoApprovalTag: dexagents.LowRiskApprovalMode},
//			"shell": {Effect: dexagents.ToolEffectNonIdempotentWrite, ApprovalRuleArgument: "command"},
//		}),
//		dexagents.WithApprovalModes(modes))
//
// Since 0.6.20.
type StandardApprovalModes struct {
	allowed     []string
	defaultMode string
	descriptors []ApprovalModeDescriptor
}

var (
	standardApprovalModeLabels = map[string]string{
		LowRiskApprovalMode: "Auto-approve low risk",
		AllApprovalMode:     "Auto-approve all",
	}
	standardApprovalModeDescriptions = map[string]string{
		LowRiskApprovalMode: "Approves calls the application marks low risk.",
		AllApprovalMode:     "Approves every call except those that always need a person.",
	}
)

// NewStandardApprovalModes creates the provider.
//
// allowed lists the modes sessions may pick besides "ask", from "low_risk"
// and "all", in display order. An empty list turns every mode and rule off.
// The slice and maps are copied.
//
// It returns an error when allowed holds an unknown or repeated mode, or
// options.DefaultMode is neither "ask" nor in allowed.
//
// Since 0.6.20.
func NewStandardApprovalModes(allowed []string, options StandardApprovalModesOptions) (*StandardApprovalModes, error) {
	for index, mode := range allowed {
		if _, isKnown := standardApprovalModeLabels[mode]; !isKnown {
			return nil, fmt.Errorf("StandardApprovalModes has no mode %q", mode)
		}
		if slices.Contains(allowed[:index], mode) {
			return nil, fmt.Errorf("StandardApprovalModes allowed lists mode %q twice", mode)
		}
	}
	defaultMode := options.DefaultMode
	if defaultMode == "" {
		defaultMode = AskApprovalMode
	}
	if defaultMode != AskApprovalMode && !slices.Contains(allowed, defaultMode) {
		return nil, fmt.Errorf("default mode %q is not \"ask\" or an allowed mode", defaultMode)
	}
	descriptors := make([]ApprovalModeDescriptor, 0, len(allowed))
	for _, mode := range allowed {
		label, hasLabel := options.Labels[mode]
		if !hasLabel {
			label = standardApprovalModeLabels[mode]
		}
		description, hasDescription := options.Descriptions[mode]
		if !hasDescription {
			description = standardApprovalModeDescriptions[mode]
		}
		descriptors = append(descriptors, ApprovalModeDescriptor{Mode: mode, Label: label, Description: description})
	}
	return &StandardApprovalModes{allowed: slices.Clone(allowed), defaultMode: defaultMode, descriptors: descriptors}, nil
}

// Modes returns one descriptor per allowed mode, in allowed order. The caller may modify the copy.
func (modes *StandardApprovalModes) Modes() []ApprovalModeDescriptor {
	return slices.Clone(modes.descriptors)
}

// DefaultMode returns the mode of a new session, StandardApprovalModesOptions.DefaultMode.
func (modes *StandardApprovalModes) DefaultMode() string {
	return modes.defaultMode
}

// Decide returns a decision for "all", and for "low_risk" on a call tagged "low_risk", when the mode
// is allowed; otherwise nil. It never returns an error.
func (modes *StandardApprovalModes) Decide(call AgentToolCall, mode string) (*AutoApprovalDecision, error) {
	if !slices.Contains(modes.allowed, mode) || !isCoveredByStandardMode(call, mode) {
		return nil, nil
	}
	return &AutoApprovalDecision{}, nil
}

// AcceptsRule returns true for an "exact_argument" rule when any mode is allowed, and for a "tool"
// rule when an allowed mode would approve call. It never returns an error.
func (modes *StandardApprovalModes) AcceptsRule(rule AgentApprovalRule, call AgentToolCall) (bool, error) {
	if len(modes.allowed) == 0 {
		return false, nil
	}
	if rule.Kind == ExactArgumentApprovalRule {
		return true, nil
	}
	return slices.ContainsFunc(modes.allowed, func(mode string) bool { return isCoveredByStandardMode(call, mode) }), nil
}

func isCoveredByStandardMode(call AgentToolCall, mode string) bool {
	if mode == AllApprovalMode {
		return true
	}
	return mode == LowRiskApprovalMode && call.AutoApprovalTag != nil && *call.AutoApprovalTag == LowRiskApprovalMode
}

// IsValidApprovalMode reports whether text can be an approval mode ID.
//
// It returns true for lowercase ASCII letters, digits, and underscores that
// start with a letter, at most 64 characters. Since 0.6.20.
func IsValidApprovalMode(mode string) bool {
	return approvalModePattern.MatchString(mode)
}

// OfferedApprovalModes returns the provider's valid modes, without "ask" and without repeats.
//
// The session writes them in AgentState.ApprovalModes. It returns nil when
// provider is nil or its Modes panics. Since 0.6.20.
func OfferedApprovalModes(provider ApprovalModeProvider) []ApprovalModeDescriptor {
	return offeredApprovalModes(slog.Default(), provider)
}

// EffectiveApprovalMode returns the mode the session applies now.
//
// policy is the ApprovalPolicy Attribute, or nil when unset. It returns the
// stored mode, or the provider's default when policy is nil, when that mode is
// one the provider offers now; otherwise "ask". A layout version this release
// does not know, a nil provider, and a provider that panics also give "ask".
// Since 0.6.20.
func EffectiveApprovalMode(provider ApprovalModeProvider, policy *AgentApprovalPolicy) string {
	return effectiveApprovalMode(slog.Default(), provider, policy)
}

// InitialApprovalPolicy returns the policy a new session stores, so readers see its starting mode.
//
// It returns a policy with the provider's default mode and no rules, or nil
// when provider is nil or the default mode is "ask". Since 0.6.20.
func InitialApprovalPolicy(provider ApprovalModeProvider) *AgentApprovalPolicy {
	return initialApprovalPolicy(slog.Default(), provider)
}

// DecideAutoApproval decides whether the session approves a call that needs approval on its own.
//
// The session calls it when it would raise the call's approval. Applications
// and tests may call it to preview a decision. policy is the ApprovalPolicy
// Attribute, or nil when unset. It returns which rule or mode approved the
// call, or nil to ask a person: always for a nil provider, a call that needs
// no approval, a call tagged AutoApprovalNever, or an unknown policy version.
// Since 0.6.20.
func DecideAutoApproval(provider ApprovalModeProvider, policy *AgentApprovalPolicy, call AgentToolCall) *AgentAutoApproval {
	return decideAutoApproval(slog.Default(), provider, policy, call)
}

// RuleMatchesCall reports whether a rule of a known kind matches a call.
//
// It returns true for a "tool" rule of the call's tool, and for an
// "exact_argument" rule whose value equals the call's rule argument; false for
// a kind this release does not know. Since 0.6.20.
func RuleMatchesCall(rule AgentApprovalRule, call AgentToolCall) bool {
	if rule.ToolName != call.ToolName {
		return false
	}
	switch rule.Kind {
	case ToolApprovalRule:
		return true
	case ExactArgumentApprovalRule:
		value, hasValue := RuleArgumentValue(call)
		return hasValue && rule.ArgumentValue != nil && value == *rule.ArgumentValue
	default:
		return false
	}
}

// RuleArgumentValue returns the string value of the call's rule argument.
//
// It returns the top-level argument named by AgentToolCall.ApprovalRuleArgument
// and true when the arguments are a JSON object and that argument is a
// string; otherwise "" and false. Since 0.6.20.
func RuleArgumentValue(call AgentToolCall) (string, bool) {
	if call.ApprovalRuleArgument == nil {
		return "", false
	}
	var arguments map[string]json.RawMessage
	if err := json.Unmarshal([]byte(call.Arguments), &arguments); err != nil || arguments == nil {
		return "", false
	}
	encoded, hasArgument := arguments[*call.ApprovalRuleArgument]
	if !hasArgument {
		return "", false
	}
	var value string
	if err := json.Unmarshal(encoded, &value); err != nil || string(encoded) == "null" {
		return "", false
	}
	return value, true
}

// NewApprovalRule returns the policy with a new rule for a call a person approves, or nil.
//
// policy is the ApprovalPolicy Attribute, or nil when unset. kind is "tool"
// or "exact_argument". createdBy is the approver's resolver name, or nil, and
// createdAt an RFC 3339 UTC time. When the session already keeps an equal
// rule, it returns the policy unchanged.
//
// It returns nil when provider is nil, the call is tagged AutoApprovalNever,
// the kind is unknown, the call has no string rule argument for
// "exact_argument", the value is longer than MaxApprovalRuleArgumentBytes, the
// session already keeps MaxApprovalRules rules, the layout version is
// unknown, or the provider refuses the rule. Since 0.6.20.
func NewApprovalRule(
	provider ApprovalModeProvider,
	policy *AgentApprovalPolicy,
	call AgentToolCall,
	kind string,
	createdBy *string,
	createdAt string,
) *AgentApprovalPolicy {
	return newApprovalRule(slog.Default(), provider, policy, call, kind, createdBy, createdAt)
}

// ChangedApprovalPolicy returns the policy after set_approval_policy, or nil to refuse it.
//
// policy is the ApprovalPolicy Attribute, or nil when unset. mode is the new
// mode, or nil to keep it; removeRuleID is a rule to remove, or nil. Removing
// a rule of an unknown kind is allowed.
//
// It returns nil when provider is nil, both arguments are nil, the mode is
// neither "ask" nor offered, the rule does not exist, or the layout version is
// unknown. Since 0.6.20.
func ChangedApprovalPolicy(
	provider ApprovalModeProvider,
	policy *AgentApprovalPolicy,
	mode *string,
	removeRuleID *string,
) *AgentApprovalPolicy {
	return changedApprovalPolicy(slog.Default(), provider, policy, mode, removeRuleID)
}

func offeredApprovalModes(logger *slog.Logger, provider ApprovalModeProvider) []ApprovalModeDescriptor {
	if provider == nil {
		return nil
	}
	descriptors, err := callApprovalModeProvider(func() ([]ApprovalModeDescriptor, error) { return provider.Modes(), nil })
	if err != nil {
		logger.Warn("ApprovalModeProvider.Modes failed; offering no modes", "error", err)
		return nil
	}
	var offered []ApprovalModeDescriptor
	for _, descriptor := range descriptors {
		if descriptor.Mode == AskApprovalMode || !IsValidApprovalMode(descriptor.Mode) ||
			slices.ContainsFunc(offered, func(existing ApprovalModeDescriptor) bool { return existing.Mode == descriptor.Mode }) {
			continue
		}
		offered = append(offered, descriptor)
	}
	return offered
}

func effectiveApprovalMode(logger *slog.Logger, provider ApprovalModeProvider, policy *AgentApprovalPolicy) string {
	if provider == nil {
		return AskApprovalMode
	}
	var mode string
	switch {
	case policy == nil:
		defaultMode, err := callApprovalModeProvider(func() (string, error) { return provider.DefaultMode(), nil })
		if err != nil {
			logger.Warn("ApprovalModeProvider.DefaultMode failed", "error", err)
			return AskApprovalMode
		}
		mode = defaultMode
	case policy.Version != ApprovalPolicyVersion:
		return AskApprovalMode
	default:
		mode = policy.Mode
	}
	isOffered := slices.ContainsFunc(offeredApprovalModes(logger, provider),
		func(descriptor ApprovalModeDescriptor) bool { return descriptor.Mode == mode })
	if !isOffered {
		return AskApprovalMode
	}
	return mode
}

func initialApprovalPolicy(logger *slog.Logger, provider ApprovalModeProvider) *AgentApprovalPolicy {
	if provider == nil {
		return nil
	}
	mode := effectiveApprovalMode(logger, provider, nil)
	if mode == AskApprovalMode {
		return nil
	}
	return &AgentApprovalPolicy{Version: ApprovalPolicyVersion, Mode: mode, Rules: []AgentApprovalRule{}, NextRuleNumber: 1}
}

func decideAutoApproval(
	logger *slog.Logger,
	provider ApprovalModeProvider,
	policy *AgentApprovalPolicy,
	call AgentToolCall,
) *AgentAutoApproval {
	if provider == nil || !call.RequiresApproval || isTaggedNever(call) {
		return nil
	}
	if policy != nil && policy.Version != ApprovalPolicyVersion {
		return nil
	}
	if policy != nil {
		for _, rule := range policy.Rules {
			if RuleMatchesCall(rule, call) && isRuleAccepted(logger, provider, rule, call) {
				ruleID := rule.RuleID
				return &AgentAutoApproval{Source: RuleAutoApprovalSource, RuleID: &ruleID}
			}
		}
	}
	mode := effectiveApprovalMode(logger, provider, policy)
	if mode == AskApprovalMode {
		return nil
	}
	decision, err := callApprovalModeProvider(func() (*AutoApprovalDecision, error) { return provider.Decide(call, mode) })
	if err != nil {
		logger.Warn("ApprovalModeProvider.Decide failed; asking a person", "tool_call_id", call.ToolCallID, "error", err)
		return nil
	}
	if decision == nil {
		return nil
	}
	approval := &AgentAutoApproval{Source: ModeAutoApprovalSource, Mode: &mode}
	if reason := truncateCodePoints(decision.Reason, MaxAutoApprovalReasonChars); reason != "" {
		approval.Reason = &reason
	}
	return approval
}

func newApprovalRule(
	logger *slog.Logger,
	provider ApprovalModeProvider,
	policy *AgentApprovalPolicy,
	call AgentToolCall,
	kind string,
	createdBy *string,
	createdAt string,
) *AgentApprovalPolicy {
	if provider == nil || isTaggedNever(call) || (kind != ToolApprovalRule && kind != ExactArgumentApprovalRule) {
		return nil
	}
	base := basePolicy(logger, provider, policy)
	if base.Version != ApprovalPolicyVersion || len(base.Rules) >= MaxApprovalRules {
		return nil
	}
	rule := AgentApprovalRule{
		RuleID:    fmt.Sprintf("rule-%d", base.NextRuleNumber),
		Kind:      kind,
		ToolName:  call.ToolName,
		CreatedBy: createdBy,
		CreatedAt: createdAt,
	}
	if kind == ExactArgumentApprovalRule {
		value, hasValue := RuleArgumentValue(call)
		if !hasValue || len(value) > MaxApprovalRuleArgumentBytes {
			return nil
		}
		rule.ArgumentValue = &value
	}
	if !isRuleAccepted(logger, provider, rule, call) {
		return nil
	}
	for _, existing := range base.Rules {
		if existing.Kind == rule.Kind && existing.ToolName == rule.ToolName &&
			equalOptionalText(existing.ArgumentValue, rule.ArgumentValue) {
			return &base
		}
	}
	return &AgentApprovalPolicy{
		Version:        ApprovalPolicyVersion,
		Mode:           base.Mode,
		Rules:          append(slices.Clone(base.Rules), rule),
		NextRuleNumber: base.NextRuleNumber + 1,
	}
}

func changedApprovalPolicy(
	logger *slog.Logger,
	provider ApprovalModeProvider,
	policy *AgentApprovalPolicy,
	mode *string,
	removeRuleID *string,
) *AgentApprovalPolicy {
	if provider == nil || (mode == nil && removeRuleID == nil) {
		return nil
	}
	base := basePolicy(logger, provider, policy)
	if base.Version != ApprovalPolicyVersion {
		return nil
	}
	newMode := base.Mode
	if mode != nil {
		isOffered := slices.ContainsFunc(offeredApprovalModes(logger, provider),
			func(descriptor ApprovalModeDescriptor) bool { return descriptor.Mode == *mode })
		if *mode != AskApprovalMode && !isOffered {
			return nil
		}
		newMode = *mode
	}
	rules := slices.Clone(base.Rules)
	if removeRuleID != nil {
		rules = slices.DeleteFunc(rules, func(rule AgentApprovalRule) bool { return rule.RuleID == *removeRuleID })
		if len(rules) == len(base.Rules) {
			return nil
		}
	}
	return &AgentApprovalPolicy{
		Version:        ApprovalPolicyVersion,
		Mode:           newMode,
		Rules:          nonNilSlice(rules),
		NextRuleNumber: base.NextRuleNumber,
	}
}

// basePolicy returns the stored policy, or the one an unset Attribute stands for.
func basePolicy(logger *slog.Logger, provider ApprovalModeProvider, policy *AgentApprovalPolicy) AgentApprovalPolicy {
	if policy != nil {
		return *policy
	}
	return AgentApprovalPolicy{
		Version:        ApprovalPolicyVersion,
		Mode:           effectiveApprovalMode(logger, provider, nil),
		Rules:          []AgentApprovalRule{},
		NextRuleNumber: 1,
	}
}

func isRuleAccepted(logger *slog.Logger, provider ApprovalModeProvider, rule AgentApprovalRule, call AgentToolCall) bool {
	isAccepted, err := callApprovalModeProvider(func() (bool, error) { return provider.AcceptsRule(rule, call) })
	if err != nil {
		logger.Warn("ApprovalModeProvider.AcceptsRule failed", "rule_id", rule.RuleID, "error", err)
		return false
	}
	return isAccepted
}

// callApprovalModeProvider turns a provider panic into an error, so it counts as "ask".
func callApprovalModeProvider[Result any](call func() (Result, error)) (result Result, err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			var zero Result
			result, err = zero, fmt.Errorf("panic: %v", recovered)
		}
	}()
	return call()
}

func isTaggedNever(call AgentToolCall) bool {
	return call.AutoApprovalTag != nil && *call.AutoApprovalTag == AutoApprovalNever
}

func equalOptionalText(first *string, second *string) bool {
	if first == nil || second == nil {
		return first == second
	}
	return *first == *second
}

func truncateCodePoints(text string, limit int) string {
	count := 0
	for index := range text {
		if count == limit {
			return text[:index]
		}
		count++
	}
	return text
}
