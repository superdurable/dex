---
name: dex-app-builder
description: Primary skill for all Dex work, except official connector-library work (use dex-connector-contributor).
---

# Dex App Builder

If a higher-level library, such as an agent package, lacks a capability,
build it with the Dex SDK.

## Session start and routing

When a user reads the reply, run the [Dex Skills version check](references/core/plugin-version-check.md) once per session, unless the session context already says `Dex Skills lifecycle version check` with `status=current`; it never blocks the task. Skip it in a non-interactive or scripted run.

Pick the route first:

| Request | Route |
| --- | --- |
| A Dex product, application, or business process, end to end | **Product route**: read [product-route.md](references/product-route.md) |
| Learn, install, set up, or understand Dex, with no concrete process yet | [Getting started](references/getting-started.md) |
| Implement, debug, test, or operate code that uses the Dex SDK | **SDK-only route**: skip product-route.md; keep the application's language and structure |
| Add or change an official Connector, operation, Trigger, or UI unit | [Connector Contributor](../dex-connector-contributor/SKILL.md) |

- A request from the `dex-sdk` skill takes the SDK-only route.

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

Each primitive's rules are in its reference, linked in [Mental model](#mental-model); read the reference of each primitive before writing code that uses it. These hold for every Flow.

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
- Canceling a Step keeps what its earlier methods committed, such as WaitFor's writes; for consumed messages see [Conditions](references/core/channel.md#conditions-and-channel-messages).

### Easy to miss

- Only Conditions wake a waiting Step: an Attribute write does not. A change that must interrupt a wait publishes to a Channel that the Wait includes.
- An inactivity window that each event restarts re-declares the full-duration Timer on every loop and ends on HasTimerFired; the stored-deadline rule is only for a deadline fixed to a business time.
- A deadline that spans a polling loop or retries is its own Timer, such as the [deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog), not a clock check inside the polling Execute.
- Dex never closes a Flow because no Step is active; it runs until a timeout, a stop, a failure, or a closing decision.
- ForceCompleteIfChannelsEmpty checks the named Channels atomically at commit, counting returned messages and messages consumed by an unfinished Execute. If all are empty, the Flow completes; otherwise it starts the fallback Steps.
- A decision's writes commit even when it falls back: carry the closing intent into the fallback Steps, and write a final status only once the close is certain.
- Once a close is decided, RPCs that admit work check it under the same lock and refuse; otherwise accepted messages are dropped at close.
- Ordinary Attributes and Channel sizes load automatically. AttributeMap values and pending messages load only when the handler's options select them; reading one that is not loaded fails. A lock loads nothing. A pending-message read shows the snapshot, not the handler's own staged publishes and deletes.
- Select only the AttributeMap instances a method needs; loading the whole map defeats chunking. Keep the chunk being written under a fixed instance key, such as `current`, so a Step's options can select it; select a key known only at run time in the RPC invocation options or the movement's StepOptions. Page by a stable token, not a page number counted from the newest item.
- A Worker process can restart or be replaced at any time, and a later Step or RPC may run on another Worker. Only what Dex stores (Attributes, Channel messages, Timers, the Flow timeout) and external durable stores survive; Worker memory, a local sleep, and an in-process scheduler do not.
- Dex does not replay handler code. Each method start runs the code deployed now, found by Flow type, Step type, and RPC name, and reads state by Attribute and Channel name; a Step that already waits keeps the Conditions its WaitFor returned. After a rename, old-type Steps wait for a Worker that registers them, old RPC names fail, and renamed state reads empty. A run is not pinned to a Worker build; a run that must keep earlier business behavior stores a behavior version, and the code defines what an absent version means.
- Decide what already happened from Attributes, never from Flow history: record a side effect's progress in an Attribute when it happens. History is pruned and is for diagnosis.
- By default a failing method retries with backoff for up to 4 hours in total.
- A returned error is retried until the retry budget runs out, even a confirmed permanent one; no error type stops retrying. A result the Server rejects for a limit fails the attempt without retry.

## Must

**Make each external effect safe to repeat.** Every Step method and timeout handler may run more than once, and an old attempt can still be calling a provider when its retry starts. An RPC handler runs again when its caller calls again, which an unknown outcome often forces. Unless repeating the effect, even late after other work, leaves the same business result, key it by an ID that stays the same across these runs ([IDs across repeats](references/core/step.md#ids-across-repeats)) and that the receiver deduplicates, or reconcile the applied effects against the intended result, undoing duplicates and late writes from overlapping attempts.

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
| A caller must learn whether its reply made the deadline | [Close a reply window](references/core/patterns/control-structures.md#close-a-reply-window-with-an-attribute-lock) (tricky, must read) | Reply RPCs and the deciding Execute share one lock and close the same window. |
| One event outranks another | [Arbitrate by business priority](references/core/patterns/control-structures.md#arbitrate-by-business-priority) | Execute applies the priority rule; do not rely on AnyOf order. |
| Act after inactivity, or take replies until a resolution or idle | [Idle Timer](references/core/patterns/polling-and-timers.md#idle-timer), [with Resolution](references/core/patterns/polling-and-timers.md#idle-timer-with-resolution) | AnyOf activity Channel and idle Timer; activity loops back for a fresh Timer. |
| Bursts of events per entity, handled in order | [Drain an external Channel](references/core/patterns/channels-and-updates.md#drain-an-external-channel) (tricky, must read) | One Flow ID per entity, Allow if no running; RPCs publish; close with ForceCompleteIfChannelsEmpty. |
| A collection with no small bound | [Sequentially chunked AttributeMap](references/core/patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) (tricky, must read) | Append to the current chunk; read one page; delete old chunks. |
| Keyed records with direct lookup, or a hot counter | [Hash-partitioned AttributeMap](references/core/patterns/flow-shapes-and-state.md#hash-partitioned-attributemap) | A stable key hash picks one of a fixed number of instances; lock and load only it. |
| Wait for an external system to become ready | [Polling](references/core/patterns/polling-and-timers.md#polling) (tricky, must read) | WaitFor Timer loop with one provider call per Execute, or one long-running Execute with heartbeats. A time limit on the whole poll is a separate deadline watchdog, never a poll count or a clock check in the loop. |
| Work at a deadline that spans retrying work | [Deadline watchdog](references/core/patterns/polling-and-timers.md#deadline-watchdog) (tricky, must read) | The work is a Join branch; a join Step waits on its result or the deadline Timer. |
| Recurring work, or reminders until opt-out | [Cron schedule](references/core/patterns/polling-and-timers.md#cron-schedule), [Reminder](references/core/patterns/polling-and-timers.md#reminder) | Timer loop; Reminder races the Timer with the opt-out Channel, then rearms. |
| A failure a person must resolve | [Manual recovery](references/core/patterns/failure-handling.md#manual-recovery) | Failure route to a Step waiting on retry and skip Channels. |
| Undo earlier Steps after a failure | [Execute failure recovery](references/core/patterns/failure-handling.md#execute-failure-recovery) | Failure route compensates each attempted effect by its original reference. |
| Keep retrying a call for up to a time | [Time bounds](references/core/step.md#time-bounds) | Retry total duration plus an Execute failure route. |
| A fixed deadline for the whole process | [Graceful timeout](references/core/patterns/failure-handling.md#graceful-timeout) | Flow timeout; Handler only to record an outcome or clean up. |
| Independent branches, then a join | [Parallel Steps](references/core/patterns/parallel.md#parallel-steps) | GoToMany; a Join waits for all, the first, or n. |
| Branches take turns on shared multi-Step work | [Critical section](references/core/patterns/control-structures.md#critical-section) | A handoff Step takes the only token; every exit returns it. |
| A multi-step mutation started from an API | [Own downstream starts durably](references/core/flow.md#own-downstream-starts-durably) | The API starts one Flow; its Steps start the rest with stable IDs. |
| Child jobs with their own number | [Top-level child Flows](references/core/flow.md#child-jobs-with-their-own-identity) (tricky, must read) | A Step starts each child with a stable Flow ID and Request ID; the parent reads the run status. |
| At most N jobs per owner, with a bounded queue | [Long-lived parent](references/core/patterns/parallel.md#long-lived-parent), [Back pressure](references/core/patterns/parallel.md#back-pressure) (tricky, must read) | One Flow per owner; N worker Steps take requests from a shared Channel. |
| Pause, stop, or resize running work | [Control Long-Running Work](references/core/patterns/channels-and-updates.md#control-long-running-work) | RPCs write control Attributes each new Execute reads; publish to interrupt a wait. |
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
- Copy API shapes from the installed SDK's doc comments and the runnable [examples](https://github.com/superdurable/dex/tree/main/examples/), never from memory; examples track `main`, so check them against the installed SDK.
- If you cannot verify an exact API for the installed version, stop at the version-independent Flow model and ask to inspect the installed package. Never invent a Dex API.
## Stay at the application boundary

- Inside a handler, usually change its own Flow through the handler Context ([what a Client call does](#commits-and-isolation)).
- Diagnose read-only. Do not stop, time travel, publish, invoke, delete, edit, or otherwise mutate a Flow unless the user authorizes it.

## Load references

1. Read the language entry file for the project: [Go](references/go/go.md), [Python](references/python/python.md), [Java](references/java/java.md), [TypeScript](references/typescript/typescript.md), or [Rust](references/rust/rust.md). Load only that language.
2. When a Client call can fail, repeat, or return an unknown outcome, read [error handling](references/core/error-handling.md) and the language's error handling file.
3. For a write followed by a read or a completion check, read [read-after-write](references/core/client.md#read-after-write).
4. Before changing the code of an application that has open Flows, read [Versioning Flow code](references/core/application.md#versioning-flow-code): each run stores its behavior version at start, and Workers handle old and new.
5. For other topics, open the core reference linked in [Mental model](#mental-model), or:

| Task | Core reference |
| --- | --- |
| Large values, BlobCache, whether to add a database, sensitive data and payload encryption | [data-handling.md](references/core/data-handling.md) |
| FDG annotations, Summary and Display, Start forms, Actions | [FDG authoring](references/fdg-authoring.md) |
| Diagnose a stuck or failing Flow; time travel, clone fork | [diagnosis-and-recovery.md](references/core/diagnosis-and-recovery.md) |