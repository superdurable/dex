# Step, Wait, decision, and StepOptions

## WaitFor and Execute

- WaitFor's result can also write Attributes, publish and delete messages, and set Step execution local values, which pass a value to Execute of the same Step execution. WaitFor can call external systems, such as a read-only, idempotent provider read; what it reads persists only through its result.
- WaitFor has its own retry policy. When it runs out, the failure policy fails the Flow (default) or proceeds to Execute with the failure in its Context. WaitFor returns no decision; to route a permanent error at once, store it in a local value and return a ready Wait. A retry reuses the snapshot but can read a different provider value; only the committed result defines the Wait.
- When Execute's retries run out, its failure route Step runs with the failed Step's input and the failure in its Context; without one, the Flow fails.
- A Wait is Until, AllOf, AnyOf, AnyCombinationOf, or none (straight to Execute).

## WaitFor versus Execute

Use Execute for work and WaitFor for durable waiting.

- WaitFor may make read-only, idempotent calls, such as reading a due date for a Timer.
- An RPC that needs provider work commits its state and moves to the Step that does it.
- When a WaitFor read can fail permanently, let Execute route on it: record the error in a [Step execution local value](#step-execution-local-values) and return a Wait that is ready immediately, such as Go's SkipWaitImmediately, or use the WaitFor failure policy that proceeds to Execute. Left to retry, a permanent error only delays the outcome.
- To wait for an external system, usually use a [Polling](patterns/polling-and-timers.md#polling) shape, not a poll from WaitFor: a WaitFor Timer with one provider call per Execute and a GoTo to the same Step, or one long-running Execute that loops and heartbeats.
- Starting or changing another Flow through the Client is an external call; usually make it from Execute. To wait on a child Flow, return a SubFlow Condition.

### Step execution local values

- Only the WaitFor and Execute calls of one Step execution can read it. Other Steps, RPCs, and Clients cannot, so state they need goes in an Attribute.
- It commits with the result of the method that wrote it and survives a Worker restart.
- It is encoded with the payload codec, like an Attribute value. Keep it small.

## Split Steps by recovery boundary

Usually give a provider action its own Step when its success needs its own checkpoint, retry and timeout policy, failure route, or audit boundary, such as an idempotent queue send that a later failure must not resend. Keep consecutive work that shares one recovery boundary in one Step.

## Waits and Conditions

| Wait | Proceeds when |
| --- | --- |
| Until(c) | the one Condition is met |
| AllOf(c...) | every Condition is met |
| AnyOf(c...) | at least one Condition is met |
| AnyCombinationOf(groups...) | every Condition in at least one group is met (an OR of AND groups) |
| SkipWaitImmediately | at once; for a dynamic WaitFor branch that needs no wait |

| Condition | Meaning |
| --- | --- |
| Timer | a durable delay. See [timer.md](timer.md). |
| Channel | enough pending messages on a Channel or ChannelMap instance. See [channel.md](channel.md#wait-and-consume). A Join waits with Channel Conditions on its ChannelMap; see [parallel.md](patterns/parallel.md#await-parallel-steps). |
| SubFlow | a child Flow finishes. WaitFor starts the child. See [subflow.md](subflow.md). |
| Graceful completion | the Flow has a graceful completion request, from GracefulComplete or a graceful-complete stop. See [Graceful completion requests](https://docs.superdurable.io/reference/go/waits#graceful-completion-requests). |

- Conditions in Until, AnyOf, and AllOf need no names. Read Channel results from the Channel definition and Timer outcomes from the Context.
- Every Condition in AnyCombinationOf needs a unique Condition ID.
- A Timer needs an ID when another operation selects it by ID. SkipTimer can also select by zero-based Condition index.
- Only when several Conditions are ready in the same check does the AnyOf order apply: Timer, then Channel, then SubFlow, then graceful completion, then declaration order within one kind. Never build business priority on it.
- For strict priority, return only the high-priority Condition until it resolves. For a business priority between events, see [Arbitrate by business priority](patterns/control-structures.md#arbitrate-by-business-priority).
- When a Timer wins, a message can still commit before Execute runs. When that matters, [close a reply window with an Attribute lock](patterns/control-structures.md#close-a-reply-window-with-an-attribute-lock).
- A Step that would otherwise wait indefinitely, such as for the next message, and must end on a graceful completion request, adds the graceful completion Condition to its Channel in AnyOf. Its Execute handles consumed messages first and returns DeadEnd only when none was consumed and the request exists. See [Wait for a completion request](https://docs.superdurable.io/reference/server/step-and-flow-close#graceful-completion-condition).

## Step decisions

| Decision | Effect |
| --- | --- |
| GoTo | Start one next Step with typed input. |
| GoToMany | Start several next Steps, each with its own input and optional StepOptions; this runs work in parallel. |
| GracefulComplete | End this branch and request completion. |
| DeadEnd | End this branch only. Without a pending GracefulComplete, the Flow keeps running with no active Steps. |
| ForceComplete | Complete the Flow at once and cancel other active Steps. |
| ForceFail | Fail the Flow at once with a reason. |
| ForceCompleteIfChannelsEmpty | Complete if the named Channels are empty at commit; otherwise take the supplied movement. |

- When the Flow should close after its last branch, end that branch with a completing decision. Edge cases are in the [Step and Flow close reference](https://docs.superdurable.io/reference/server/step-and-flow-close#completion-requests).
- GracefulComplete and ForceComplete can carry output. The Flow result lists each output with its Step type and Step execution ID.
- A decision can also cancel active Steps by Step type, or the siblings started by the same parent Step execution. Steps the same decision starts are never canceled by it, so one decision can cancel a Step type and start a fresh execution of it.
- A movement can override StepOptions for that one Step execution.

## Durability: SYNC and ASYNC

Durability resolves in this order: the WaitFor or Execute override in StepOptions, then the Flow configuration default, then **SYNC**. WaitFor and Execute resolve independently.

| | SYNC | ASYNC |
| --- | --- | --- |
| Server node crash | no lost result | a recent result is lost; the method and the work after it run again |
| Recovery attempt progress | can report NOT_STARTED | always NOT_COMPLETED |
| Latency | higher | lower; throughput is about the same |

Usually choose:

- **ASYNC** as the Flow default when most handlers are short and idempotent. It does not raise throughput.
- **SYNC** as a method override when a rerun would be costly or unsafe: a non-idempotent external effect, an expensive call such as an LLM generation, or a long method, where the saved latency is negligible.
- A long method that checkpoints its progress, such as a polling loop, can stay ASYNC.
- SYNC for any method whose recovery relies on NOT_STARTED.

## Workers, attempts, and time bounds

- A returned error is retried until the retry budget runs out, even a confirmed permanent one; no error type stops retrying. A result the Server rejects for a limit fails the attempt without retry.
- A Worker process can restart or be replaced at any time, and a later Step or RPC may run on another Worker. Only what Dex stores (Attributes, Channel messages, Timers, the Flow timeout) and external durable stores survive; Worker memory, a local sleep, and an in-process scheduler do not.
- Within one task queue, a Flow type name means one Flow definition.
- A Worker crash or disconnect, or a Server failover, during an attempt fails it and uses a retry.
- A Step that no Worker takes waits in the task queue without failing or using a retry, until the Flow closes or the Step is canceled.
- The method and heartbeat timeouts start when the task is sent, not while waiting for locks or in the queue. An attempt with no heartbeat or Stream write within the heartbeat timeout (1 minute by default) times out, whatever its method timeout. A call silent for longer needs a higher heartbeat timeout or heartbeats from a background task.
- A heartbeat can carry a checkpoint value. The next attempt gets the last stored one, which can be older than the last sent: resume state, not proof of an external effect.
- Under ASYNC durability a Server node crash can lose a method's result and rerun the method and the work started from it; SYNC, the default, stores the attempt start and the result first.
- Registered Flow and Step objects are shared by concurrent invocations: keep per-invocation data in the Context and input, never in a mutable field.

## Attempts

A method call's attempts share the maximum attempts, the retry total duration, and 1-based attempt numbers.

- Do not rely on the order in which ready Steps start. Use a Channel or an Attribute lock when order matters.
- Under ASYNC, an attempt start lost on a Server node crash can run the same attempt number again.
- Only a task that a Worker declined as an unregistered Step type, or that was never delivered (including to a Worker closing its stream in a graceful shutdown), returns to the queue without using a retry. An attempt a draining Worker was still running at its drain deadline uses one.

### Retry snapshots and locks

A first attempt not yet handed out holds no snapshot or locks, but later Steps that need its locks queue behind it while RPCs still take them.

Every retry reuses the first attempt's snapshot, selections included, and keeps its locks. So do not retry a Step to wait for an RPC or another Step to fix state. Have the writer publish a Channel message and wait on it in the next Step's WaitFor, or fail to a recovery route.

### Time bounds

| Bound | Default | Meaning |
| --- | --- | --- |
| Method timeout | 2 hours | The total time limit of one attempt, from hand-out. |
| Heartbeat timeout | 1 minute | Ends an attempt earlier when it sends no heartbeat or Dex Stream write for that long. |
| Retry total duration | 4 hours, unlimited attempts | The retry budget, from the first hand-out, checked only after an attempt fails; a running attempt is never stopped, so the last one can end about one method timeout past it, later when retries queue. |
| Retry backoff | 1 second, doubling up to 100 seconds | The delay before the next attempt. |
| Attempt deadline | | The absolute end of the current attempt, supplied by the Server; the Go, Python, and TypeScript Contexts expose it; the Java and Rust Contexts do not. |

- To bound one long attempt, set the method timeout, not the retry total duration.
- To bound a long wait, set the method timeout and the retry total duration to the same maximum, with a few attempts and backoff. A deadline for the whole Flow uses the Flow timeout. A deadline for one wait uses a durable Timer Condition.
- Retrying can stop up to one backoff interval early. When an overrun of about one method timeout is acceptable, "keep trying for up to X" is the retry total duration plus an Execute failure route to a Step that handles the failure; that Step needs no deadline guard. Work that must happen at the deadline, such as a notice or a withdrawal, uses a [deadline watchdog](patterns/polling-and-timers.md#deadline-watchdog). A strict external cutoff needs a deadline check or fence at the receiver.
- Set the retry total duration when the 4-hour default allows too few attempts of a long method, or when retries must stop sooner. For several near-full-length attempts, size it at about maximum attempts times the method timeout, plus backoff.
- Give a call a tighter timeout of its own when the business needs a bound shorter than the method timeout.
- Size a call's own timeout, and whether another unit of work fits, from the attempt deadline where the Context exposes it. Check that it is present: some tasks have none. Do not store it in a checkpoint or Step input, recompute it from the method timeout, or use the remaining retry budget ([Must](../../SKILL.md#must)). Apply it with a child context or the SDK's cancellation mechanism.

### Heartbeats and checkpoints

- An explicit valueless heartbeat clears the checkpoint. A Stream message keeps the current one.
- Raising only the method timeout does not move the heartbeat deadline. A non-streaming provider call, such as a long LLM generation, sends no heartbeat. Raise the heartbeat timeout above its longest acceptable silence, or heartbeat from a background task; a background heartbeat only proves the Worker runs, so a hung call then ends at the method timeout.
- A loop of short calls that heartbeats between them, such as [Polling](patterns/polling-and-timers.md#polling), keeps its longest gap, the slowest healthy call plus the interval, below the heartbeat timeout with a margin. Defaults are in each SDK's StepOptions reference, such as [Go](https://docs.superdurable.io/reference/go/step-options#defaults).

### Retry and failure policy

- When a provider confirms a permanent error, Execute usually routes to a failure-handling Step or returns ForceFail. An error an operator can fix while retries run, such as a missing credential scope, may stay in retry.
- RetryAfter from a handler overrides the next retry delay after a failed attempt. For "not ready yet", a GoTo loop usually fits better: retries mix not-ready with real failures and spend the budget.
- While retries run, the Context exposes the latest attempt's failure. Failure policy decides only what happens after retries end.
- Read [error-handling.md](error-handling.md#recovery-error-types) before branching on the recovery error.

A Flow may register one Step class several times under distinct Step types. A decision, failure route, or cancellation that targets the class is valid only when exactly one instance is registered; otherwise target the instance, or a Step reference that holds only the Step type.

## State selection and locks

- Select exact AttributeMap instances when the keys are known, and the whole map only to enumerate it.
- Channel size, and ChannelMap keys and sizes, need no load. AttributeMap size and keys need the whole map loaded.
- Execute loads its snapshot after the Wait consumed its messages.
- Lock the exact AttributeMap instance for a read-modify-write that can race. For a whole-map invariant, see [attribute.md](attribute.md#locks).

## Configure the method policy where defaults do not fit

The defaults fit short, idempotent methods. Usually set StepOptions (durability, method and heartbeat timeouts, retry policy, loads, locks, failure route) only for a method that runs long or stays silent, holds a lock, makes a non-idempotent effect, needs a failure route, or loads AttributeMaps or pending messages. Exact option names and defaults are in the language's Developer reference.

## IDs across repeats

| Value | Retries and overlapping attempts of one call | Time travel | A later run of the same Flow ID |
| --- | --- | --- | --- |
| Flow ID | same | same | same |
| Run ID | same | same | new |
| Step execution ID | same | same if it existed at the point; otherwise may name other work | recurs |
| Start input and initial Attributes | same | same | the new start's |
| Value committed to an Attribute before the call | same | same if committed before the point, else regenerated | not carried over |
| Attempt number, clock reading, fresh random value | changes | changes | changes |

- An RPC's key comes from its input, such as the caller's operation ID.
- A read at the provider before the write does not deduplicate on its own: two overlapping attempts can both read "absent".
- A key stable across all three columns derives from business data: the start input, an RPC input, or state committed from them, such as an order number with the action's name and an iteration count kept in an Attribute. The Flow ID with a fixed name of the call is such a key when the Flow makes that call once. Add the Run ID when a later run under the same Flow ID is a new logical operation.

## External effects

- Key each external effect as the [Must](../../SKILL.md#must) requires, adding an operation key when one method makes several effects. The Flow ID with the Step execution ID is stable across retries and overlapping attempts, and across time travel only for a Step type whose executions are always created in the same order.
- After a possibly-run failure, reconcile at the target by that key before you repeat or report.
