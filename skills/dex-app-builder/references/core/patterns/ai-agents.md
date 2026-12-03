# AI agent patterns

Part of the [design patterns](../patterns.md).

## Durable AI agents

Derived from: [Repeated execution](../../../SKILL.md#repeated-execution-snapshots-and-locks), [WaitFor and Execute](../../../SKILL.md#waitfor-and-execute), [Conditions](../../../SKILL.md#conditions-and-channel-messages), [Timers](../../../SKILL.md#timers), [Cancellation](../../../SKILL.md#flow-timeout-completion-and-cancellation), [RPCs](../../../SKILL.md#rpcs), [Streams](../../../SKILL.md#streams), [Workers](../../../SKILL.md#workers-attempts-and-time-bounds), [Default limits](../../../SKILL.md#default-limits), the Musts to [make each external effect safe to repeat and keep external calls out of Step methods that hold a lock an RPC takes](../../../SKILL.md#must).

Use when Dex owns an agent's conversation, model calls, tools, approvals, and long waits. Example: `products/ai-agent` in Go, Python, and TypeScript.

The released dex-agents packages implement this shape; check their [message retention and paging defaults](https://docs.superdurable.io/reference/agents/session-limits#message-retention) against the history the product must keep and show. Agent guidance that is not Dex-specific (model context, reasoning output, plans, tool order and results, approval policy) is in [Agent design notes](https://docs.superdurable.io/reference/agents/agent-design-notes).

### Keep the conversation in Dex

- Keep messages in Dex state, not Worker memory; every model call, on any Worker or retry, rebuilds its input from committed messages.
- A transcript that can grow goes in a [sequentially chunked AttributeMap](flow-shapes-and-state.md#sequentially-chunked-attributemap), with the next sequence, retained and summarized ranges, pending calls, and status in a small Attribute. Read known chunk keys; never enumerate the map to paginate.
- When compaction deletes archived chunks, commit the summary that covers them before or with the deletes.
- Keep per-session configuration, such as model, effort, or tool policy, in its own Attribute, changed by a typed RPC. The first Step of a turn copies it into the turn state, so a change applies from the next turn. Store references such as a model ID or connection name, not credentials ([secrets](../../../SKILL.md#attributes-loading-and-secrets)).

### Plans and output

- For editable plans, keep the approved revision in a regular Attribute replaced as one value, and bind plan approval to the current revision through a Channel.
- Commit completed assistant messages and tool results to Attributes. Stream token deltas, tool progress, and status; the UI recovers from durable state.
- Raise the heartbeat timeout for model calls that can stay silent; see [step.md](../step.md#heartbeats-and-checkpoints).

### Tools

- Commit the tool call with a stable call ID before the Step that runs it, so retries and replacement Workers reuse the ID.
- Set a tool Step's attempts by whether the tool is safe to repeat. Route exhausted retries to an explicit failure result or recovery Step.
- Pass the call ID to integrations that support idempotency. Surface an unknown outcome when a timeout cannot prove the effect.
- The call ID deduplicates only retries of one call; a later model call can request the same effect under a new ID ([a changed prompt can repeat a write](https://docs.superdurable.io/reference/agents/upgrades#changed-prompt-repeats-write)). Key a write that must happen once per business action by that action, such as `order:<id>:refund-email`.
- After exhausted retries, attempt progress NOT_STARTED proves the tool never ran. Keep a tool Step with external effects SYNC when its recovery relies on that ([error-handling.md](../error-handling.md#attempt-progress)).

### Approvals and questions

- Use a ChannelMap keyed by tool-call ID for approvals. Store the pending request in an Attribute so the UI can reload it.
- When the model needs a user reply, use a durable input tool: persist the question in an Attribute and wait on the user Channel.

### Queued and steered messages

When the product lets the user queue and steer messages:

- Use one Channel for queued user messages and another for steered messages.
- While the agent loop runs, leave queued messages pending so the user can inspect, edit, delete, or steer them. Consume them in FIFO order once the agent reaches its input wait.
- Steer is a transactional RPC that loads the queued Channel, finds the selected message ID, and moves it to the steered Channel. A missing ID is a stale view.
- Apply steered messages at safe Step boundaries; steering never abandons a started effect. Before the next model call, tool call, approval continuation, or Timer continuation, drain steered messages, record planned calls that never started as canceled, clear stale approval or Timer state, and let the model replan.
- Usually only steered messages and Stop interrupt a pending approval or Timer.

### Stop a turn with canceling steps

A user's Stop ends the current turn now, so it may cancel running Steps; steering may not.

Each long call and the turn-state commit after it must be separate Steps. A long Step that held the turn-state lock would keep Stop waiting past its lock wait limit, and one without the lock cannot see a Stop that committed during the call, because retries reuse the first snapshot.

```text
CallModel.execute(turn)              // no turn-state lock; cancelable
    result = model.call(...); goTo(CommitModelResult, result)
CommitModelResult.execute(result)    // locks turnState; fresh snapshot
    record result
    if turnState.stopRequestedFor == turn: goTo(ResolveStoppedTurn, turn)
    else if result asks for a tool:
        turnState.calls[call.id] = admitted   // same commit as the goTo; in flight from here
        goTo(RunTool, call)
    else: decide the next Step
RunTool.execute(call)                // no turn-state lock; not canceled when non-idempotent
    output = tool.run(call, call.id); goTo(CommitToolResult, output)
CommitToolResult.execute(output)     // locks turnState
    record output; check the stop request the same way

rpc stopTurn(turn)                   // transactional, locks turnState
    turnState.stopRequestedFor = turn
    return result(ok).cancelSteps(CallModel, WaitForApproval, WaitForTimer)
                     .goTo(ResolveStoppedTurn, turn)
```

- Stop cancels only Step types safe to cancel, such as model calls, Timer waits, and approval or input waits. See [rpc.md](../rpc.md#cancel-running-steps-from-an-rpc).
- An admitted call is in flight from its admitting commit, even while RunTool waits in the queue. Never cancel a Step that runs a non-idempotent tool; the call stays in flight until its CommitToolResult, or a later resolve path, records the outcome.
- A model Step may already have committed when Stop commits. Because each commit Step checks the stop request, no tool call is admitted after Stop, but earlier admitted calls may still start or finish and must be resolved. An external action that must never start after Stop needs its own fence at the receiver.
- Canceling by Step type selects every active Step of those types in the Flow, so keep turns serial or run each turn in its own Flow. The UI tags live streamed text by turn and replaces it with the committed turn snapshot after Stop or completion.
- The resolution Step is idempotent. Under the turn-state lock it reloads committed messages and pending calls, keeps every committed message and result, records as canceled only planned calls never admitted, leaves admitted calls to their commit Step, clears approval and Timer state, and marks the turn stopped once no call is in flight.

### Long waits and the browser

- A durable wait tool moves to a Step whose WaitFor returns a Timer. Never keep a model call, coroutine, or Worker blocked for the delay.
- To allow interruption, race the Timer against the steered Channel. If the message wins, persist an interrupted tool result, consume the message, and replan.
- Expose one read-only snapshot RPC for the browser that loads the conversation map and both pending Channels and returns history, description, queued, and steered messages together; a Client Attribute read cannot return pending messages. Use DescribeFlow when the response needs execution status.

### Verify

Context rebuild after Worker replacement, compaction before deletion, approval after page reload, retry exhaustion, Stream loss, Timer firing, user interruption, a configuration change that waits for the next turn, and Stop during a model call, a Timer, a non-idempotent tool, and racing a model Step commit.
