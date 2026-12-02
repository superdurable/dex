---
section: Added
---
- CLI commands, Python and TypeScript: approval modes. `approval.auto_modes`
  (default `[low_risk]`) lists the modes sessions may switch to, and
  `approval.default_mode` (default `ask`) the mode they start in;
  `--approval-mode` sets both for one run. `low_risk`, labeled **Accept
  edits**, approves file writes inside the workspace, including Claude Code's
  `Write` and `Edit`. No mode or rule approves `approval.always` tools or
  writes into `.git`, `.dex`, or the configuration file.
- The plain chat's approval prompt takes `a` to approve and add a rule for
  this exact shell command or this tool, and `/approvals` lists and switches
  the mode and removes rules.
- `resolve_turn_tool_policy` takes `auto_approval_tag` and
  `approval_rule_argument`; new `workspace_file_write_tag` and
  `cli_approval_modes`; `HarnessContext` gains `approval_modes` and
  `protected_paths`; `with_turn_config` takes `approval_modes`. A new
  configuration error, `approval_mode_not_allowed`.
