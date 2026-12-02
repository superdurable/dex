---
section: Added
---
- Python and TypeScript cores: approval modes and rules. An `ApprovalModeProvider` in `AgentSessionOptions` approves calls without asking; `StandardApprovalModes` offers `low_risk` and `all`. See [Approval modes and rules](https://docs.superdurable.io/reference/agents/approvals#approval-modes).
- New `ToolPolicy.auto_approval_tag` (`never` always asks) and `approval_rule_argument`, the `ApprovalPolicy` Attribute, the `set_approval_policy` RPC, and `remember_rule_kind` on `resolve_interrupt`.
- New `AgentState.approval_modes`, `AgentToolCall.auto_approval`, and the `tool_call_auto_approved` event. Without a provider nothing changes; an earlier Worker asks for every call.
- `resolve_interrupt` also locks `ApprovalPolicy` and loads `AgentToolCalls`.
- Go: the new value types, `ApprovalPolicyAttribute`, and the remote-session `set_approval_policy` contract. The Go core offers no modes yet and returns false for `remember_rule_kind`.
