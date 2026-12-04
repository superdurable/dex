# Flow

## Identifiers

| Identifier | Set by | Meaning | Rule |
| --- | --- | --- | --- |
| Flow type | the application, from the Flow implementation | Routes Worker calls and groups search results | Usually name it after the domain, such as `ApprovalFlow`, not just `Flow`; unique, see below. |
| Flow ID | the caller at start | Business identity of one Flow run | Derive it from the business operation or resource. |
| Run ID | Dex Server | One run of that Flow ID | Time travel keeps it, so it never tells attempts apart and is never a business revision. With the Flow ID, it addresses one exact run; see [child jobs](#child-jobs-with-their-own-identity). |
| Run attempt | Dex Server | Increments on each time travel of a run | Capture it before an operator mutation. |
| Step type | the application | Stable name of a Step definition in the Flow | Part of the durable contract of open runs, not just a function name. |
| Step execution ID | Dex Server | One execution of a Step type: Step type plus a number | With the Flow ID, it keys an effect when one Step execution is one logical effect. Add the Run ID when the effect belongs to one run and the Flow ID can be reused, and an operation key when one execution makes several effects. A later execution that can repeat the same effect, such as a manual retry or a loop, gets a new ID, so key that effect by a business ID. |
| RPC name | the application | Durable name of an RPC handler | Usually a concrete action verb first. |

Go, Java, Python, and Rust default the Flow type to the type or class name without package or module, so Flow types must be unique within one Worker registry and on one Server. A generic Flow or Step type overrides its type name.

## Definition

A Flow definition declares the **Step list**, with one start Step whose input type is the Flow start input; the **persistence schema**: every Attribute, AttributeMap, Channel, ChannelMap, and Stream the Flow uses; and the **RPC handlers**.

- Dex rejects a read or write of an undeclared Attribute or Channel name. Register every one before use.
- A Flow with no start Step, or an empty Step list, is valid when RPCs start Steps later.
- One Step type can run many times, also in parallel, told apart by input; that fits the same work on different items. Prefer one Step type per kind of work, such as calls to different services.
- Initial Attribute values passed at start must match an Attribute or AttributeMap in the schema.
- A null Flow output stores no output. When "completed with null" must differ from "completed without output", return an explicit result object.

## Find the Flow boundary

For each candidate data set or process, ask:

1. Does it have a different authoritative owner and a different retention or cleanup lifecycle?
2. Does it have its own waits, Timers, and terminal outcomes?
3. Would keeping it in the existing Flow force that Flow to retain or coordinate unrelated state?
4. Would a split make the Flows exchange RPCs or Channel messages on frequent events, such as every user operation, external callback, or poll?

| Answers | Decision |
| --- | --- |
| 4 is yes | Usually keep one Flow: cross-Flow calls add network and coordination cost, repeat when the calling method retries, and, when mutating, add durable work to the target. Split anyway for different owners or lifecycles, such as a shared quota or admission parent that many Flows use, when the per-call cost is acceptable. Keep a deadline such as inactivity in the Flow where the operations happen. |
| 1 to 3 are all yes, 4 is no | An independent top-level Flow, started independently and coordinated with typed RPCs or Channels. It is not a SubFlow just because another Flow consumes its result. |
| Otherwise | Steps, Attributes, or AttributeMaps in the existing Flow. |

None of these justify a new Flow: field count, source size, number of phases, a retry policy, code reuse, provider neutrality, or ordinary parallelism. Cross-Flow calls are fine for rare events: a start, a completion, a cancellation, or an explicit user command.

Keep long-lived authoritative facts in their stable owner. A temporary Flow stores only the validation or coordination state its own wait needs, and cleans it up by its own retention policy.

### Prefer parallel Steps to SubFlows

Prefer parallel Steps when work shares one Flow identity and lifecycle, and language helpers or interfaces for code and provider abstraction. Use a SubFlow when the child needs its own lifecycle, history, or retries, or for a very large fan-out; see [subflow.md](subflow.md#when-to-use-a-subflow).

### One owning Flow per business operation

For a product mutation with several actions, cross-service calls, durable waits, retries, reconciliation, or cleanup, start one domain-named Flow directly at the API boundary. That Flow owns admission, orchestration, recovery, completion, and the process state Dex can model.

- When the triggering fact lives in Dex, or the caller retries the start until it succeeds, a replayed StartFlow is the durable handoff; do not add a database outbox and dispatcher, a polling command queue, or a generic event coordinator only to start or sequence the Flow.

### Own downstream starts durably

The API process can exit after its first start, and an HTTP retry is not a durable recovery owner. So the API usually starts one owning Flow and returns its accepted response, rather than sequencing starts such as `StartFlow -> read status -> StartFlow`. Put the follow-on work and its typed input in that Flow:

- Work with the same identity and lifecycle becomes more Steps.
- Work that needs its own top-level Flow is started by an Execute Step through an injected Client. It is not a SubFlow.
- Usually start or mutate another Flow from Execute, not WaitFor; see [WaitFor versus Execute](step.md#waitfor-versus-execute).

A downstream start is a separate acceptance boundary, not part of the Step's commit. Persist its Flow ID, a Request ID bound to the complete downstream request, and its start options in the owning Flow's input or state, so a retried Execute repeats the same start safely. Never mark downstream work complete only because its start succeeded.

### Child jobs with their own identity

A SubFlow's Flow ID derives from its parent. Make a child job a top-level child Flow when it needs its own business identity: people or systems look it up, retry it, or stop it by its own number, or something other than the parent can start it. The parent starts it from a Step through the Client and receives its result durably.

The pseudocode shows the Channel variant: the report RPC publishes to a Channel the parent consumes. The linked examples write the outcome directly into the parent's record and keep reconciling on a Timer. Both are valid.

Runnable examples: [Go](https://github.com/superdurable/dex/tree/main/examples/go/patterns/child-flows-business-identity), [Python](https://github.com/superdurable/dex/tree/main/examples/python/dex_examples/patterns/child-flows-business-identity), [Java](https://github.com/superdurable/dex/tree/main/examples/java/src/main/java/io/superdurable/dex/patterns/childflowsbusinessidentity), [TypeScript](https://github.com/superdurable/dex/tree/main/examples/typescript/src/patterns/child-flows-business-identity), [Rust](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns/child_flows_business_identity).

```text
StartChildJob.execute(job)                    // Client injected through the Flow constructor
    result = client.startFlow(ChildJobFlow, flowId = job.number, requestId = from the complete request,
                     reuse = disallow, ignore already started, Flow timeout = the job's limit)
    if result is started: claim result.runId
    if result is already started:             // another logical request, even from this entry point
        if the business identity stored in the latest run, read by that run's ID, matches job: claim that run ID
        else:                                 // not this parent's child: never wait for, count, or stop it
            apply the business policy for a rejected child (record it and continue, or stop the admitted children and fail)
    goTo(AwaitChildJob, job)
AwaitChildJob.waitFor(job) -> AnyOf(ChildReports[job.number].ForOne(), Timer(reconcile interval))
AwaitChildJob.execute(job)
    if a report from the claimed run was consumed: record its outcome under job.number; a repeat changes nothing
    if any needed field is not yet recorded:
        reconcile(job.number, claimed run ID)
    every needed field recorded, or marked absent by the missing-result policy: continue
    otherwise: goTo(AwaitChildJob, job)
rpc recordChildOutcome(childFlowId, runId, outcome) -> ChildReports[childFlowId].publish(runId, outcome)

ChildJobFlow:
    RecordChildOutcome.execute -> write the outcome Attribute; goTo(ReportChildOutcome)
    ReportChildOutcome.execute -> call the parent's recordChildOutcome RPC with its own run ID,
                                  Request ID = "report:" + child Flow ID + run ID; a closed parent ends the attempts
                                  gracefulComplete()
```

- Start the child with a stable Flow ID and Request ID, so a retried Execute repeats the same start.
- Another logical request can start a run under the same Flow ID with a different Request ID, even from the same entry point or parent run. So catch the typed already-started error, describe the Flow ID for its latest run ID, read the stored business identity by that run ID, and claim the run only when it matches the request. Otherwise it is not this parent's child: never wait for, count, or stop it. Skip this check only when the mapping from business identity to child Flow ID guarantees that only a replay of the same logical request starts that Flow ID again; people who retry or start the child by its own number break that guarantee.
- A report through a parent RPC that publishes to a Channel is only a fast path, because a child can close without reporting. The parent also reads the claimed run's status by its run ID, from a [Polling](patterns/polling-and-timers.md#polling) Step or a reconcile Timer, until that run is closed or not found ([Must](../../SKILL.md#must)); a closed run without a business result goes to the missing-result policy. Read business fields from the report, Attributes, or a read-only RPC, and the lifecycle status from the run's status: a closed run keeps its final Attribute values, and a read-only RPC can still succeed on it.
- Under ASYNC durability, the report Step can start before the outcome Step's result is stored, and a Server node crash can rerun the outcome Step after the report was sent. So when a replay could compute a different outcome, such as from a model or an external read, keep the Execute of the outcome and report Steps SYNC, the default, even when the Flow defaults to ASYNC.
- The report's Request ID derives from the child Flow ID, its run ID, and its purpose, such as `report:<child Flow ID>:<run ID>`. The parent keeps one record per child Flow ID, with the outcome and the terminal status as separate fields; a report or a reconcile read fills in what is missing, and a repeat changes nothing.
- When people reopen a child by its own business number, that number stays the child Flow ID:
  - A resend of the same start keeps its Request ID. A deliberate reopen is a new start with a new Request ID; reusing the latest run's Request ID replays that start and starts nothing.
  - Every entry point uses the same ID reuse policy, chosen from the [ID reuse table](#id-reuse-policy) by the run states the business reopens from. To reopen after a recorded business failure, close the child with ForceFail or allow a completed run.
  - Tie reads, reports, and stops to the claimed run ID when a reopen can happen while the parent still waits and runs must not mix; when a child number has only one run while the parent tracks it, the Flow ID is enough. A tying parent records the run ID its start returned or it claimed, and accepts only reports that carry it.
  - The Client's describe, Attribute read, wait, stop, and RPC calls take an optional run ID that addresses that run even when a newer run exists. Without it, reads and waits address the latest run and a stop the active run, which may be newer.
  - A stop with the claimed run ID never affects a newer run. When that run already closed, the stop returns the typed not-found error; treat it as "already stopped".
- When a child must end by a fixed limit known at start, each starter sets its Flow timeout, a start option; when the child must report its timeout, use a timeout handler that reports. A limit that can move uses the [deadline watchdog](patterns/polling-and-timers.md#deadline-watchdog) inside the child. For a Step's failure route to run before the Flow timeout, set its retry total duration shorter than the time remaining when that Step starts, allowing for its final attempt, queueing, and the recovery Step; retry settings alone cannot guarantee it.
- A child that fails or times out on its own sends no report, because its report Step never runs. To report sooner, route its terminal failure to a recovery Step, or its timeout to a timeout handler, that reports to the parent. The parent's reconcile Timer still reads the terminal state, because a StopFlow cancel, fail, or terminate, a Fail or Cancel Flow timeout, a termination by ID reuse, or a failure with no failure route sends no report. A timeout handler that holds a lock an RPC takes records the outcome and moves to an unlocked Step that reports idempotently and then force-closes; keep that handler SYNC when a replay could compute a different outcome. A handler that force-closes at once only records the outcome for the parent to reconcile, unless it holds no such lock and reports itself.
- When the parent does not need to know how a stopped child ended, stop it and move on, such as the remaining children after a quorum. StopFlow with cancel, fail, or terminate starts no new handlers, so the child may never report; a running handler can ignore cancellation, and a report already sent can still arrive.
- When the parent needs to know how a stopped child ended, such as to count its result, undo or bill its effects, or show it, reconcile it. A child Flow ID that identifies one run for as long as the parent tracks it, with no reopen, ID reuse, or restart after retention, may be reconciled by Flow ID. A business that defines the child as the latest run under the Flow ID claims each newer run by its stored business identity before it reads, counts, or stops it. When the parent tracks the claimed run:
  - Run `reconcile` when the reconcile Timer fires and after every StopFlow result, while any needed field is unresolved. A successful cancel, fail, or terminate StopFlow by the claimed run ID closed that run with that status, so `reconcile` records it without describing and continues at step 3.
    1. Describe the claimed run by its run ID, unless its status is recorded. A typed not-found result makes the run unavailable: apply the business policy, such as record "unavailable", and keep any recorded outcome.
    2. RUNNING: read again at the next interval.
    3. Terminal: record its status, then read its outcome Attribute by the claimed run ID. An absent Attribute, or a typed not-found result, sends the missing fields to the missing-result policy, such as record "no result", keeping the recorded status and reports, so the parent stops waiting.
    4. Return any other error so the Step retries.
  - A report that arrives after the stop, or after a quorum, fills the same record.
  - Errors: [Stop a Flow](https://docs.superdurable.io/reference/server/runtime-client#stop-a-flow), [Describe a Flow](https://docs.superdurable.io/reference/server/runtime-client#describe-a-flow), [Target one run](https://docs.superdurable.io/reference/server/runtime-client#target-one-run).
- When a stopped child must still send its own report, give it a stop RPC that ends it through its own Steps instead of StopFlow.

## Flow timeout, completion, and cancellation

- Dex never closes a Flow because no Step is active; it runs until a timeout, a stop, a failure, or a closing decision.
- A Flow timeout of 0 means none; a positive one defaults to Fail, or to Handler when the Flow has a timeout handler.
- The Flow timeout and its policy are fixed at start. The timeout is a Timer, so it can fire late. Fail or Cancel (no retry) closes the run without a Worker: Dex stops scheduling Steps and runs no more application code, and external calls already under way are not stopped, so they are reconciled outside the Flow.
- Handler runs the timeout handler with Execute semantics, once per run. Other Steps keep running and can start successors until it commits a closing decision. Its GracefulComplete waits for them; its GoTo or DeadEnd leaves the Flow running with no timeout. The timeout handler receives no input; it reads keys from Attributes.
- GracefulComplete ends the branch and requests completion, as a StopFlow request can; the Flow completes when no other Step is active, and a later DeadEnd does not withdraw it. It never checks Channels: pending messages stay unhandled in the closed run.
- ForceComplete and ForceFail start closing and cancel active Steps when they commit. While a close finishes, the run reads RUNNING and some calls fail with FLOW_CLOSING. [Tricky details when RPCs can arrive during a close]](https://docs.superdurable.io/reference/server/runtime-client#pending-close).
- Cancellation is cooperative: a handler that ignores the signal keeps running, and its external calls happen. Dex discards a canceled Step's later result, retries, and failure route. A decision or RPC never cancels the Step it starts.
- StopFlow cancel, fail, or terminate closes the run at commit and runs no more application code: no decision, failure route, or cleanup. StopFlow can instead request graceful completion or force-complete with an output.

## Starting a Flow and ID reuse

- Initial Attributes are written atomically with the Flow's creation; the first Step sees them.
- The Flow ID is the business identity. StartFlow resolves concurrent starts of one Flow ID atomically; do not check before starting.
- ID reuse policy, by the latest run's status: Disallow reuse (default) never starts again; Allow if previous failed starts after FAILED, CANCELED, or TERMINATED; Allow if no running starts after any closed run; Terminate if running also terminates a running run. A run that records a business failure and completes is COMPLETED.
- A retried start is recognized only by the same Request ID (the SDK otherwise sends a random one) and only while its run is the latest; derive the Request ID from a stored operation ID or the complete logical request, and set ignore-already-started to get the existing Run ID back. [Tricky details when a start can repeat](error-handling.md#start-identity-and-duplicate-starts) or [a Flow ID is reused](#id-reuse-policy).
- Start deduplication, even under Disallow reuse, ends when the closed run is purged after retention; deduplication that must last longer lives in the application's own record or at the receiver.

## Flow options

Start options are immutable after the start. Flow configuration can change while the Flow runs.

| Option group | Rule |
| --- | --- |
| Flow ID, Request ID, ID reuse policy, ignore-already-started | Start identity. See [error-handling.md](error-handling.md#start-identity-and-duplicate-starts). |
| Flow timeout and timeout policy | A durable absolute deadline set at start. Zero means none. |
| Flow configuration (config override) | Durability default, Attribute Store names, active-Step search indexing. Supplied fields merge over the Server defaults. |

### ID reuse policy

Pick the policy by which earlier runs the business may start again under the same Flow ID. A policy reads only the latest run's status, never what it saved: a run that records a business failure and then completes is COMPLETED.

| ID reuse policy | Latest run RUNNING | COMPLETED | FAILED, CANCELED, or TERMINATED |
| --- | --- | --- | --- |
| Disallow reuse (default) | reject | reject | reject |
| Allow if previous failed | reject | reject | start |
| Allow if no running | reject | start | start |
| Terminate if running | terminate, then start | start | start |

Dex compares only the Request ID with the one that started the latest run, not the input or options. The same Request ID is a retry: the reuse policy is skipped, and the start returns an already-started error, or the run's Run ID with ignore-already-started. A different or omitted Request ID goes to the reuse policy, and ignore-already-started does not apply. An already-started error carries no Run ID: read the latest run with DescribeFlow, and identify its starter only by what the starter stored, such as an initial Attribute.

### Flow timeout

- The timeout policy applies only with a positive timeout: fail, cancel (no retry), or handler, which needs a timeout handler.
- Without a Flow timeout, a Step that no Worker takes, or a SubFlow without its own timeout, waits forever.

### Timeout handler

The timeout handler has Execute semantics:

- Its options (method timeout, heartbeat timeout, retry, failure route, durability, locks, and state loads) need a positive Flow timeout and the handler policy.
- Its timing starts after the deadline fires.
- Active Steps, including those waiting on a Channel or Timer, keep running and can start successors until the handler commits a closing decision, also while it waits for a Worker. ForceComplete or ForceFail then cancels them, so they need no deadline check of their own; GracefulComplete, or a GoTo to a Step that completes gracefully, waits for every other active Step. A shorter handler retry budget does not bound when closing begins.
- When closing must start, or no new Step may start, once the timeout fires, use the fail or cancel policy instead. When late effects must be prevented or reconciled, name the receiver that rejects them or the owner that reconciles them after the close. The timeout can fire late, so a strict external cutoff is also enforced at admission or at the receiver.
- When its retries are exhausted, it can route only to a registered no-input recovery Step, which reads the final failure from its Context. Without a route, the Flow fails.

### Flow configuration

- Flow configuration is persisted at start. Changing the application default affects new Flows only.
- An update merges only the supplied fields and does not recall work already dispatched.
- A method's durability is fixed when the method call becomes pending; a changed default affects later calls only.
- Attribute Store sync requires the Flow to name its stores at start. See [attribute.md](attribute.md#attribute-store-sync).
- Indexing active Step types for search is an explicit opt-in.

## Default limits

| Limit | Default | When exceeded | Workarounds |
| --- | --- | --- | --- |
| Active state of one run | 64 MiB | Requests that grow it fail with RESOURCE_EXHAUSTED; deletes still run. | A [sequentially chunked AttributeMap](patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) with old chunks deleted, [back pressure](patterns/parallel.md#back-pressure), or an external store with references. |
| One value, such as an Attribute value or a Channel message | 16 MiB | INVALID_ARGUMENT, on every retry too. | Chunk it, or store it externally with a reference. |
| Pending messages in one Channel | 1000 | The whole publication fails. | Split the list across Channels. |
| Active Step executions in one run, waiting ones included | 1000 | The start, RPC, or Step completion fails. | Batch, or fan out to SubFlows or top-level Flows, each level within these limits. |
| Request IDs kept per run, all RPC names together | 1000 | Never rejects: an older ID runs as a new request. | Reject a late repeat by a business key in state. |
| Concurrent Client waits on one Flow ID | 1000; 100,000 per Server node | RESOURCE_EXHAUSTED. | One reader waits and shares the result. |
| Results a child Flow hands to its parent | 16 MiB total | The child's completing attempt fails without retry. | Return a small reference. |
