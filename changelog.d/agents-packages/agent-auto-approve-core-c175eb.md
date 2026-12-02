---
section: Added
---
- Python and TypeScript cores: approval modes and approval rules. An
  `ApprovalModeProvider` in `AgentSessionOptions` lets a session approve
  calls that need approval without asking, from its mode and its rules.
  `StandardApprovalModes` offers `low_risk` and `all`. See
  [Approval modes and rules](https://docs.superdurable.io/reference/agents/approvals#approval-modes).
- `ToolPolicy.auto_approval_tag` (`"never"` always asks) and
  `approval_rule_argument`; the new `ApprovalPolicy` Attribute and
  `set_approval_policy` RPC; `remember_rule_kind` on `ResolveInterruptRequest`;
  `AgentState.approval_modes`; `AgentToolCall.auto_approval`; and the
  `tool_call_auto_approved` event. Without a provider nothing changes.
- `resolve_interrupt` also locks `ApprovalPolicy` and loads `AgentToolCalls`.
  An earlier Worker asks for every call and ignores the new fields.
- Go: the new value types, `ApprovalPolicyAttribute`, and the remote-session
  `set_approval_policy` contract and client method. The Go core offers no
  modes yet; its `resolve_interrupt` returns false for `remember_rule_kind`.
