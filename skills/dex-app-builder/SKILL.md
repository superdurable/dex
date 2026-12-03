---
name: dex-app-builder
description: Primary skill for all Dex work, except official connector-library work (use dex-connector-contributor).
---

# Dex App Builder

If a higher-level library, such as an agent package, lacks a capability,
build it with the Dex SDK.

This file states the Dex facts that change a design, the hard rules, and the
patterns. Edge cases, most defaults, and exact APIs live in the references
and the Developer reference.

## Session start and routing

Once per session, run the [Dex Skills version check](references/core/plugin-version-check.md); it never blocks the task.

Pick the route first:

| Request | Route |
| --- | --- |
| A Dex product, application, or business process, end to end | **Product route**: read [product-route.md](references/product-route.md) first |
| Learn, install, set up, or understand Dex, with no concrete process yet | [Getting started](references/getting-started.md) |
| Implement, debug, test, or operate code that uses the Dex SDK | **SDK-only route**: skip product-route.md; keep the application's language and structure |
| Add or change an official Connector, operation, Trigger, or UI unit | [Connector Contributor](../dex-connector-contributor/SKILL.md) |

- A request from the `dex-sdk` skill takes the SDK-only route; do not expand it into the product workflow.
- An SDK-only task that grows into a new product or process moves to the product route.
- A missing Connector capability goes to Connector Contributor; the application stays on this route.
- Honor a skill the user invokes explicitly.
- A missing sibling skill or an old `dex-developer` install: see [installation problems](references/core/plugin-version-check.md#installation-problems).

## Mental model

A **Flow** is a durable business process identified by its Flow ID, made of **Steps**. Each Step has **WaitFor**, which returns the Conditions to wait on, and **Execute**, which does the work and returns a decision: the next Steps, or how the Flow closes. WaitFor is optional. **RPCs** are typed handlers that outside callers invoke to read or change a running Flow.

| Concept | What it is | Key point |
| --- | --- | --- |
| [Flow](references/core/flow.md) | durable execution with identity, schema, and RPCs | one per business lifecycle, named after the domain; a separate owner gets another top-level Flow |
| [Step](references/core/step.md) | WaitFor plus Execute, with options | one recovery boundary; GoToMany for parallel work in one lifecycle |
| [Attribute](references/core/attribute.md) | typed durable state; AttributeMap for keyed instances | state that later Steps, reads, or search need |
| [Channel](references/core/channel.md) | durable FIFO queue consumed by a waiting Step | commands, approvals, or events that outside callers publish through an RPC |
| [RPC](references/core/rpc.md) | typed synchronous handler on a running Flow | the application's write path into a Flow |
| [Stream](references/core/stream.md) | best-effort live messages | live progress; durable state goes in Attributes |
| [Timer](references/core/timer.md) | durable delay Condition | wakes a waiting Step at a time; the Flow timeout bounds the whole Flow |
| [SubFlow](references/core/subflow.md) | child Flow started from WaitFor | when the child needs its own lifecycle, history, or retries |
| [Client](references/core/client.md) | the application's boundary to Dex | starts, invokes, reads, waits for, and stops Flows |
| [Connector](references/core/connector.md) | released provider integration: Connector Steps and Triggers | ships as released official modules |

Components: [application (Worker and Client)](references/core/application.md), [server](references/core/server.md), [dexcli and local development](references/core/cli.md), [Dex Web](references/core/web.md).

## Facts

Current defaults and option names: [Server configuration](https://docs.superdurable.io/reference/server/configuration#limits), [StepOptions](https://docs.superdurable.io/reference/go/step-options#defaults).

### Commits and isolation

- Each WaitFor, Execute, RPC, and timeout handler call commits at most once. Its Attribute writes, message deletes, and publications commit with its result, only when it returns successfully; a canceled method commits nothing.
- A commit is atomic but not isolated. Dex does not check at commit whether what a method read is still current, so two read-modify-writes of one value can lose an update. These mechanisms order such writers, and only writers that use them:
  - A shared Attribute lock: the methods that declare it run one at a time, each reading the previous holder's commit.
  - A Channel to one consuming Step: writers publish; only that Step reads and writes the value.
  - A pending token message: transactional RPCs that each delete the token they read and publish its replacement conflict at commit; the later one fails with not-found, commits nothing, and can call again.
- Concurrent publishes to one Channel, and writes to different AttributeMap instances, need no lock.
- External calls, Stream writes, and heartbeats are outside the commit; Dex cannot roll them back.
- A Client call from a handler into its own Flow is outside the handler's commit and snapshot, and can fail on the handler's own locks.
- Canceling a Step keeps what its earlier methods committed, such as WaitFor's writes; for consumed messages see [Conditions](#conditions-and-channel-messages).

### Repeated execution, snapshots, and locks

- Every Step method and timeout handler may run more than once: on retry, after a Worker crash, after an ASYNC rollback, and as overlapping attempts after a cancellation.
- A method or locking RPC reads its snapshot only after it holds all its locks.
- All retries of one WaitFor, Execute, or timeout handler call reuse the snapshot of its first started attempt, so a retry never sees a later fix by another writer. Each RPC handler run reads a new snapshot.
- A method holds its locks from its first started attempt until its result commits, its retries run out, it is canceled, or the Flow closes. Locks are held through external calls, retry backoff, and the queue wait of a retry. No command releases one lock.
- A Step that needs a held lock queues and waits; it does not fail. A method takes all its locks at once, so locks never deadlock. Waiting RPCs go ahead of waiting Steps, so sustained RPC traffic can starve a Step.
- A locking RPC caller's deadline includes the lock wait. An expired lock wait or a full queue returns a lock conflict before the handler runs; the caller retries with the same request ID and backoff, or reports busy. See [RPC lock waits and queue limits](https://docs.superdurable.io/reference/server/runtime-data#rpc-lock-conflicts).
- Locks are never inferred: a read or write without the declared lock bypasses it.
- WaitFor and Execute each have their own snapshot and lock set; they never share one commit. No lock is held while the Step waits between them.

### RPCs

- Neither Dex nor the SDK Client retries an RPC. The SDK sends a new request ID per call unless the caller sets one. With the same request ID, Dex applies its Flow changes at most once (tables below). **Durable effects**: writes, publications, message deletes or moves, Step starts or cancels, or recorded events.

| RPC kind | Behavior |
| --- | --- |
| Read-only | Changes nothing; also succeeds on a retained closed run, so success does not prove the Flow is running. |
| Locking, transactional, or with durable effects | Needs an active run. On a closed run, a transactional or locking RPC fails before its handler runs; any other fails at commit, after its handler ran. |

- An RPC has no WaitFor and never waits for a Condition.
- Dex compares only the request ID, not the RPC name or input, so give each logical operation its own ID.

| RPC with an already recorded request ID | Behavior |
| --- | --- |
| Transactional or locking | Returns the recorded reply without running the handler; concurrent duplicates share one execution. |
| Other, with durable effects | Runs the handler again, repeating its external calls, but returns the recorded reply and applies no second effects. |
| Other, without durable effects | Runs the handler again and returns its new output; nothing is recorded. |

- A caller timeout or cancellation, or UNAVAILABLE after the commit budget of a transactional or locking RPC, leaves the outcome unknown: the RPC may still commit.
- An RPC fails with UNAVAILABLE when no Worker takes it in time; a Step waits for a Worker instead.
- An RPC can cancel Steps by Step type across the Flow. Dex picks them at commit, so a selected Step may already have committed; decide on the outcome in a later Step that reads committed state. It also cancels matching Steps of unrelated work in the same Flow, unless only one such Step is active at a time or each unit of work has its own Flow.
- A successful RPC that publishes confirms only that the message is stored, not that a Step has handled it.

### WaitFor and Execute

- WaitFor's result can also write Attributes, publish and delete messages, and set Step execution local values, which pass a value to Execute of the same Step execution. WaitFor can call external systems, such as a read-only, idempotent provider read; what it reads persists only through its result.
- WaitFor has its own retry policy. When it runs out, the failure policy fails the Flow (default) or proceeds to Execute with the failure in its Context. WaitFor returns no decision; to route a permanent error at once, store it in a local value and return a ready Wait. A retry reuses the snapshot but can read a different provider value; only the committed result defines the Wait.
- When Execute's retries run out, its failure route Step runs with the failed Step's input and the failure in its Context; without one, the Flow fails.
- A Wait is Until, AllOf, AnyOf, AnyCombinationOf, or none (straight to Execute).
- Only Conditions wake a waiting Step: an Attribute write does not. A change that must interrupt a wait publishes to a Channel that the Wait includes.

### Conditions and Channel messages

- Dex checks a Wait when it starts and after each commit that can satisfy it; messages queued before count at once, otherwise the first committed event wins.

| Channel Condition | Ready when | Consumes |
| --- | --- | --- |
| One message | one is pending | one |
| Exactly n | n are pending | n |
| At least n | n are pending | every pending message |
| Up to n | at once, even when empty | up to n |
| Between min and max | min are pending | min up to max |

- Only the selected Condition or combination consumes messages; the rest stay queued. When the Timer wins, nothing is consumed, and a later publish while the Flow runs still succeeds if the Channel has room, and stays pending.
- Message counts do not identify senders: a repeat counts again. Distinct senders need their own Conditions or a record keyed by sender.
- Execute reads which Condition fired from its Context. Check Channel results before the graceful completion result, which is set whenever a request exists.
- A Step canceled before its Execute commits returns its consumed messages to the front of their Channel, so a message can be handled twice. When the Flow closes, active Steps' consumed messages are dropped, and pending messages stay unhandled in the closed run.
- Several Steps can wait on one Channel: each message goes to one waiter, in the order their waits started (no broadcast), and an n-message wait can starve behind one-message waits. Tricky details: when Steps share a Channel or several Conditions can be ready together, read [channel.md](references/core/channel.md#wait-and-consume).

### Timers

- A Timer waits a whole-second duration from the Server time of the WaitFor result that commits it. It is elapsed time, not a calendar: the application computes calendar dates, and a deadline business logic compares with the clock is stored in an Attribute.
- A WaitFor that runs again starts a new Timer, so a hard-coded full duration restarts the clock. For a deadline measured from a business start, keep the deadline in Step input or an Attribute committed before the Step execution was created (start input reaches only the start Step), and wait max(0, ceil(deadline - now)). Do not measure this deadline from the Context's first-attempt time: time travel keeps it. Clock skew can move the wake-up either way.
- An inactivity window that each event restarts re-declares the full-duration Timer on every loop and ends on HasTimerFired; the stored-deadline rule is only for a deadline fixed to a business time.
- A deadline that spans a polling loop or retries is its own Timer, such as the [deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog), not a clock check inside the polling Execute.
- A Timer never fires early unless SkipTimer skips it, but it can fire late, with no fixed bound, when the Server is busy or fails over.

### Flow timeout, completion, and cancellation

- A Flow timeout of 0 means none; a positive one defaults to Fail, or to Handler when the Flow has a timeout handler.
- The Flow timeout and its policy are fixed at start. The timeout is a Timer, so it can fire late. Fail or Cancel (no retry) closes the run without a Worker: Dex stops scheduling Steps and runs no more application code, and external calls already under way are not stopped, so they are reconciled outside the Flow.
- Handler runs the timeout handler with Execute semantics, once per run; Dex has no Flow-level retry or start delay. Other Steps keep running and can start successors until it commits a closing decision. Its GracefulComplete waits for them; its GoTo or DeadEnd leaves the Flow running with no timeout. The timeout handler receives no input; it reads keys from Attributes.
- GracefulComplete ends the branch and requests completion, as a StopFlow request can; the Flow completes when no other Step is active, and a later DeadEnd does not withdraw it. It never checks Channels: pending messages stay unhandled in the closed run.
- Dex never closes a Flow because no Step is active; it runs until a timeout, a stop, a failure, or a closing decision.
- ForceComplete and ForceFail start closing and cancel active Steps when they commit. While a close finishes, the run reads RUNNING and some calls fail with FLOW_CLOSING. Tricky details: when RPCs can arrive during a close, read [Pending close](https://docs.superdurable.io/reference/server/runtime-client#pending-close).
- ForceCompleteIfChannelsEmpty checks the named Channels atomically at commit, counting returned messages and messages consumed by an unfinished Execute. If all are empty, the Flow completes; otherwise it starts the fallback Steps.
- A decision's writes commit even when it falls back: carry the closing intent into the fallback Steps, and write a final status only once the close is certain.
- Once a close is decided, RPCs that admit work check it under the same lock and refuse; otherwise accepted messages are dropped at close.
- Cancellation is cooperative: a handler that ignores the signal keeps running, and its external calls happen. Dex discards a canceled Step's later result, retries, and failure route. A decision or RPC never cancels the Step it starts.
- StopFlow cancel, fail, or terminate closes the run at commit and runs no more application code: no decision, failure route, or cleanup. StopFlow can instead request graceful completion or force-complete with an output.

### Starting a Flow and ID reuse

- Initial Attributes are written atomically with the Flow's creation; the first Step sees them.
- The Flow ID is the business identity. StartFlow resolves concurrent starts of one Flow ID atomically; do not check before starting.
- ID reuse policy, by the latest run's status: Disallow reuse (default) never starts again; Allow if previous failed starts after FAILED, CANCELED, or TERMINATED; Allow if no running starts after any closed run; Terminate if running also terminates a running run. A run that records a business failure and completes is COMPLETED.
- A retried start is recognized only by the same Request ID (the SDK otherwise sends a random one) and only while its run is the latest; derive the Request ID from a stored operation ID or the complete logical request, and set ignore-already-started to get the existing Run ID back. Tricky details: when a start can repeat or a Flow ID is reused, read [start identity](references/core/error-handling.md#start-identity-and-duplicate-starts) and [ID reuse](references/core/flow.md#id-reuse-policy).
- Start deduplication, even under Disallow reuse, ends when the closed run is purged after retention; deduplication that must last longer lives in the application's own record or at the receiver.

### Runs, reads, and outputs

- A new run under a reused Flow ID inherits nothing from earlier runs: no Attributes, Channel messages, or request IDs, only its start input and initial Attributes.
- History never fails a run; a long-lived run needs no restart to shed history. History is pruned to a window; a record the business must keep lives in Attributes or outside Dex.
- For a stable time, use the Context's Flow start time or, in a Step method, its call's first-attempt time; an RPC has none, so its admission time is the handler's clock reading or a time the caller supplies. A clock reading changes on every retry.
- A Client Attribute read is answered by the Server without a Worker. One read of several keys sees one committed state. It cannot enumerate a map or read Channels; use a read-only RPC for those. With a Run ID, Client reads, DescribeFlow, and StopFlow target only that run, never a newer one.
- A read started after a successful write sees that write, or a later one, in the same run. It does not see the Steps the write triggers or Attribute Store projections.
- Only a COMPLETED Flow has outputs; a failed, canceled, terminated, or Fail/Cancel-timed-out Flow has none, even after an earlier GracefulComplete output.
- Step outputs live only in history; a result a user must see needs a read path: a result Attribute, a read-only RPC, or the completion output.

### Time travel

- Time travel restarts a run from an earlier point under the same Run ID. Steps after the point run again, with their external calls; RPC handlers never run again. External effects and child Flows are not undone. A closed run can reopen, so a terminal status is not final.
- Time travel restores Attributes except hard-delete ones, which keep their current value or absence.
- Choose write reapply, which applies later input again, explicitly; its default differs between Dex Web, dexcli, and the Client. See [application.md](references/core/application.md#steps-that-already-wait).
- An effect that must repeat after time travel needs an application-owned discriminator in its key.

### IDs across repeats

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

### SubFlows and child Flows

- A SubFlow ID is derived from the parent Flow ID, the waiting Step execution ID, and the Condition index; the caller cannot choose it. A Step type that starts a SubFlow must not contain `-`. A parent retry never duplicates the child.
- A later run of the same parent Flow ID derives the same SubFlow IDs and, under the default reuse policy, reuses the earlier running or completed children. Tricky details: when you use SubFlows, read [subflow.md](references/core/subflow.md#identity-and-reuse).
- A child keeps running when its parent Step is canceled or its parent Flow closes; Dex does not stop it.
- A child can close without running its reporting code (StopFlow, exhausted retries, or a Fail/Cancel timeout). A SubFlow's parent still receives the terminal status as the Condition's result; the parent of a top-level child must read it.

### Joins

- A Join is a named ChannelMap that counts committed branch result messages per round; it does not infer one completion per branch. A report commits with its method, so a retry counts once; two reports from one branch, or from two logical calls, count twice.
- Rounds are kept apart only by their round key, so never reuse one. A replacement branch that reports in the same round adds an extra result, and a join for all branches then takes the first results in commit order.
- Canceling a branch produces no result and runs no failure route; a report committed before the cancel stays. Dex picks the Steps to cancel at commit time, so a canceller cannot safely report for a branch from its own snapshot.
- A sibling cancel reaches only active Steps of the named types started by the same Step execution that started the decider. Later Steps of a multi-Step branch and recovery Steps are not siblings.
- A partial join consumes only its selected results; results of late uncanceled branches stay pending until a reset.

### Attributes, loading, and secrets

- Ordinary Attributes and Channel sizes load automatically. AttributeMap values and pending messages load only when the handler's options select them; reading one that is not loaded fails. A lock loads nothing. A pending-message read shows the snapshot, not the handler's own staged publishes and deletes.
- Select only the AttributeMap instances a method needs, such as the current chunk; loading the whole map defeats chunking. Page by a stable token, not a page number counted from the newest item.
- Ordinary Attribute values stay in retained history after an overwrite or delete. A short-lived secret the Flow must hold goes in a hard-delete Attribute, deleted after use: after a committed delete or null it is gone for good. Long-lived credentials, including Connector credentials, stay outside Flow state.
- Payload encryption does not cover indexed or plaintext-declared Attributes, names, or IDs; never put secrets there.
- Search is eventually consistent; a Flow decision reads its own state, not search.
- Attribute Store sync copies Attribute values into the application's PostgreSQL tables in the background. Commits never wait for it. Its writes can repeat or be dropped, and it never backfills; treat the table as eventually consistent.

### Streams

- A Stream write is best effort: sent at once outside the commit, never rolled back, dropped without failing the Step when the Stream Store cannot take it, and lost on Server restart or failover.
- A retry writes its deltas again, and a write can reach readers before its progress commits, so readers replace live text with committed state after a stop, a completion, or a Stream loss.

### Workers, attempts, and time bounds

- A Worker process can restart or be replaced at any time, and a later Step or RPC may run on another Worker. Only what Dex stores (Attributes, Channel messages, Timers, the Flow timeout) and external durable stores survive; Worker memory, a local sleep, and an in-process scheduler do not.
- Within one task queue, a Flow type name means one Flow definition.
- Dex does not replay handler code. Each method start runs the code deployed now, found by Flow type, Step type, and RPC name, and reads state by Attribute and Channel name; a Step that already waits keeps the Conditions its WaitFor returned. After a rename, old-type Steps wait for a Worker that registers them, old RPC names fail, and renamed state reads empty. A run is not pinned to a Worker build; a run that must keep earlier business behavior stores a behavior version, and the code defines what an absent version means.
- A Worker crash or disconnect, or a Server failover, during an attempt fails it and uses a retry.
- A Step that no Worker takes waits in the task queue without failing or using a retry, until the Flow closes or the Step is canceled.
- The method and heartbeat timeouts start when the task is sent, not while waiting for locks or in the queue. An attempt with no heartbeat or Stream write within the heartbeat timeout (1 minute by default) times out, whatever its method timeout. A call silent for longer needs a higher heartbeat timeout or heartbeats from a background task.
- A heartbeat can carry a checkpoint value. The next attempt gets the last stored one, which can be older than the last sent: resume state, not proof of an external effect.
- By default a failing method retries with backoff for up to 4 hours in total.
- Under ASYNC durability a Server node crash can lose a method's result and rerun the method and the work started from it; SYNC, the default, stores the attempt start and the result first.
- Registered Flow and Step objects are shared by concurrent invocations: keep per-invocation data in the Context and input, never in a mutable field.
- A returned error is retried until the retry budget runs out, even a confirmed permanent one; no error type stops retrying. A result the Server rejects for a limit fails the attempt without retry.

### Default limits

[Server configuration reference](https://docs.superdurable.io/reference/server/configuration#limits).

| Limit | Default | When exceeded | Workarounds |
| --- | --- | --- | --- |
| Active state of one run | 64 MiB | Requests that grow it fail with RESOURCE_EXHAUSTED; deletes still run. | A [sequentially chunked AttributeMap](references/core/patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) with old chunks deleted, [back pressure](references/core/patterns/parallel.md#back-pressure), or an external store with references. |
| One value, such as an Attribute value or a Channel message | 16 MiB | INVALID_ARGUMENT, on every retry too. | Chunk it, or store it externally with a reference. |
| Pending messages in one Channel | 1000 | The whole publication fails. | Split the list across Channels. |
| Active Step executions in one run, waiting ones included | 1000 | The start, RPC, or Step completion fails. | Batch, or fan out to SubFlows or top-level Flows, each level within these limits. |
| Request IDs kept per run, all RPC names together | 1000 | Never rejects: an older ID runs as a new request. | Reject a late repeat by a business key in state. |
| Concurrent Client waits on one Flow ID | 1000; 100,000 per Server node | RESOURCE_EXHAUSTED. | One reader waits and shares the result. |
| Results a child Flow hands to its parent | 16 MiB total | The child's completing attempt fails without retry. | Return a small reference. |

## Must

**Make each external effect safe to repeat.** Every Step method and timeout handler may run more than once, and an old attempt can still be calling a provider when its retry starts. An RPC handler runs again when its caller calls again, which an unknown outcome often forces. Unless repeating the effect, even late after other work, leaves the same business result, key it by an ID that stays the same across these runs ([IDs across repeats](#ids-across-repeats)) and that the receiver deduplicates, or reconcile the applied effects against the intended result, undoing duplicates and late writes from overlapping attempts.

**Learn a top-level child's outcome from its run status.** A parent that must know how a top-level child ended reads the status of the run it started or claimed, by Run ID (or Flow ID while that names one run), until it is closed or not found, such as with DescribeFlow on a reconcile Timer; never only the child's report, Attributes, or read-only RPCs. A run the parent neither started nor claimed by its stored business identity is not its child: never wait for, count, stop, or record it. Unless the parent's own cancel, fail, or terminate StopFlow of that Run ID succeeded; then that is the status.

**Do not compute a retry deadline or remaining retry budget in a method.** Size a call's timeout to the call and its method timeout. Work due at a deadline while a method retries needs an independent Timer ([deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog)) or a Handler-policy Flow timeout; a business cutoff or a confirmed permanent error is a normal decision in Execute.

**Keep external calls out of Step methods and timeout handlers that hold a lock an RPC takes.** Decide and record under the lock, then make the external call in an unlocked Step. Starting or calling another Flow counts. Once the decision commits, a stop cannot prevent the call by the lock alone. Unless the affected RPCs can wait long enough for the lock, the business accepts a busy answer when they cannot, or no such RPC can be called then.

**Serialize concurrent read-modify-write RPCs on the same state.** When callers change the same value, or values that share an invariant, from its current value, by default a short RPC holds one lock across the read and write and returns the decision; a caller refused by the lock wait retries or answers busy. Unless callers can do neither, or the change cannot stay short: then each RPC publishes to a Channel that one Step applies, the Flow closes with ForceCompleteIfChannelsEmpty and a fallback to that Step, and callers handle refused publishes.

**A Flow that must end by a limit fixed at start gets a Flow timeout.** A Fail or Cancel Flow timeout closes the run without a Worker. Handler needs one, so use it only to record an outcome or clean up. Every starter sets it. Unless the limit can move or covers part of the Flow: then use a Timer, such as the [deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog). Unless the business accepts that closing waits for a Worker: then a Timer can replace it, as in [Decision with Deadline](references/core/patterns/control-structures.md#decision-with-deadline).

**Branches that need their own recovery are Steps or child Flows, not tasks inside one Execute.** When concurrent calls each need their own retries, give-up, failure route, cancellation, or committed result, run each as its own Step (GoToMany) or child Flow. Tasks, promises, or threads inside one Execute are one method: a retry or crash reruns all their calls.

## Patterns

| Business need | Pattern | Shape |
| --- | --- | --- |
| A decision with a deadline or escalation | [Decision with Deadline](references/core/patterns/control-structures.md#decision-with-deadline) | One Step: AnyOf decision Channels and a Timer; Execute routes on which fired. |
| A caller must learn whether its reply made the deadline | [Close a reply window](references/core/patterns/control-structures.md#close-a-reply-window-with-an-attribute-lock) | **Tricky details: read the pattern before using it.** Reply RPCs and the deciding Execute share one lock and close the same window. |
| One event outranks another | [Arbitrate by business priority](references/core/patterns/control-structures.md#arbitrate-by-business-priority) | Execute applies the priority rule; do not rely on AnyOf order. |
| Act after inactivity, or take replies until a resolution or idle | [Idle Timer](references/core/patterns/polling-and-timers.md#idle-timer), [with Resolution](references/core/patterns/polling-and-timers.md#idle-timer-with-resolution) | AnyOf activity Channel and idle Timer; activity loops back for a fresh Timer. |
| Bursts of events per entity, handled in order | [Drain an external Channel](references/core/patterns/channels-and-updates.md#drain-an-external-channel) | **Tricky details: read the pattern before using it.** One Flow ID per entity, Allow if no running; RPCs publish; close with ForceCompleteIfChannelsEmpty. |
| A collection with no small bound | [Sequentially chunked AttributeMap](references/core/patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) | **Tricky details: read the pattern before using it.** Append to the current chunk; read one page; delete old chunks. |
| Keyed records with direct lookup, or a hot counter | [Hash-partitioned AttributeMap](references/core/patterns/flow-shapes-and-state.md#hash-partitioned-attributemap) | A stable key hash picks one of a fixed number of instances; lock and load only it. |
| Wait for an external system to become ready | [Polling](references/core/patterns/polling-and-timers.md#polling) | WaitFor Timer loop with one provider call per Execute, or one long-running Execute with heartbeats. |
| Work at a deadline that spans retrying work | [Deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog) | **Tricky details: read the pattern before using it.** The work is a Join branch; a join Step waits on its result or the deadline Timer. |
| Recurring work, or reminders until opt-out | [Cron schedule](references/core/patterns/polling-and-timers.md#cron-schedule), [Reminder](references/core/patterns/polling-and-timers.md#reminder) | Timer loop; Reminder races the Timer with the opt-out Channel, then rearms. |
| A failure a person must resolve | [Manual recovery](references/core/patterns/failure-handling.md#manual-recovery) | Failure route to a Step waiting on retry and skip Channels. |
| Undo earlier Steps after a failure | [Execute failure recovery](references/core/patterns/failure-handling.md#execute-failure-recovery) | Failure route compensates each attempted effect by its original reference. |
| Keep retrying a call for up to a time | [Time bounds](references/core/step.md#time-bounds) | Retry total duration plus an Execute failure route. |
| A fixed deadline for the whole process | [Graceful timeout](references/core/patterns/failure-handling.md#graceful-timeout) | Flow timeout; Handler only to record an outcome or clean up. |
| Independent branches, then a join | [Parallel Steps](references/core/patterns/parallel.md#parallel-steps) | GoToMany; a Join waits for all, the first, or n. |
| Branches take turns on shared multi-Step work | [Critical section](references/core/patterns/control-structures.md#critical-section) | A handoff Step takes the only token; every exit returns it. |
| A multi-step mutation started from an API | [Own downstream starts durably](references/core/flow.md#own-downstream-starts-durably) | The API starts one Flow; its Steps start the rest with stable IDs. |
| Child jobs with their own number | [Top-level child Flows](references/core/flow.md#child-jobs-with-their-own-identity) | **Tricky details: read the pattern before using it.** A Step starts each child with a stable Flow ID and Request ID; the parent reads the run status. |
| At most N jobs per owner, with a bounded queue | [Long-lived parent](references/core/patterns/parallel.md#long-lived-parent), [Back pressure](references/core/patterns/parallel.md#back-pressure) | **Tricky details: read the pattern before using it.** One Flow per owner; N worker Steps take requests from a shared Channel. |
| Pause, stop, or resize running work | [Control Long-Running Work](references/core/patterns/channels-and-updates.md#control-long-running-work) | RPCs write control Attributes each new Execute reads; publish to interrupt a wait. |
| Change Flow code while runs are open | [Versioning Flow code](references/core/application.md#versioning-flow-code) | Each run stores its behavior version at start; Workers handle old and new. |
| Interrupt one turn of a conversation or job | [Stop a turn](references/core/patterns/ai-agents.md#stop-a-turn-with-canceling-steps) | A stop RPC records the stop, cancels the turn's Step, and starts a reconcile Step. |

More patterns: [pattern index](references/core/patterns.md).

### Suggestions

Defaults a design may leave when the business differs.

- **Provider writes run in Execute**, where retries and failure routes apply; Dex Web shows WaitFor as the wait.
- **One domain-named Step type per kind of work**, such as `ReserveStock`. A per-execution option override, such as a per-provider timeout, needs no extra Step type.
- **The Flow owns decisions and status.** Callers pass business facts; Steps compute decisions and status. See [client.md](references/core/client.md#the-flow-owns-decisions-and-status).
- **Flow boundaries.** Keep parts that call each other on every operation in one Flow; split for a different owner or lifecycle. See [flow.md](references/core/flow.md).
- **"Not ready yet" loops with GoTo**, not a retry.
- **Inject the Client and services through the Flow constructor**, not a module global set later.
- **Pass cancellation into each call**, or give it its own timeout; a call that ignores it keeps its Worker slot after Dex ends the attempt.

## Find the right reference version

- Find the installed SDK version as the language entry file says, and use that version of its Developer reference. For the Server, CLI, and Dex Web, read the reference of the deployed or installed version (`dexcli version`). Read docs pages through their **View as Markdown** link, in the application's language variant.
- Keep an existing project's pinned versions unless the user asks for an upgrade.
- Copy API shapes from the installed SDK's doc comments and the runnable [examples](https://github.com/superdurable/dex/tree/main/examples/), never from memory; examples track `main`, so check them against the installed SDK.
- If you cannot verify an exact API for the installed version, stop at the version-independent Flow model and ask to inspect the installed package. Never invent a Dex API.

## Stay at the application boundary

- Inside a handler, usually change its own Flow through the handler Context ([what a Client call does](#commits-and-isolation)).
- Read stored Attributes with the Client Attribute read, and use a read-only RPC when the read needs Flow code, pending messages, or a whole AttributeMap; wait for a state change with an Attribute-match wait.
- Do not present Dex Server internals as application requirements unless the user develops or operates Dex.
- Diagnose read-only. Do not stop, time travel, publish, invoke, delete, edit, or otherwise mutate a Flow unless the user authorizes it.

## Load references

1. Read the language entry file for the project: [Go](references/go/go.md), [Python](references/python/python.md), [Java](references/java/java.md), [TypeScript](references/typescript/typescript.md), or [Rust](references/rust/rust.md). Load only that language.
2. When a Client call can fail, repeat, or return an unknown outcome, read [error handling](references/core/error-handling.md) and the language's error handling file.
3. For a write followed by a read or a completion check, read [read-after-write](references/core/client.md#read-after-write).
4. For other topics, open the core reference linked in [Mental model](#mental-model), or:

| Task | Core reference |
| --- | --- |
| Large values, BlobCache, whether to add a database, sensitive data and payload encryption | [data-handling.md](references/core/data-handling.md) |
| FDG annotations, Summary and Display, Start forms, Actions | [FDG authoring](references/fdg-authoring.md) |

## Complete the vertical slice

For a new Flow, register every Flow, Step, and persistence-schema definition, and wire the registry, Worker, and Client. When Dex Web renders the Flow, the graph reads from source: return analyzer-visible decisions from Execute, use targets the analyzer can resolve, compose Steps instead of subclassing them, and fix every `dexcli visualize` error diagnostic before handoff.

Optionally review the code against the [code check](references/core/self-check.md#code-check) before handoff; list only unmet items.
