---
section: Added
---
- CLI commands: approval modes. `approval.auto_modes` (default `[low_risk]`) and `approval.default_mode` (default `ask`), and `--approval-mode` for one run. See [Approval modes](https://docs.superdurable.io/reference/agents/cli#approval-modes).
- `low_risk`, labeled **Accept edits**, approves file writes inside the workspace, including Claude Code's `Write` and `Edit`. No mode or rule approves `approval.always` tools or writes into `.git`, `.dex`, or the configuration file.
- The plain chat's approval prompt takes `a` to approve and add a rule for this exact shell command or this tool; `/approvals` lists and switches the mode and removes rules.
- `resolve_turn_tool_policy` takes `auto_approval_tag` and `approval_rule_argument`. New `workspace_file_write_tag` and `cli_approval_modes`.
- `HarnessContext` gains `approval_modes` and `protected_paths`, and `with_turn_config` takes `approval_modes`. New configuration error `approval_mode_not_allowed`.
