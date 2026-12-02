---
section: Added
---
- Go core: approval modes and rules, as in the Python and TypeScript cores. `WithApprovalModes` takes an `ApprovalModeProvider`; `NewStandardApprovalModes` offers `low_risk` and `all`. See [Approval modes and rules](https://docs.superdurable.io/reference/agents/approvals#approval-modes).
- Go: `ToolPolicy.AutoApprovalTag` and `ApprovalRuleArgument`, kept by `ResolveToolPolicy` and connector tools, and the `set_approval_policy` RPC on `AgentSessionFlow`.
- Go: `resolve_interrupt` adds a rule for `RememberRuleKind`, locks `ApprovalPolicy`, and loads `AgentToolCalls`. New `AgentSessionClient.SetApprovalPolicy` and `ResolveInterruptWithRequest`.
