# Agents: Auto-Approval of Tool Calls

Status: the Python and TypeScript cores are being built (PR 2 below); the
rest is design only.
Builds on: [long-running-agents.md](../long-running-agents.md) (as built),
[agents-m3-operate.md](agents-m3-operate.md) ("Conditional approval" in O2, and
"Policy hook" in C13 under Later).

A session that runs tools asks a person to approve every call whose policy
requires it. That is right for a session someone watches. A session that runs
for hours, or one where the operator trusts the agent for this task, stalls on
every write. Today the only way around it is to change the tool policy in code,
or for a CLI agent to edit the configuration file and restart.

This plan lets an operator change, for one session and at any time, which
calls the session approves on its own. It follows the shape users know from
Claude Code permission modes and Codex approval presets: a mode switch that is
always one action away, and "don't ask again" on the approval itself. It keeps
what Dex adds over both: a call nobody approves waits durably instead of being
rejected, and every approval, by a person or a rule, is recorded with the call.

## Principles

The [M3 principles](agents-m3-operate.md#principles) apply. Four matter most here.

1. **Decide at the moment of approval.** The session decides whether a call
   waits at the point where it would raise the approval today, from committed
   state. A mode switch applies to the next call that needs approval, not the
   next turn.
2. **Mechanism in the core, policy in the application.** The core owns where
   and when the decision runs, the floor no policy can lower, the session
   state, the RPCs, and the record. What a mode covers is application code, so
   it can change without a core release or a data migration.
3. **Fail closed.** A mode, rule kind, or layout version that a Worker does not
   know approves nothing. The call waits, as it does today.
4. **Inert until enabled.** Without an approval mode provider, a session
   behaves exactly as it does today. Its state offers no modes, so clients show
   no control, and the new RPC returns `false`.

## Concepts

- **Approval mode.** A named setting of one session, such as **Ask every time**,
  **Auto-approve low risk**, or **Auto-approve all**. The application declares
  the modes it offers and what each covers. `ask` is always offered and is the
  default.
- **Approval rule.** A standing answer that one session keeps: approve every
  call of one tool, or every call of one tool whose rule argument has one exact
  value, such as the `Bash` call whose `command` is `git status`.
- **Floor.** A call whose `ToolPolicy` marks it `never` always waits for a
  person, whatever the mode and rules say.
- **Auto-approval.** A call that needed approval and that a rule or the mode
  approved. It runs as an approved call does today, and its record says which
  rule or mode approved it and why.

## Decision order

The session decides where it raises an approval today: for each new call
`RunModel` defers, and for a queued ordered write when its turn comes. In the
Python core both go through `_start_deferred_tool_call`; the TypeScript core
raises the approval in the same two places of `agent-session-steps.ts`. Today
the approval is raised when `requires_approval` is true. The new order is:

1. `requires_approval` is false: run the call. Unchanged.
2. The policy's `auto_approval_tag` is `never`: raise the approval. The core checks
   this before any application code runs.
3. The session has no approval mode provider: raise the approval.
4. A session rule matches the call, and the provider accepts that rule for this
   call: approve, with the rule as the source.
5. The provider's `decide` approves the call under the session's current mode:
   approve, with the mode and the provider's reason as the source.
6. Otherwise raise the approval.

Rules come before the mode so that "don't ask again for `git status`" works in
**Ask every time**. A rule whose kind the Worker does not know never matches. A
stored mode that the provider no longer offers, such as after the operator
removed it from the configuration, counts as `ask`. That is checked at
decision time, not only when the mode is set, so lowering the limit applies to
sessions that already run.

The decision reads `ApprovalPolicy` from the snapshot of the `RunModel` Step
that defers or starts the call. That Step makes the model call and holds no
lock, and its retries reuse their first snapshot. So a change applies to every
model call that starts after it commits, and the calls of a model call already
running follow the mode it started with. Locking `ApprovalPolicy` in `RunModel`
would make `set_approval_policy` wait out every model call. A stricter mode
therefore does not stop calls the current model response asks for; Stop does.
See [decision 11](#decisions).

Rejection is out of scope. The provider can approve or defer to a person; it
cannot deny. A deny policy is C13's "Policy hook" and needs its own design.

## Session state

A new Attribute, `ApprovalPolicy`, holds one value:

```text
AgentApprovalPolicy {
  version: 1
  mode: string                 # the provider's default mode when the Attribute is unset
  rules: [AgentApprovalRule]
  next_rule_number: int        # rule IDs are "rule-<n>"
}

AgentApprovalRule {
  rule_id: string              # assigned by the session
  kind: "tool" | "exact_argument"
  tool_name: string
  argument_value: string?      # exact_argument only
  created_by: string?          # resolver_name of the person who added it
  created_at: RFC 3339
}
```

It is a separate Attribute, not part of `SessionSettings`, for three reasons.
`SessionSettings` is the application's free-form JSON, which Dex Web edits as
raw text and which the session cannot validate when it is written. A separate
RPC validates the change when it is made, so an operator sees a refusal at
once instead of a failed turn later. And a separate RPC can later require a
different permission than `resolve_interrupt` without moving any data.

The layout carries `version`. A Worker that reads a version it does not know
treats the session as `ask`. Per [principle 6 of
M3](agents-m3-operate.md#principles), the layout is settled before the first
release that writes it.

The rules belong to the session. They end with it, and a fork copies them.
Persistent rules that apply to every session of an agent are application
configuration and stay outside this plan (see [Later](#later)).

## RPCs

### `set_approval_policy`

Input: an optional `mode` and an optional `remove_rule_id`. It locks
`ApprovalPolicy` only and applies the change to the current value, so two
concurrent changes never lose each other's rules. It returns `false`, and
changes nothing, when:

- the session has no approval mode provider;
- both fields are empty;
- the mode is neither `ask` nor one the provider offers;
- no rule has the ID.

It adds no rules. A rule is added only while approving a concrete call, so the
provider can check it against that call and the argument value comes from the
call, not from the client. One rule ID per call keeps the input within the
scalar types a graph Action declares.

It never touches `PendingInterrupts`. Switching the mode does not approve a
call that already waits. Claude Code and Codex behave the same way. Approving
the waiting call and changing the policy is one decision on the call, below.

### `resolve_interrupt` with `remember_rule_kind`

`ResolveInterruptRequest` gains an optional `remember_rule_kind`: `tool` or
`exact_argument`. The session builds the rule from the call: its tool, and for
`exact_argument` the string value of its `approval_rule_argument`. It applies
only with `approved=True` on a tool approval. A mode switch is a separate
`set_approval_policy` call, because it needs no atomicity with the approval. The RPC then locks `PendingInterrupts` and
`ApprovalPolicy`, resolves the interrupt and changes the policy in one commit,
or does neither and returns `false`. If another operator resolved the call
first, the rule is not added either. This matches Codex's
`acceptWithExecpolicyAmendment` and Claude Code's `PermissionRequest`
`updatedPermissions`: one answer, one effect.

Both RPCs need the session's existing action permission, the one passed to
`render_session_flow_graph`. Anyone who may approve one call may set the mode,
up to what the application offers.

## Application interface

`AgentSessionOptions` gains `approval_modes`, an `ApprovalModeProvider`:

```text
ApprovalModeProvider
  modes() -> [ApprovalModeDescriptor]           # mode, label, description; "ask" is implied
  default_mode() -> string                      # "ask" or one of modes()
  decide(call, mode) -> AutoApprovalDecision | None   # optional reason when it approves
  accepts_rule(rule, call) -> bool              # may this rule approve this call
```

`call` is the call's `AgentToolCall` record: tool name, arguments, effect,
approval display, and the two policy fields below, which the record keeps so a
queued ordered write is decided later with the policy it was deferred with. A
method that raises counts as "ask". `ToolPolicy` gains two optional fields:

- `auto_approval_tag`: `never`, or an application tag the provider reads, such
  as `low_risk`. The core interprets only `never`.
- `approval_rule_argument`: the argument an `exact_argument` rule matches, such
  as `command` for a shell tool. A tool without one offers only `tool` rules.

A library helper, `StandardApprovalModes(allowed=[...])`, implements the common
case. It offers `low_risk`, which approves calls tagged `low_risk`, and `all`,
which approves every call above the floor. It accepts a `tool` rule only for a
tool that a mode in `allowed` would cover, and an `exact_argument` rule
whenever `allowed` is not empty. An application replaces the helper when it
needs something else, such as a classifier like Claude Code's auto mode or
Codex auto-review. That is a new provider, with no core change.

Clients learn the offered modes from `AgentState`, which gains
`approval_modes: [ApprovalModeDescriptor]`. The session writes the provider's
descriptors when the session starts and when each turn starts, where it sets
`accepts_turn_control` today. Without a provider the field is empty. A session
started before the upgrade gets it at its next turn. The graph
template adds the `set_approval_policy` Action with the session's action
permission and no condition, like the other session Actions. See [decision
8](#decisions).

## Record

An auto-approved call's `AgentToolCall` keeps `requires_approval: true`, gets
status `APPROVED` without an interrupt, and gains `auto_approval`:

```text
AgentAutoApproval { source: "rule" | "mode", rule_id?, mode?, reason? }
```

A new `tool_call_auto_approved` event carries the same fields. It is a new
event, not a field of `tool_call_deferred`, because a queued ordered write is
deferred long before it is decided. `reason` is free text from the provider, cut
to 500 characters, so a future classifier can say why it approved.

The record lives while the turn runs, as every `AgentToolCall` does, and the
Step that decided stays in Flow history. This keeps [M3 decision
9](agents-m3-operate.md#decisions): no new persisted log of past calls.

An auto-approved call has no `resolver_name`. That field holds a name a person
declared. An older Dex Web that does not know `auto_approval` shows the call as
one that ran without asking, as it shows a read. See [decision 9](#decisions).

## CLI agents

The `dex-agents-*` commands use `StandardApprovalModes`.

| Configuration | Default | Meaning |
| --- | --- | --- |
| `approval.auto_modes` | `[low_risk]` | The modes sessions may choose besides `ask`. `[]` turns auto-approval off. `all` must be listed explicitly. |
| `approval.default_mode` | `ask` | The mode a new session starts in. Must be `ask` or in `auto_modes`. |
| `--approval-mode <mode>` | none | Starts the session in this mode, and adds it to `auto_modes` for this run. |

It is a list, not a highest mode, because modes need not be ordered: a later
classifier mode is neither above nor below `low_risk`. Codex's
`allowed_approval_policies` is a list for the same reason.

Tagging follows the tool, not its effect. Claude Code's `Write` is an
`idempotent_write` and its `Edit` is a `non_idempotent_write`, yet both are
workspace edits.

- `low_risk`, labeled **Accept edits**: the CLI's own file write tools, and a harness's replacement file
  tools, for a path inside `workspace` only.
- `never`: tools in `approval.always`, and any write to the configuration
  file, the `~/.dex` directory, or `.git` inside the workspace, so an agent
  cannot raise its own limit. Codex keeps `.git` and `.codex` read-only for the
  same reason.
- Untagged: shell commands, browser actions, connector and MCP writes, and file
  tools of harnesses without a workspace boundary (Pi, Deep Agents). Only `all`
  or a rule approves them.
- `approval_rule_argument`: `command` for shell tools.

`local_tools.shell.allow` and `approval.always` in session settings keep their
meaning. A command on the allow list still never needs approval.

The plain terminal chat adds `a` to its approval prompt: approve, and don't ask
again for this exact command, or this tool, in this session. `/approvals` shows
and switches the mode and lists the rules. The terminal UI (`dexcli
agents-tui`) adds Shift+Tab to cycle the offered modes, the current mode in its
footer. It reads the offered modes from the session's `AgentState`, as Dex
Web does, so the launch document needs no new capability.

## Prior art

| Product | Mode switch | "Don't ask again" | Admin limit | Unattended | Record of who approved |
| --- | --- | --- | --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/permission-modes.md) | Shift+Tab: Manual, Accept edits, Plan, Auto, Bypass | Per session for edits; written to `.claude/settings.local.json` for Bash and WebFetch | Managed settings; `disableBypassPermissionsMode`; deny wins at any level | Headless and SDK deny what needs approval | OTel `tool_decision` says "config", [not which rule](https://code.claude.com/docs/en/monitoring-usage.md) |
| [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web.md) | Accept edits, Plan, Auto; no Bypass | As above | The environment decides the modes; a VM with limited network | n/a | As above |
| [Codex CLI](https://learn.chatgpt.com/docs/agent-approvals-security) | `/permissions`: Read only, Default, Full access | Exact command for the session (in memory); prefix rule persisted to `~/.codex/rules` | `requirements.toml` `allowed_approval_policies` | `codex exec` rejects approvals | Rollout files do not keep approvals |
| [Codex cloud](https://learn.chatgpt.com/docs/cloud) | None | None | Environment and network settings | No per-call approval; isolated VM, review the diff after | n/a |

What we take: the mode switch and its presets, deny before allow, exact-match
session rules, "approve and remember" as one answer, an allowed list set by
whoever owns the machine, and the most permissive mode gated hard. Claude Code
does not offer Bypass in the cloud, and Codex's Full access turns the sandbox
off. A CLI agent runs on the operator's own machine with no sandbox, so `all`
is never on by default.

What differs: both reject a call that nobody can approve. A Dex session waits,
durably, until someone answers or the deadline passes. Neither records which
rule approved a call. Dex does, on the call.

## Order and PRs

Python and TypeScript first, per [M3 principle 9](agents-m3-operate.md#principles).

1. This design.
2. Cores, Python and TypeScript: `ApprovalPolicy`, the two RPCs, the decision
   order, `ToolPolicy` fields, the record, `StandardApprovalModes`,
   `AgentState.approval_modes`, the graph Action, conformance cases and
   transcripts.
3. CLI cores: configuration and schemas, tagging, the plain chat's `a` and
   `/approvals`, `--approval-mode`.
4. Dex Web: the mode control, "don't ask again" on the approval card, the rule
   list, and the auto-approved label on a call.
5. dexcli terminal UI: Shift+Tab, the footer, `/approvals`, and `a` on the
   approval panel.
6. Go core.

## Tests

Integration tests in the Python and TypeScript agents suites, with each case
also a conformance transcript, so both cores and later Go run the same
scenarios:

- A call above the floor waits under `ask`, runs without an interrupt under a
  mode that covers it, and its record carries `auto_approval`.
- A `never` call waits under `all`, and a provider that tries to approve it
  cannot.
- A mode switch committed while a call waits leaves that call waiting; the next
  call follows the new mode. Both commit orders of `set_approval_policy` and
  `RunModel` are covered.
- A queued ordered write is decided when its turn comes, under the mode at that
  time.
- `resolve_interrupt` with `remember_rule_kind` racing another `resolve_interrupt`: one
  wins, and the loser adds no rule.
- Two concurrent `set_approval_policy` calls each add a rule; both rules remain.
- A stored mode the provider no longer offers, and an unknown rule kind or
  layout version, approve nothing.
- A session without a provider: `set_approval_policy` and `remember_rule_kind` return
  `false`, and `AgentState.approval_modes` is empty.
- A Worker restart while a call waits: the decision and the record survive.

CLI conformance (`cli_config.json`): `auto_modes` and `default_mode`
validation, `--approval-mode`, the tagging table including the protected paths,
and a Pi or Deep Agents file write that stays untagged. Terminal UI end to end:
`a` adds a rule, `/approvals` and Shift+Tab switch the mode. Dex Web component
tests: the control, disabled modes with their reason, the combined button, the
rule list, the label.

## Documentation

- Docs, English and Simplified Chinese: a section in
  `agent-frameworks/approvals.mdx`, "Approve automatically", with the concepts,
  the decision order, and Dex Web and terminal use.
- Developer reference: `ApprovalModeProvider`, `StandardApprovalModes`, the
  RPCs, and the new fields, in SDK doc comments; the Dex Web reference for the
  controls.
- `agents/cli/README.md` and both schemas; `TERMINAL_UI_CONTRACT.md` for the
  capability and keys.
- Skills: no change. The floor, the provider, and the RPCs are dex-agents API
  behavior, which belongs in the Developer reference. The skills pattern "Keep
  per-session configuration ... a change applies at the next turn" stays true:
  approval modes are not turn configuration.
- Change-log fragments for `agents-packages`, `web`, `cli`, and `agents`.

## UI/UX

**Dex Web.** The session composer shows the mode control with the offered
modes. A mode the application does not offer is not shown; a stored mode that
is no longer offered shows **Ask every time** with a line saying why. Choosing
**Auto-approve all** first says that tools then run without a person on the
agent's machine. Each option lists what it covers, such as "Covers: Write,
Edit". The approval card adds one button, "Approve, and don't ask again for
`git status` in this session", or "for Bash in this session" for a tool
without a rule argument. It appears only when the policy accepts that rule. The
composer's popover lists the session's rules, each with its creator and a
remove button; a rule of an unknown kind shows its raw text and can still be
removed. An auto-approved call shows "Auto-approved · Accept edits" (the mode's label) or
"Auto-approved · rule: `git status`" where a person's name shows today.

**Terminal.** The footer shows the mode, as Claude Code's does. Shift+Tab cycles
the offered modes. The prompt offers `a`, labeled as session-only.

## Decisions

1. **The core decides, at the point of approval.** Rejected: the CLI deciding
   when it builds the call's policy, which reads settings only at turn start,
   cannot give Dex Web the limit, and leaves no record; and Dex Web clicking
   Approve, which works only while a tab is open.
2. **A separate Attribute and RPC, not `SessionSettings`.** Validation at write
   time, room for a separate permission, and no collision with application
   keys.
3. **Modes are application policy behind a provider.** What "low risk" means
   will change; a classifier mode is likely. Neither should need a core
   release.
4. **The floor is the core's.** No provider can approve a `never` call.
5. **A mode switch does not approve waiting calls.** The approval card offers
   approve and remember as one answer instead.
6. **Exact-argument rules, session scope only.** Prefix rules, which both
   Claude Code and Codex warn are not a security boundary, can come later as a
   new rule kind; an older Worker will then ignore them and ask.
7. **The same permission as approving one call.** Setting the mode gives no
   power an operator lacks today; the application's offered modes are the
   limit.
8. **Clients read the offered modes from `AgentState`.** Rejected: the Flow
   Definition Graph. The server keeps a stored graph whose `generated_at` is
   the same or later, so a changed offer would not replace it without a forced
   upload. And a CLI agent's offer comes from its configuration at launch, not
   from the deployed package. `accepts_turn_control` is the same kind of fact
   and already lives in `AgentState`. A stale offer cannot widen anything,
   because `set_approval_policy` and every decision check the provider.
9. **No `resolver_name` on auto-approvals.** The field means a name a person
   declared; a fixed text would give it a second meaning. Leaving it unset can
   be reversed later; setting it could not.
10. **Mode IDs are generic; labels belong to the application.** The id is
    stored in `ApprovalPolicy`, so renaming it needs a migration;
    `StandardApprovalModes` keeps `low_risk`. The label is display only. The
    CLI agents label `low_risk` **Accept edits**, which is what it covers there
    and matches Claude Code. Another application can label it by its own
    tools.

11. **Decide from `RunModel`'s snapshot, without a lock.** Rejected: a new
    short Step that locks `ApprovalPolicy` before raising approvals, which
    adds a Step type to every core and a Step per tool call for an edge case
    that Stop already covers; and locking `ApprovalPolicy` in `RunModel`,
    which blocks mode changes for the length of each model call.
12. **Rules are added only with an approval.** `set_approval_policy` changes
    the mode and removes rules. Rejected: free-form `add_rules`, which would
    let a client add a rule for a value no call ever had, unchecked by the
    provider against a real call.
## Non-goals

Denying calls by policy (C13). Persistent rules across sessions. Prefix or
pattern rules. A sandbox for local tools. Changing what `requires_approval`
means for any existing tool.

## Later

- **Persistent rules for CLI agents.** The terminal user owns the machine and
  could save a rule to the configuration file, as Claude Code's "don't ask
  again" writes `.claude/settings.local.json`. Dex Web never writes the file.
- **A classifier provider.** Both Claude Code and Codex return to asking a
  person after a run of denials, such as three in a row. A Dex provider would
  need the same circuit breaker.
- **A "deny instead of waiting" mode** for batch sessions, like Claude Code's
  `dontAsk` and `codex exec`.
- **Hosted sessions with a sandbox** (C12) could offer `all` by default, as the
  environment, not the operator, makes it safe.
