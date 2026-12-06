# Dex Agents for Go

`github.com/superdurable/dex/agents/go/core` (package `dexagents`) is the Go
core of Dex Agents. It provides the durable agent session Flow,
`AgentSessionFlow`, the `AgentFrameworkRunner` contract, and the built-in agent loop,
the built-in agent loop, with model clients on the official OpenAI and
Anthropic Go SDKs. The contract is
[agent-framework-adapters.md](https://github.com/superdurable/dex/blob/main/docs/design/plan/agent-framework-adapters.md),
the same one the Python core (`dex-agents`) and the TypeScript core
(`@superdurable/dex-agents`) implement.

One Flow execution is one agent session; the Flow ID is the session ID. Every
model call is one `RunModel` Step, and every tool call, READ included, is its
own Step. The tool call Steps of one model response run in parallel, and
`ResumeTurn` waits for their results before the next model call. A crash
repeats at most the one call that was running.

The Step types, persistence names, RPC names, event types, and wire values are
the shared contract. A Python or TypeScript Client drives a session that Go
Workers serve, and a Go Client drives a session that Python Workers serve.
The integration tests check these directions against a real Dex engine.

## Scope

The Go core is a subset of the Python and TypeScript cores, and is meant to
stay one.

Supported:

- the session core: the session Flow and its Steps, persistence, RPCs, and the
  `AgentEvents` Stream;
- approvals and approval deadlines;
- approval modes and approval rules: `WithApprovalModes`,
  `set_approval_policy`, and `remember_rule_kind` on `resolve_interrupt`
  (since 0.6.20; see [Approval modes](#approval-modes));
- effect classes, including single-attempt tools;
- the turn-failure note;
- incremental turn messages (A1: `ToolCallsRequested.NewMessages` and
  `UnfinishedTurnMessageBuilder`);
- `TurnCompleted.TurnError`, which ends a turn as failed without a retry, as
  `turn_error` in Python and `turnError` in TypeScript do (since 0.6.16);
- the end of a session at the state limit, which `AgentSessionClient` reports
  as Python's and TypeScript's clients do (since 0.6.16; see
  [At the state limit](#at-the-state-limit));
- session settings and `update_session_settings`, with the built-in loop model
  resolver;
- the built-in agent loop, with function tools and tool sources;
- Connectors as tools (package `connectortools`), with write ordering, bounded
  resends, and per-call tool Step options;
- the OpenAI (`openai-go`) and Anthropic (`anthropic-sdk-go`) model clients;
- framework adapters in their own modules: CloudWeGo Eino ADK agents run on
  this Flow with [`github.com/superdurable/dex/agents/go/eino`](../eino/README.md).

Not planned for Go Workers: questions (`ask_user`, `answer_question`, tool
input requests), `durable_wait`, steering and cancellation, plans and plan mode,
compaction, tool tasks, the MCP tool source, GenAI spans, and UI streams. Use
the Python or TypeScript core for an agent that needs any of them. A Go Client
still calls their RPCs on those Workers with package `remotesession`. A Go
framework adapter has the same scope as this core: it gets none of these
either.

Not supported yet: the built-in loop hook that ends or continues a turn at
the end of each loop iteration (`decideTurnContinuation` in TypeScript,
`decide_turn_continuation` in Python), and the `TurnContinued` runner outcome
behind it. A runner can still end a turn as failed with
`TurnCompleted.TurnError`, and the Go built-in loop never sets it. A Go
`RunModel` that takes over a continued turn ignores the extra run state key and
makes the next model call, with the continuation message as the last user
text.

### One language per Flow type

Serve each agent Flow type with Workers of one language. Dex routes every
Step to any Worker that registers it, so in a fleet of Go and Python or
TypeScript Workers, a Go Step can run inside a turn that a Worker with
steering began. Go Steps do not wait on steering or cancellation, or apply
plan mode or compaction, so such a session could stall or run a tool that the
turn forbids.

Each Go Step therefore checks the session first. When it finds state that
needs an addition this core lacks, it fails the session at once with a
`ForceFail` reason that names the state, instead of acting on it:

- a turn that accepts steering and cancellation (`accepts_turn_control`);
- a `planning` or `executing` turn;
- a `cancel_turn` request for the active turn;
- a `draft` or `active` plan, or a pending plan execution;
- a context summary.

A Go-only fleet never writes any of these. Keep an existing Python or
TypeScript session that used steering, plan mode, or compaction on Workers of
its original language: moved onto Go Workers, the guard fails it.

The Flow registers every
persistence name of the contract, so `get_agent_snapshot` and the Clients of
every core read every value.

### Calling sessions that other cores serve

Package `remotesession` is a Go Client for sessions that Python or TypeScript
Workers serve. `remotesession.RemoteSessionFlow` describes the complete session
RPC set of those cores, with the same names, locks, state loads, transaction
modes, and wire values: `send_user_message` (with `plan_mode` and `images`),
`steer_user_message`, `delete_queued_message`, `cancel_turn`,
`resolve_interrupt`, `answer_question`, `execute_plan`,
`update_session_settings`, `get_agent_snapshot`, and `list_agent_messages`,
plus the `AgentEvents` Stream. It embeds `dex.ClientOnlyFlow` and has no Steps,
so `dex.NewWorker` refuses a Registry that holds it. The Go Worker's
`AgentSessionFlow` keeps serving only its existing RPCs: `send_user_message`,
`resolve_interrupt`, `get_agent_snapshot`, `list_agent_messages`, and
`update_session_settings`, and, since 0.6.20, `set_approval_policy`.
`remotesession` starts no sessions; the serving
application does.

```go
flow, err := remotesession.NewRemoteSessionFlow("SupportAgent")
if err != nil {
	return err
}
registry, err := dex.NewRegistry([]dex.Flow{flow})
if err != nil {
	return err
}
client, err := dex.NewClient(registry, cache, dex.ClientOptions{FlowServiceAddress: address})
if err != nil {
	return err
}
sessions := remotesession.NewRemoteSessionClient(client, flow)
isQueued, err := sessions.SendUserMessage(ctx, "session-42",
	dexagents.AgentUserMessage{Text: "Draft a plan for the refund", PlanMode: true})
```

`RemoteSessionClient` never retries. `resolve_interrupt`, `answer_question`,
and `cancel_turn` lock `PendingInterrupts`, and session Steps hold it for
short moments, so these calls can return `*dex.RPCLockConflictError`;
`steer_user_message` and `delete_queued_message` can return
`*dex.ChannelMessageNotFoundError` when the session took the message first.
Both changed nothing, so retry them, or read the snapshot again.

Since 0.6.0, a stored user message that the session wrote itself has
`AgentMessage.Origin`: `AgentMessageOriginPlanExecution` for the message
that starts an `execute_plan` turn, and `AgentMessageOriginTurnFailureNote`,
`AgentMessageOriginTurnSteeredNote`, or `AgentMessageOriginTurnCancelledNote`
for a note to the model about tool calls that already ran. Show such a
message as a session note, or hide it, never as text the user typed. A
message that a user sent, and every message stored before 0.6.0, has a nil
`Origin`. Decoding keeps a value that a later release adds. A Worker before
0.6.0 drops the field when it moves the message into an archive chunk. The Go Worker
sets `AgentMessageOriginTurnFailureNote` on its turn-failure note.

```go
page, err := sessions.ListAgentMessages(ctx, "session-42", nil, 50)
if err != nil {
	return err
}
for _, message := range page.Messages {
	if message.Origin != nil && *message.Origin == dexagents.AgentMessageOriginPlanExecution {
		fmt.Println("Running the approved plan")
	}
}
```

## Installation

```bash
go get github.com/superdurable/dex/agents/go/core
```

The module needs Go 1.26 or later and Dex Go SDK v1.45.17 or later.
It serves the contract's snake_case RPC names, such as `send_user_message`,
through `dex.RPCOptions.Name`. Package `remotesession` uses
`dex.ClientOnlyFlow`. Package `connectortools` needs
`github.com/superdurable/dex-connectors-library/sdkgo` v0.39.0.

## Running an agent

Declare a built-in loop agent, build its Flow, and serve it with a Worker:

```go
lookupOrder, err := builtinloop.NewFunctionTool(
	"lookup_order",
	"Look up an order by its ID.",
	json.RawMessage(`{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"]}`),
	dexagents.ToolEffectRead,
	func(ctx context.Context, arguments json.RawMessage, call builtinloop.ToolCallContext) (string, error) {
		var input struct {
			OrderID string `json:"order_id"`
		}
		if err := json.Unmarshal(arguments, &input); err != nil {
			return "", err
		}
		return orders.Describe(ctx, input.OrderID)
	},
)
if err != nil {
	return err
}
definition, err := builtinloop.NewAgentDefinition(
	"support",
	"You help customers with their orders.",
	openaimodel.NewResponsesModelClient(openai.NewClient(), "gpt-5-mini"),
	builtinloop.WithFunctionTools(lookupOrder),
	builtinloop.WithInterruptDeadline(24*time.Hour),
)
if err != nil {
	return err
}
flow, err := builtinloop.NewBuiltinAgentSessionFlow(definition, "SupportAgent")
if err != nil {
	return err
}
registry, err := dex.NewRegistry([]dex.Flow{flow})
if err != nil {
	return err
}
worker, err := dex.NewWorker(registry, cache, dex.WorkerOptions{FlowServiceAddress: "localhost:8801"})
if err != nil {
	return err
}
go func() { serveErrors <- worker.Start() }()
```

Call a session through `AgentSessionClient`, from any process whose Registry
holds the same Flow type:

```go
sessions := dexagents.NewAgentSessionClient(client, flow)
initialMessage := "Where is order 7?"
if _, err := sessions.StartSession(ctx, "session-42", &initialMessage, dex.StartFlowOptions{}); err != nil {
	return err
}
snapshot, err := sessions.GetAgentSnapshot(ctx, "session-42")
if err != nil {
	return err
}
for _, interrupt := range snapshot.PendingInterrupts {
	if _, err := sessions.ResolveInterrupt(ctx, "session-42", interrupt.InterruptID, true, nil); err != nil {
		return err
	}
}
```

`ResolveInterrupt` retries an RPC lock conflict for up to 5 seconds
(`WithLockConflictRetryTimeout`). `ReadAgentEvent` reads the `AgentEvents`
Stream from a resume token; events are best effort, so rebuild from
`GetAgentSnapshot` after a gap.

## Built-in agent loop

`BuiltinLoopAgentRunner` makes at most one model call per `RunModel`, from
committed state only. It stores every item as it appears: the assistant item
that asks for tools commits with the tool call records, and the tool results
commit with the next model call. Its input builder pairs every tool call with
a result, so an orphaned call never reaches a provider; a missing result is
the outcome-unknown text.

`NewAgentDefinition(name, instructions, model, options...)` options:

| Option | Default | Meaning |
| --- | --- | --- |
| `WithInstructionsFunction` | the fixed text | Instructions computed in every `RunModel`; `InstructionContext.SessionSettings` carries the turn's settings |
| `WithModelResolver` | the `model` argument | The model client of each model call, chosen from the turn's session settings |
| `WithModelSettings` | `ModelSettings{}` | Temperature, maximum output tokens, reasoning effort, and provider options |
| `WithFunctionTools` | none | Function tools, with unique names |
| `WithToolPolicies` | none | `dexagents.ToolPolicy` by tool name, overriding a tool's own effect and approval |
| `WithDefaultToolEffect` | `unclassified` | Effect of a tool without a policy |
| `WithMaxModelCallsPerTurn` | 100 | After this many model calls in a turn, the next call offers no tools |
| `WithInterruptDeadline` | none | Deadline for approvals |
| `WithEventStreamCapacityBytes` | 10 MiB | `AgentEvents` capacity |
| `WithToolSources` | none | `dexagents.ToolSource` values, such as a `connectortools.ConnectorToolSource`, whose tools are listed in every `RunModel` and offered after the function tools |
| `WithToolSourceListingTimeout` | 10 seconds | How long one model call waits for each source's listing; a source that fails or takes longer offers no tools in that call |

Function tools come from `NewFunctionTool`, with a JSON Schema and a function
of the raw JSON arguments, or `NewTypedFunctionTool`, which decodes the
arguments into a Go type. Each declares its effect; `WithRequiresApproval`
overrides the effect's default approval. Before each call the arguments are
checked against the JSON Schema subset the Python core checks (`type`, `enum`,
`anyOf`, `properties`, `required`, `additionalProperties`, `items`,
`minimum`, `maximum`), with the same model-visible messages, such as
`invalid arguments for refund_order: arguments.amount must be at least 1`.
`ToolCallContext` gives the tool its idempotency key
`<flowId>/<turnId>/<toolCallId>`, attempt, event writer, and heartbeat.

### Model clients

A `builtinloop.ModelClient` makes exactly one request per `RunModel` attempt,
with no retries of its own, sends the whole input every time, and keeps each
output item as the provider sent it.

| Package | Client | Provider and API on stored items |
| --- | --- | --- |
| `openaimodel` | `NewResponsesModelClient(openai.Client, model)`: one streaming Responses API request with `store: false`, `include: ["reasoning.encrypted_content"]`, and automatic reasoning summaries | `openai`, `responses`, the same as the Python core's LiteLLM client for OpenAI models |
| `anthropicmodel` | `NewMessagesModelClient(anthropic.Client, model)`: one streaming Messages API request; thinking blocks keep their signatures | `anthropic`, `chat_completions`: the LiteLLM chat message the Python core stores, byte for byte; it also replays the TypeScript core's `ai-sdk` items with their reasoning signatures |
| `agentstest` | `NewScriptedModelClient(respond)`: answers from a script, for tests without a model key | `dex-scripted`, `scripted`, byte for byte the Python core's scripted items |

A model call that returns an error fails its `RunModel` attempt. `RunModel`
sorts the error into three kinds:

| Error | What happens |
| --- | --- |
| HTTP 408, 409, 429, or 5xx, or a connection error or timeout | Retries with exponential backoff and jitter: waits of about 1, 2, 4, 8, 16, then 30 seconds, about two minutes in all, and at least the provider's `Retry-After` |
| Any other HTTP 4xx, such as 400 or 401 | Fails the turn at once, without a retry |
| Anything else | Retries up to 3 attempts, as before |

The status comes from an error in the chain with a `StatusCode` field or a
`Response *http.Response` field, as the OpenAI and Anthropic Go SDKs' errors
have, so wrap the client's error with `%w`. An error with an `HTTPStatusCode`
int field gives its status too, as the errors of go-openai and the Volcengine
Ark SDK have; CloudWeGo eino-ext's OpenAI-family and Ark model clients return
them. Those errors carry no headers, so they get the backoff without
`Retry-After`. A `Code` field is never read as a status, because SDKs keep the
provider's own error code there. `WithModelRetryPolicy` changes the backoff.

An item replays unchanged to a client with the same provider and API, and as
its text and tool calls to any other, so a session can change model between
turns. An Anthropic response with no text, tool call, or signed thinking
stores no item, because the API rejects empty assistant content on every later
request. Credentials come from the provider client, which reads
`OPENAI_API_KEY` or `ANTHROPIC_API_KEY` by default, never from Flow input.
`ModelSettings.ProviderOptions` set top-level request fields last. The
Anthropic client sends `max_tokens` 4096 unless `MaxOutputTokens` is set, and
takes extended thinking through provider options.

### Session settings

Session settings let one Flow type serve sessions that differ, such as by
model. They are one JSON object, `map[string]any`, set at start and replaced
with `update_session_settings`:

```go
runID, err := sessions.StartSessionWithSettings(ctx, "session-42", nil,
	map[string]any{"model": "gpt-5"}, dex.StartFlowOptions{})
isStored, err := sessions.UpdateSessionSettings(ctx, "session-42", map[string]any{"model": "gpt-5-mini"})
```

`StartAgentSession` stores them in the `SessionSettings` Attribute; an empty
map clears them, and a nil map makes the RPC return false. A change takes
effect when the next turn starts: the Step that starts a turn copies them into
`TurnSessionSettings`, tagged with the turn, and the turn's model calls and
retries read only that copy; a copy that an earlier turn left reads as no
settings. Runners read `AgentTurnContext.SessionSettings`, an empty map when
there are none, and `WithModelResolver` maps them to a model client the Worker
built. Only model calls see them; tool calls do not. `get_agent_snapshot`
returns the next turn's settings, not the running turn's.

They are Flow state that `get_agent_snapshot` returns, so never put a secret,
or anything a browser must not see, in them; put a reference that the Worker
resolves. An error from the resolver becomes the turn's `LastTurnError`, which
snapshots show, so keep the settings out of its message. Their compact JSON
text is at most `MaxSessionSettingsBytes` (16 KiB); `ValidateSessionSettings`
checks it, and `StartSessionWithSettings` and `UpdateSessionSettings` call it.
Go escapes U+2028 and U+2029 and the Python core writes floats in shortest
form, so the cores' sizes can differ by a few bytes; the session's own checks
accept `SessionSettingsSizeToleranceBytes` (1 KiB) more, and a start beyond
that fails the session at once, with no retry, with a reason that starts with
`InvalidStartSessionSettingsReason`. Start sessions with settings only after
every Worker of the Flow type runs 0.2.0. JSON numbers decode as `float64`.

`AgentSessionStartInput.StartEnvironment` is different: string keys and values
that say where the starting program ran. Set it through `Client.StartFlow`. It
stays in the Flow's start input and the session never reads it, so it is not a
setting and cannot change.

## The runner contract

A framework adapter implements `AgentFrameworkRunner`:

```go
type AgentFrameworkRunner interface {
	BuildUserMessage(text string) (FrameworkMessage, error)
	RunModelStep(ctx context.Context, turn AgentTurnContext) (AgentTurnOutcome, error)
	ExecuteDeferredToolCall(ctx context.Context, call DeferredToolExecution) (DeferredToolOutcome, error)
}
```

- `RunModelStep` makes at most one model call and returns `*TurnCompleted` or
  `*ToolCallsRequested`, with one `DeferredToolCall` per tool call and its
  policy from `turn.ResolveToolPolicy`. A runner that sets
  `ToolCallsRequested.NewMessages` implements `UnfinishedTurnMessageBuilder`;
  `RecordTurnFailure` stores what it returns before the turn-failure note.
- Every later turn sends the turn-failure note to the model, so it shows only
  what the model may see. Since 0.6.20, a succeeded call shows the text the
  runner's optional `ModelVisibleToolOutputDescriber` returns, the result its
  model read. A runner without it, or a nil answer, gets
  `OmittedOutputToolResult`, because the raw output may hold what the
  application keeps from the model. Every other call shows the describer's
  text when it returns one, or else its fallback: the failure, the rejection,
  or the unknown outcome, the same bytes as the Python and TypeScript cores.
  The built-in loop and the Eino runner implement it with the recorded output.
- `TurnCompleted.TurnError`, since 0.6.16, ends the turn as failed instead of
  completed, in the same commit: the session stores `NewMessages`, records
  `Usage`, sets `LastTurnError` to the text, and writes `turn_failed` instead
  of `turn_completed`. No retry and no `RecordTurnFailure` run, and no
  turn-failure note is stored, because `NewMessages` already say what the
  turn did. Use it for a deliberate stop that a retry would repeat, such as a
  limit the runner enforces, and return an error for a failure that a retry
  may fix. The next turn that completes clears `LastTurnError`.
- An outcome that the session must not store fails the turn at once in
  `RunModel`, with no retry, because a retry would only repeat the paid model
  call. The session records the outcome's `Usage`, stores nothing else from
  it, and ends the turn as `RecordTurnFailure` does, with this
  `LastTurnError`: `MissingUnfinishedTurnMessageBuilder` for
  `ToolCallsRequested.NewMessages` from a runner without
  `UnfinishedTurnMessageBuilder`;
  `TurnCompleted.NewMessages[0] has role "", which is not user, assistant, or tool`
  for a message in `TurnCompleted.NewMessages` or
  `ToolCallsRequested.NewMessages` whose role is not `user`, `assistant`, or
  `tool`, since 0.6.16; or
  `TurnCompleted.TurnError for <turn> must be a non-blank string` for a blank
  `TurnError`. Every reader of a stored message rejects another role, so
  before 0.6.16 such a message broke `get_agent_snapshot` and
  `list_agent_messages` for the rest of the session. Map framework roles with
  `MessageRole.IsValid`.
- `ExecuteDeferredToolCall` runs one tool, possibly concurrently with others.
  A `*ToolExecutionError` records `failed` with its message and is not
  retried; any other error fails the Step attempt. On attempt 2 or later of a
  call that is not a `read` and that no tool source built
  (`ToolSourceReference` is nil), it records `outcome_unknown` with the same
  message instead: an earlier attempt reached a Worker and ended without a
  final record, so its tool may have run, and a refusal on the retry, such as
  an unknown tool after a rename or arguments a changed schema rejects, says
  nothing about it. The conformance file `tool_execution_errors.json` fixes
  these cases.
- When a tool Step's attempts fail and its recovery error's `AttemptProgress`
  is `dex.StepAttemptProgressNotStarted`, no attempt reached a Worker and the
  tool never ran. `RecordToolFailure` and `RecordToolOutcomeUnknown` then
  record `failed` with an `Error` that starts with `ToolCallNotRunErrorPrefix`
  (`the tool did not run, so it is safe to call again`), then `": "` and the
  recovery detail, so the model may call the tool again. Any other progress
  records `failed` for a read and `outcome_unknown` otherwise.
- `DeferredToolOutcome` is sealed and has one result, `*ToolExecutionResult`.
  Its `TruncatedOutputBytes` records the full size of an output the tool cut.
  A `*ToolOutcomeUnknownError` records `outcome_unknown` with its message and
  is not retried, for a write that may have taken effect.
- `DeferredToolCall.Ordered` runs a write after the turn's earlier ordered
  writes: the session starts one at a time, raises its approval only when its
  turn comes, and records the later ones `failed` with `Skipped` and
  `ToolCallSkippedAfterWriteDetail` once one does not succeed. A runner that
  implements `ToolCallStepOptionsProvider` gives a call's tool Step its own
  timeout and retry policy; `BoundedResendExecuteRetry` gives a
  `non_idempotent_write` call whose tool caps its own sends more than one
  attempt in `CallSingleAttemptTool`.
- `ToolSource` and `ToolSourceRouter` serve tools that a runner lists at run
  time. The router lists every source, builds each call through its source,
  stores the source name in an envelope around the source's reference, and
  runs the call in its tool Step through that source. The built-in loop uses
  it; a framework adapter uses it the same way.
- A runner's `ExecuteDeferredToolCall` checks `router.IsSourceToolCall(record)`
  first and returns `router.ExecuteDeferredToolCall(ctx, call)` with its
  outcome and error unchanged, as every Python and TypeScript adapter does. It
  calls the router once per tool Step attempt, before and outside the
  framework's tool node, tool middleware, and tool handlers, which serve only
  the framework's own tools. A retry inside the attempt would hand a
  connector's single-dispatch fence the attempt's first checkpoint again, so it
  could send again, and an error handler that turns an error into result text
  would record a write whose outcome is unknown as `succeeded`. The session
  enforces this for the `DeferredToolExecution` it passes: a second router call
  in one attempt runs no source and returns an error, and the session records
  the first call's outcome and error, whatever the runner returns.
- `DeferredToolExecution.HeartbeatCheckpoint` is the checkpoint an earlier
  attempt saved with `SaveHeartbeatCheckpoint`. Every heartbeat of a tool Step
  repeats the latest checkpoint, as in the Python core, because a bare
  heartbeat would clear it.
- `DeferredToolExecution.StepContext` is the tool Step's `dex.Context`. A
  tool source reads its Step from it, never from the identity of `ctx`, so a
  runner may pass a tool a context derived from the Step's, such as one that a
  tracing span adds values to.

## Effects and policies

| Effect | Step | Retry | Crash mid-call | Default approval |
| --- | --- | --- | --- | --- |
| `read` | `CallTool` | Up to 3 attempts; then `failed` | Runs again | No |
| `idempotent_write` | `CallTool` | Up to 3 attempts, key `<flowId>/<turnId>/<toolCallId>`; then `outcome_unknown` | Runs again with the same key | No |
| `non_idempotent_write` | `CallSingleAttemptTool` | One attempt; then `outcome_unknown` | Outcome unknown | Yes |
| `unclassified` | `CallSingleAttemptTool` | One attempt; then `outcome_unknown` | Outcome unknown | Yes |

`NewAgentSessionFlow(runner, flowType, options...)` takes `WithToolPolicies`,
`WithDefaultToolEffect` (default `unclassified`), `WithEventStreamCapacityBytes`
(default 10 MiB), `WithInterruptDeadline` (default none),
`WithMessageWindowSize` (default 64), `WithMessageChunkSize` (default 32),
`WithMessageChunkMaxBytes` (default 1 MiB), `WithModelRetryPolicy` (default waits of 1 to 30 seconds, about two minutes in all), `WithApprovalModes` (default none), and `WithLogger`. `builtinloop.NewBuiltinAgentSessionFlow` accepts the same options
after the Flow type.

### Approval modes

Since 0.6.20, a session can approve some calls that need approval without
asking a person, as the Python and TypeScript cores do. Pass an
`ApprovalModeProvider` with `WithApprovalModes`; `NewStandardApprovalModes`
offers `low_risk` and `all`. Tag tools in their `ToolPolicy`:
`AutoApprovalTag` (`AutoApprovalNever` always asks; `LowRiskApprovalMode` for
`low_risk`) and `ApprovalRuleArgument`, the argument an `exact_argument` rule
matches. A connector tool takes both from its session `ToolPolicy`.

```go
modes, err := dexagents.NewStandardApprovalModes(
	[]string{dexagents.LowRiskApprovalMode, dexagents.AllApprovalMode},
	dexagents.StandardApprovalModesOptions{Labels: map[string]string{"low_risk": "Accept edits"}})
if err != nil {
	return err
}
yes := true
flow, err := builtinloop.NewBuiltinAgentSessionFlow(definition, "CodingAgent",
	dexagents.WithToolPolicies(map[string]dexagents.ToolPolicy{
		"write_file": {Effect: dexagents.ToolEffectIdempotentWrite, RequiresApproval: &yes,
			AutoApprovalTag: dexagents.LowRiskApprovalMode},
		"shell":  {Effect: dexagents.ToolEffectNonIdempotentWrite, ApprovalRuleArgument: "command"},
		"deploy": {Effect: dexagents.ToolEffectNonIdempotentWrite, AutoApprovalTag: dexagents.AutoApprovalNever},
	}),
	dexagents.WithApprovalModes(modes))
```

`RunModel` decides each call that needs approval when it would raise the
interrupt, and a queued ordered write when its turn comes: a call tagged
`never` waits; then a session rule the provider accepts, then the provider's
`Decide` under the session's mode, approves it; otherwise it waits. An
approved call keeps `RequiresApproval`, records `AutoApproval`, moves straight
to its tool Step, and writes `tool_call_auto_approved`. `AgentState.ApprovalModes`
is written when the session starts and when each turn starts, and the
`ApprovalPolicy` Attribute when the session starts with a default mode other
than `ask`. `AgentSessionClient.SetApprovalPolicy` changes the mode or removes
a rule; `ResolveInterruptWithRequest` with `RememberRuleKind` approves a call
and adds a rule in one commit, or returns false and changes nothing. Both
retry lock conflicts. `DecideAutoApproval`, `NewApprovalRule`, and
`ChangedApprovalPolicy` are the pure functions behind them, with the same
limits as the other cores: 100 rules, 4096-byte argument values, 500-character
reasons, and an unknown layout version or rule kind that approves nothing. A
provider method that panics or returns an error counts as asking a person.
See [Approval modes and rules](https://docs.superdurable.io/reference/agents/approvals#approval-modes).

## Connectors as tools

Package `connectortools` offers Dex Connector operations to an agent as tools,
with the behavior of the Python core's `dex_agents.connectors` and the
TypeScript core's `@superdurable/dex-agents/connectors`. A Go Connector
package binds each operation reviewed for agents to a connection as an
`sdkgo.AgentTool`; name the ones the agent may use:

```go
slackConnection, err := slack.NewProjectConnection(project, "support-slack")
if err != nil {
	return err
}
agentTools, err := slackConnection.AgentTools()
if err != nil {
	return err
}
tools := []*connectortools.ConnectorTool{}
for _, agentTool := range agentTools {
	if agentTool.Metadata().ToolName != "slack_post_thread_reply" {
		continue
	}
	tool, err := connectortools.NewConnectorTool(agentTool)
	if err != nil {
		return err
	}
	tools = append(tools, tool)
}
source, err := connectortools.NewConnectorToolSource(tools)
if err != nil {
	return err
}
definition, err := builtinloop.NewAgentDefinition("support", "You answer support threads.", model,
	builtinloop.WithToolSources(source))
if err != nil {
	return err
}
flow, err := builtinloop.NewBuiltinAgentSessionFlow(definition, "SupportAgent")
```

The tool name defaults to `<connectorId>_<operation in snake case>`, such as
`slack_post_thread_reply`, and the description, argument schema, effect, and
approval come from the metadata. Name tools of a second connection of the same
operation yourself with `WithToolName`. `WithRequiresApproval` and
`WithApprovalPredicate` override the metadata's approval recommendation, and a
session `ToolPolicy` with `RequiresApproval` overrides both.

How a call maps to Steps:

| Operation | Effect | Step | Attempts | Default approval |
| --- | --- | --- | --- | --- |
| Query | `read` | `CallTool` | The operation's retry policy, at most 3 | The metadata's `IsApprovalRecommended` |
| Mutation with `IsRetrySafe` | `idempotent_write` | `CallTool` | The operation's retry policy, at most 3 | The metadata's `IsApprovalRecommended` |
| Mutation whose `RepeatOnUnknown` is `limited` | `non_idempotent_write` | `CallSingleAttemptTool` | The operation's attempts, at least the send cap | The metadata's `IsApprovalRecommended` |
| Any other Mutation | `non_idempotent_write` | `CallSingleAttemptTool` | One | The metadata's `IsApprovalRecommended` |

- Each call is one operation invocation in its own tool Step, through
  `AgentTool.RunAttemptWithOptions` with the tool Step's `dex.Context`, which
  the source reads from `DeferredToolExecution.StepContext`; a runner routes
  the call to the source once per attempt, before its framework's tool code
  (see the runner contract). The Call ID derives from the
  Flow ID and the tool Step's execution ID, so every attempt of the call keeps
  it and its idempotency key, on a Worker of any core.
- The arguments are checked against the metadata's `InputSchema` first, with
  the other cores' texts, such as `invalid arguments for
  slack_post_thread_reply: arguments.text is required`, and then decoded into
  the operation's input. Either failure records `failed`; nothing runs.
- A required branch records `succeeded` with the result value as compact JSON
  with sorted keys, cut to 64 KiB (`WithMaxResultBytes`,
  `WithSourceMaxResultBytes`) with `[Dex] truncated, <n> bytes`. `uncertain` and
  a branch listed `unknown` record `outcome_unknown`; every other branch
  records `failed` with `<connector> <operation> returned <branch>: <kind>:
  <message>`. A connector Retry fails the attempt, after its delay in whole
  seconds, so the tool Step's retry policy applies; when the attempts run out,
  a Query records `failed` and a Mutation `outcome_unknown`.
- A `limited` Mutation pins its send cap, the metadata's `MaxSends` or the
  session `ToolPolicy.MaxSends`, in its tool source reference when `RunModel`
  defers it, and passes it with `sdkgo.WithMaxSends` on every attempt, also
  after a deploy that changes the metadata. The single-dispatch fence then
  reads back and resends only while the call's sends stay below the cap, and a
  definite refusal is never resent. The fence's markers are kept as the tool
  Step's heartbeat checkpoint, so the session's background heartbeats keep
  them.
- Connector writes of one model response run one at a time in the model's
  order, reads in parallel; a write whose approval is needed waits for it only
  when its turn comes, and once a write does not succeed, the later ones record
  `failed` with `skipped` set and never run.
- The conformance file `agents/conformance/connector_tools.json` fixes the
  argument checks, refused schemas, branch mapping, send caps, bounded resend
  attempts and scenarios, argument refusals, default tool names, result text,
  and truncation; `connectortools` runs every case.

Limits: a call that waits for approval carries no approval display yet, so an
approval UI shows its arguments. Requires
`github.com/superdurable/dex-connectors-library/sdkgo` v0.39.0 or later.

**Upgrade rule: stop or drain every Go Worker of a Flow type built from agents
0.6.15 or earlier before a Worker with tool sources serves that Flow type.**
Do not roll such a Flow type back below 0.6.16 while a session has a queued
connector write or a connector call in flight. An older Go Worker waits
forever for a queued write that only a 0.6.16 `RunModel` starts, so the
session stalls. It also has no source for a connector call, so a later attempt
of a write records `failed` instead of `outcome_unknown`, and the model may
send that write again.

## Message storage

**Upgrade rule: stop every 0.1.0 Worker of a Flow type before any Worker of
this release starts.** A 0.1.0 Worker that runs a session after this release
moved its older messages into chunks fails that session's turns, because it
reads every message from `AgentMessages`.

Messages live in four persistence names, the same in every core:

| Name | Kind | Holds |
| --- | --- | --- |
| `AgentMessages` | AttributeMap, key `MessageSequenceKey(sequence)` | The window: the newest messages, one instance per message |
| `AgentMessageChunks` | AttributeMap, key `MessageSequenceKey(first sequence)` | Archived messages, written once |
| `AgentMessageIndex` | Attribute | `chunks` (each kept chunk's `first_sequence` and `last_sequence`), `first_sequence`, and `window_first_sequence`; written only when a chunk is added or deleted |
| `TurnReplySequence` | Attribute | `turn_id` and `sequence`: where the latest turn's replies start, written when a turn starts |

Every Step that stores messages loads the whole window. When the window holds
more than `WithMessageWindowSize` messages, its oldest messages move into
chunks in the same commit. A chunk takes messages until it holds
`WithMessageChunkSize` messages or the next one would carry its JSON encoding
past `WithMessageChunkMaxBytes`, so no chunk outgrows server-zd's
`values.maxValueBytes`. A message whose own chunk, 15 bytes larger than the
message, would pass that cap skips the window: the Step that stores it writes
it straight into a single-message chunk. A message too large for
`values.maxValueBytes` therefore fails the commit that first stores it, and
the turn fails, instead of a later rollover failing on it. One Step moves at
most `MessageRolloverMaxChunksPerCommit` (4) chunks and
`MessageRolloverMaxBytesPerCommit` (8 MiB) of them, so when one commit stores
many messages the window can briefly hold more than its size. An append writes
only the new message, so no larger value is rewritten, and an append with no
messages writes nothing.

The index changes only when a chunk is added or deleted, about once per chunk
of messages, so an ordinary turn does not rewrite its growing chunk list. Turn
events count a turn's replies from `TurnReplySequence`; when it names another
turn, as for a turn a 0.1.0 Worker started, the core counts from the stored
messages and records it before rolling them over.

The Go core has no compaction, so its model input is every stored message:
`RunModel`, `get_agent_snapshot`, and `list_agent_messages` load every chunk.
The window bounds what each append writes and reloads; the conversation still
grows with the session. Retention, which deletes summarized chunks, needs a
context summary and runs only in the Python and TypeScript cores. A Go Worker
that meets a session whose older messages a Python or TypeScript Worker
deleted logs a warning, because its runner cannot use the summary that covers
them. `AgentMessagesPage.DeletedBeforeSequence` names the oldest kept message
when retention deleted earlier ones.

A session without an index, a new one or one that a dex-agents 0.1.0 Worker
wrote, keeps every message in `AgentMessages`. This release reads it as it is. Each Step that
stores a message moves up to four chunks of its older messages, so a long
history migrates over several commits and reads stay whole meanwhile.

## At the state limit

server-zd caps each Flow's active state at `limits.maxFlowStateBytes`. A Step
whose commit would pass it fails with error type `ValueTooLarge` and a detail
that contains `run state of `, such as
`active run state of 140213 bytes exceeds the maximum of 131072 bytes`. The
session then ends, as a Python or TypeScript session does, because it is at
its limit. Since 0.6.16:

- When the failure reaches `RecordToolFailure`, `RecordToolOutcomeUnknown`,
  or `RecordTurnFailure`, the Step stores the end of the session: it sets
  `AgentState.Status` to `failed` and `LastTurnError` to the detail, clears
  the turn, `FrameworkRunState`, and `PendingInterrupts`, keeps the turn's
  records, writes `turn_failed`, and fails the Flow with the detail as its
  reason. That commit meets the same limit, so it stores no turn messages.
  No further model call is made, and the model never sees a failed tool
  call.
- A Step without a failure route, such as `AwaitUserMessage` storing the
  next user message, closes the Flow failed with the same reason. The same
  happens when the commit above does not fit, which is common when turns are
  small. The stored `AgentState` then keeps its last value, such as
  `waiting_for_user_message` or `running_tools`.
- `AgentSessionClient.GetAgentSnapshot` reads how the Flow closed, so it
  reports status `failed`, the reason in `LastTurnError`, no active turn, and
  no pending interrupts or tool calls in both cases. Use it, not the
  `get_agent_snapshot` RPC alone. A session that fails before it stores a
  state has a snapshot with no state; read the reason from
  `Client.WaitForFlow`.
- `AgentSessionClient.SendUserMessage` to a failed session returns
  `*AgentSessionFailedError` with the reason. `errors.As` also finds the
  `*dex.FlowNotActiveOrNotFoundError` in it, which a direct RPC call gets.
- Messages queued before the end stay in `AgentSnapshot.QueuedMessages` and
  never run. Send them to a new session.

A failed session cannot go on. Start a new session; a higher
`limits.maxFlowStateBytes` applies only to sessions that start after
server-zd restarts with it.

Before 0.6.16, a model answer over the limit failed only its turn, and a
tool result over the limit became a `failed` or `outcome_unknown` call that
the model saw. The Go session went on in both cases, and the Go client read
only the stored snapshot.

## Flow shape

```text
StartAgentSession -> AwaitUserMessage -> RunModel
AwaitUserMessage -> DeadEnd   graceful completion request, no message
RunModel -> TurnCompleted -> AwaitUserMessage
RunModel -> ToolCallsRequested -> GoToMany(
              AwaitToolApproval(id) -> CallTool(id) or CallSingleAttemptTool(id)   per call waiting for approval
              CallTool(id) or CallSingleAttemptTool(id)                            per other call, auto-approved included
              ResumeTurn(expected result count))
RunModel -> queued ordered write -> GoToMany(its approval or tool Step, ResumeTurn(1))
RunModel -> skipped ordered writes -> RunModel
CallTool(id) -> failure route RecordToolFailure(id)
CallSingleAttemptTool(id) -> failure route RecordToolOutcomeUnknown(id)
ResumeTurn -> RunModel
RunModel -> failure route RecordTurnFailure -> AwaitUserMessage
RecordToolFailure, RecordToolOutcomeUnknown, RecordTurnFailure -> ForceFail   at the state limit
```

Every Step sets SYNC durability for its WaitFor and Execute. Each tool Step
and its failure route take the tool call ID as input and load only that
call's record. A tool Step writes `tool_call_started` and awaits a heartbeat
before it calls the tool. Every final record publishes one
`ToolCallResults` message in the commit that makes it final.
`dexcli visualize session_flow.go --schema-version 2.0` renders this graph;
its one blocking diagnostic, `dynamic_type_name`, comes from the Flow type
being chosen per agent at construction.

## Testing

`agentstest` has what the Python core's `dex_agents.testing` has:
`ScriptedModelClient`, `PrivateDexEngine` (a `dexcli dev` engine on free
ports, with an optional dex-server-zd configuration file), `KillableProcess` (a child process in its own process group, for
SIGKILL tests), `ServeAgentWorker`, and `ReadStepHistory`. `PrivateDexEngine`
runs with `dev.durabilityMode: processCrashSafe`, which skips fsync and
survives a process kill. A configuration file of your own replaces that
setting, so set `dev.durabilityMode` there too.

Use `ServeAgentWorkerWithOptions` to supply `dex.WorkerOptions`, including
the test server address and any payload codec the Worker needs.

`./ci.sh` with `DEXCLI` set to the `dexcli` binary runs vet, gofmt, the public
API documentation check, and every test with the race detector. The
integration tests in `integ/` start a private engine per test and run Workers
as children of the test binary:

- a turn with a read tool, and the next turn replaying the history;
- an approval that survives a Worker restart and runs once, a rejection, and
  an approval deadline;
- approval modes and rules: a session without a provider refusing every
  change, a mode approving only the calls it covers while `never` waits, a
  remembered exact command until its rule is removed, two racing remembering
  approvals adding one rule, a stored mode the restarted Worker no longer
  offers counting as `ask`, and a default mode stored at session start;
- SIGKILL during `CallSingleAttemptTool` (`outcome_unknown`) and during
  `RunModel` (only that model call reruns);
- the turn-failure note after a write ran;
- a model answer and a read or write tool result that would pass
  `limits.maxFlowStateBytes` ending the session with the reason, after one
  model call and one tool run, with later messages left queued, no pending
  approval, and no `FrameworkRunState`; a user message that `AwaitUserMessage`
  cannot store, and 24 sessions of small tool turns of which some have no
  room to store the failure, each reported as failed by
  `AgentSessionClient.GetAgentSnapshot` and `SendUserMessage`;
- `TurnCompleted.TurnError` ending a turn as failed with no retry, its usage
  and messages stored, and the next turn clearing it, and an outcome the
  session must not store failing its turn at once with its usage recorded;
- snapshot and message paging, including pages across window and chunk
  boundaries;
- rollover into many chunks with a SIGKILL during the `RunModel` whose commit
  rolls over, chunks closed by the byte cap and an oversized message stored
  straight into its own chunk, a message too large for `values.maxValueBytes`
  failing the turn that first stores it while the next turn completes, the
  index written only by Steps that add a chunk, a 50-message session in the
  0.1.0 layout migrating four chunks per commit, and a 60-turn session whose
  window never exceeds its size;
- a Python Client and a TypeScript Client each running a session on a Go
  Worker, and a Go Client running a session on the Python core's built-in loop test
  Worker;
- a Go Step that lands in a turn a Python Worker with steering began, which
  fails the session with a reason instead of stalling;
- a heartbeat checkpoint carried across tool Step attempts, and no stale trace
  context on records;
- Connector tools: a limited write SIGKILLed after its send that reads back on
  the retry without a second send, a refusal after a send that is never resent,
  a Query retried in `CallTool`, a write that waits for its recommended
  approval, a queued write that asks for approval only when its turn comes,
  writes run in the model's order and skipped after one fails or is rejected,
  a limited write that never confirms and records `outcome_unknown` at its
  cap, an approved limited write that survives a Worker restart while it waits
  and reads back after a SIGKILL, a single-attempt write SIGKILLed mid-call
  that skips the later writes, a Query held to its operation's one attempt, and
  a truncated result that records its full size, all with a runner that passes
  the tools a derived context; and a runner that runs source calls inside a
  retry middleware and an error handler, where a limited write still stops at
  its send cap and an unknown outcome still skips the later writes;
- `dexcli visualize` of `session_flow.go`: every move to a tool Step is drawn
  and no Step is unreachable;
- every wire value the Python core encodes, decoded and re-encoded byte for
  byte after canonicalization, plus event payloads, built-in loop framework items,
  the turn-failure note, function tool argument errors, and an Anthropic item
  that the Python core stores and replays with its thinking.

The model clients are tested against fake HTTP servers; no test needs a key.

## Wire format notes

- Go writes Attribute and RPC values with `encoding/json`, in contract field
  order, with `<`, `>`, and `&` escaped. Python writes sorted keys and ASCII
  only; TypeScript writes contract order and raw UTF-8. All three decode each
  other; the parity test compares Go's values with Python's after writing both
  in Python's canonical form.
- Event payload text, built-in loop framework items, built-in loop run state, and
  model-visible texts are byte for byte the Python core's, through an internal
  writer that reproduces `json.dumps`.
- Times are UTC with milliseconds and `Z`; readers accept the `+00:00` form.

## Design decisions

- The Steps, persistence definitions, and every Step decision live in
  `session_flow.go`, so the Flow analyzer sees the whole graph. Helpers commit
  state and return what the Step decides from.
- RPC methods have Go names (`SendUserMessage`) and contract protocol names
  (`send_user_message`) through `dex.RPCOptions.Name`.
- `RunModel` and `RecordTurnFailure` take `*CompactContextInput`, always nil
  from this core, because a Python Registry requires a failure route to share
  its Step's input type.
- The event writer writes each text delta as one event, as Python does;
  TypeScript batches small deltas.
- Without tracing, tool call records carry no trace context, even when
  another Worker left one in `AgentTraceContext`.

## Limits

- Without compaction, `RunModel`, `get_agent_snapshot`, and
  `list_agent_messages` load every `AgentMessageChunks` instance, and the
  stored conversation grows with the session.
- Each model call and tool call adds a Step round trip.
- Interrupt deadlines use the Worker clock, rounded up to whole seconds.
- Dex never hands a tool Step's attempt number to a second Worker, so a
  single-attempt tool does not run twice after a Worker crash. A cancelled run
  may still overlap its failure route. See the contract's Known limits.
- `dex.StepAttemptProgressNotCompleted` is conservative, so a call whose tool
  never ran can still record `outcome_unknown`, such as when Dex Server
  crashed after it recorded the attempt start but before the task reached the
  Worker.
- `EstimateInputTokens` of the provider clients counts four characters per
  token; the Go core does not compact, so nothing reads it today.
