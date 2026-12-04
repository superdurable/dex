# Design patterns

A pattern combines several [facts](../../SKILL.md#facts) for a common business shape, named in its `Derived from:` line.

Before building a workaround, check whether a Dex primitive covers the need, such as canceling Steps, chunked or hash-partitioned AttributeMaps, Attribute locks, durable Timers, Channels with atomic complete-if-empty, or SubFlows.

Skeletons in the pattern files are language-neutral pseudocode. `A.waitFor` and `A.execute` are the two methods of Step `A`.

## Suggestions

Defaults a design may leave when the business differs.

- **Provider writes run in Execute**, where retries and failure routes apply; Dex Web shows WaitFor as the wait.
- **One domain-named Step type per kind of work**, such as `ReserveStock`. A per-execution option override, such as a per-provider timeout, needs no extra Step type.
- **The Flow owns decisions and status.** Callers pass business facts; Steps compute decisions and status. See [client.md](client.md#the-flow-owns-decisions-and-status).
- **Flow boundaries.** Keep parts that call each other on every operation in one Flow; split for a different owner or lifecycle. See [flow.md](flow.md).
- **"Not ready yet" loops with GoTo**, not a retry.
- **Inject the Client and services through the Flow constructor**, not a module global set later.
- **Pass cancellation into each call**, or give it its own timeout; a call that ignores it keeps its Worker slot after Dex ends the attempt.

## Runnable examples

Most patterns have a runnable example in each SDK; a section says when its example is partial, simplified, or missing:

| Language | Pattern root | Folder naming |
| --- | --- | --- |
| Go | [examples/go/patterns](https://github.com/superdurable/dex/tree/main/examples/go/patterns) | kebab-case |
| Python | [examples/python/dex_examples/patterns](https://github.com/superdurable/dex/tree/main/examples/python/dex_examples/patterns) | kebab-case |
| TypeScript | [examples/typescript/src/patterns](https://github.com/superdurable/dex/tree/main/examples/typescript/src/patterns) | kebab-case |
| Java | [examples/java/src/main/java/io/superdurable/dex/patterns](https://github.com/superdurable/dex/tree/main/examples/java/src/main/java/io/superdurable/dex/patterns) | lowercase, no separators |
| Rust | [examples/rust/src/patterns](https://github.com/superdurable/dex/tree/main/examples/rust/src/patterns) | snake_case |

Each section names its Go folder. The other languages use the same folder name in their own style. A few patterns live under `primitives/` or `products/`; the section says so. In Rust, Decision with Deadline (Deferred choice), Critical section, and Cancel with child Flows live under [examples/rust/src/control_patterns](https://github.com/superdurable/dex/tree/main/examples/rust/src/control_patterns).

## Choose a pattern

### Common needs

| Business need | Pattern | Shape |
| --- | --- | --- |
| A decision with a deadline or escalation | [Decision with Deadline](patterns/control-structures.md#decision-with-deadline) | One Step: AnyOf decision Channels and a Timer; Execute routes on which fired. |
| A caller must learn whether its reply made the deadline | [Close a reply window](patterns/control-structures.md#close-a-reply-window-with-an-attribute-lock) (tricky, must read) | Reply RPCs and the deciding Execute share one lock and close the same window. |
| One event outranks another | [Arbitrate by business priority](patterns/control-structures.md#arbitrate-by-business-priority) | Execute applies the priority rule; do not rely on AnyOf order. |
| Act after inactivity, or take replies until a resolution or idle | [Idle Timer](patterns/polling-and-timers.md#idle-timer), [with Resolution](patterns/polling-and-timers.md#idle-timer-with-resolution) | AnyOf activity Channel and idle Timer; activity loops back for a fresh Timer. |
| Bursts of events per entity, handled in order | [Drain an external Channel](patterns/channels-and-updates.md#drain-an-external-channel) (tricky, must read) | One Flow ID per entity, Allow if no running; RPCs publish; close with ForceCompleteIfChannelsEmpty. |
| A collection with no small bound | [Sequentially chunked AttributeMap](patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) (tricky, must read) | Append to the current chunk; read one page; delete old chunks. |
| Keyed records with direct lookup, or a hot counter | [Hash-partitioned AttributeMap](patterns/flow-shapes-and-state.md#hash-partitioned-attributemap) | A stable key hash picks one of a fixed number of instances; lock and load only it. |
| Wait for an external system to become ready | [Polling](patterns/polling-and-timers.md#polling) (tricky, must read) | WaitFor Timer loop with one provider call per Execute, or one long-running Execute with heartbeats. A time limit on the whole poll is a separate deadline watchdog, never a poll count or a clock check in the loop. |
| Work at a deadline that spans retrying work | [Deadline watchdog](patterns/polling-and-timers.md#deadline-watchdog) (tricky, must read) | The work is a Join branch; a join Step waits on its result or the deadline Timer. |
| Recurring work, or reminders until opt-out | [Cron schedule](patterns/polling-and-timers.md#cron-schedule), [Reminder](patterns/polling-and-timers.md#reminder) | Timer loop; Reminder races the Timer with the opt-out Channel, then rearms. |
| A failure a person must resolve | [Manual recovery](patterns/failure-handling.md#manual-recovery) | Failure route to a Step waiting on retry and skip Channels. |
| Undo earlier Steps after a failure | [Execute failure recovery](patterns/failure-handling.md#execute-failure-recovery) | Failure route compensates each attempted effect by its original reference. |
| Keep retrying a call for up to a time | [Time bounds](step.md#time-bounds) | Retry total duration plus an Execute failure route. |
| A fixed deadline for the whole process | [Graceful timeout](patterns/failure-handling.md#graceful-timeout) | Flow timeout; Handler only to record an outcome or clean up. |
| Independent branches, then a join | [Parallel Steps](patterns/parallel.md#parallel-steps) | GoToMany; a Join waits for all, the first, or n. |
| Branches take turns on shared multi-Step work | [Critical section](patterns/control-structures.md#critical-section) | A handoff Step takes the only token; every exit returns it. |
| A multi-step mutation started from an API | [Own downstream starts durably](flow.md#own-downstream-starts-durably) | The API starts one Flow; its Steps start the rest with stable IDs. |
| Child jobs with their own number | [Top-level child Flows](flow.md#child-jobs-with-their-own-identity) (tricky, must read) | A Step starts each child with a stable Flow ID and Request ID; the parent reads the run status. |
| At most N jobs per owner, with a bounded queue | [Long-lived parent](patterns/parallel.md#long-lived-parent), [Back pressure](patterns/parallel.md#back-pressure) (tricky, must read) | One Flow per owner; N worker Steps take requests from a shared Channel. |
| Pause, stop, or resize running work | [Control Long-Running Work](patterns/channels-and-updates.md#control-long-running-work) | RPCs write control Attributes each new Execute reads; publish to interrupt a wait. |
| Interrupt one turn of a conversation or job | [Stop a turn](patterns/ai-agents.md#stop-a-turn-with-canceling-steps) | A stop RPC records the stop, cancels the turn's Step, and starts a reconcile Step. |

### More needs

| Requirement | Pattern |
| --- | --- |
| Define and version workflows as data at runtime using a shared set of actions and external conditions | [Workflow DSL](patterns/flow-shapes-and-state.md#workflow-dsl) |
| Start one business operation from an API | [Root Flow admission](patterns/flow-shapes-and-state.md#root-flow-admission) |
| Run known, distinct branches in parallel | [Static parallel Steps](patterns/parallel.md#static-parallel-steps) |
| Run one Step per input item | [Dynamic parallel Steps](patterns/parallel.md#dynamic-parallel-steps) |
| Proceed only after every branch finishes | [Await parallel Steps](patterns/parallel.md#await-parallel-steps) |
| Proceed after the first branch or n of m branches, optionally in rounds | [Partial join and reset](patterns/parallel.md#partial-join-and-reset) |
| Keep the first result, cancel the rest | [First-win parallel Steps](patterns/parallel.md#first-win-parallel-steps) |
| Child Flow runs that need their own lifecycle, history, or retries, or a very large fan-out | [Parallel SubFlows](patterns/parallel.md#parallel-subflows) |
| Recover when WaitFor fails | [WaitFor failure recovery](patterns/failure-handling.md#waitfor-failure-recovery) |
| Stop retrying a provider error confirmed permanent | [Fail fast on permanent errors](patterns/failure-handling.md#fail-fast-on-permanent-errors) |
| Finish only after internal producers' messages are handled | [Drain internal Channels](patterns/channels-and-updates.md#drain-internal-channels) |
| Stop child Flows when the case is canceled | [Cancel with child Flows](patterns/control-structures.md#cancel-with-child-flows) |
| Map a control structure to its Dex recipe | [Control structures](patterns/control-structures.md#control-structures) |
| Return to the caller at a durable milestone | [Responsive update](patterns/channels-and-updates.md#responsive-update) |
| One long-lived Flow per business entity, optionally queried with SQL | [Entity Flow with Attribute Sync](patterns/flow-shapes-and-state.md#entity-flow-with-attribute-sync) |
| Durable AI agent | [Durable AI agents](patterns/ai-agents.md#durable-ai-agents) |
