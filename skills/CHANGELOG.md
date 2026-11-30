# Changelog

Release notes for Dex Skills 1.0.0 and later. The notes for 0.1.0 through
0.69.2 are archived in [CHANGELOG-0.x.md](CHANGELOG-0.x.md).

## 1.3.0 - 2026-11-30

- **dex-sdk**: the **core/application.md** reference states that a Worker is adaptive by default, and that setting the floor equal to the slot count makes it fixed.
- **dex-app-builder** is backend-first: discovery asks once whether the user wants their own UI, Dex Web, or both, and whether to use a released Connector. Dex Web is no longer the default, and a custom UI needs no recorded Dex Web gap.
- **dex-app-builder** builds the backend in Go, Python, TypeScript, Java, or Rust. Stage 0 keeps an existing application's language, uses the language the user names, and otherwise uses TypeScript.
- **dex-app-builder** FDG authoring is language-neutral: use only the `dex:` directives and options that the Flow visualization reference lists for the application's language, and never invent syntax.
- **dex-app-builder** uses the Connector packages the catalog lists for the application's language, and ports n8n nodes to pure functions with tests in that language.
- **dex-sdk** language references apply the same directive rule for Python, TypeScript, Java, and Rust.
- **dex-app-builder** has a getting-started route for requests to learn, set up, or understand Dex: explain the core model, install `dexcli`, start `dexcli dev`, then start from an example or the user's own process. **dex-sdk** routes these requests to it.
- **dex-app-builder** links the version check directly and reads the lifecycle hook status before its fallback.
- **dex-sdk** and **dex-app-builder** add a business-shape-to-pattern table that names the matching design pattern with its one-line rule. **dex-app-builder** loads Dex SDK before any Flow code.
- **dex-sdk** and **dex-app-builder** list the rules agents most often miss: no wall clock in business logic, WaitFor, or RPC handlers; one waiting Step that races a decision's Channels and Timer; real durations in tests; Flow-owned decisions and status.
- The same list adds: Channel-routed frequent concurrent appenders, one consumer contract per Channel, and bounded growing collections in a chunked AttributeMap.
- **dex-sdk** Client guidance states that the caller supplies business facts and the Flow owns the decisions and status of its process, including a rule-dependent initial status.
- **dex-sdk** Sequentially chunked AttributeMap can keep a retention window: archive the full chunk, delete expired chunks by key, and record the oldest retained token in one commit. A pruned token returns page not found.
- **dex-sdk** Sequentially chunked AttributeMap: an append loads only the current chunk instance, in an RPC or in the Step that consumes a Channel. Frequent concurrent appenders go through a Channel.
- **dex-app-builder** FDG authoring and both self-checks require analyzer-visible decisions from Execute, targets the analyzer can resolve, composed rather than subclassed Steps, and a clean `dexcli visualize` run in every language.
- **dex-app-builder** view RPC requirements follow the language's FDG profile. **dex-sdk** CLI guidance runs `dexcli visualize` for every language and points to the Flow visualization reference for language support.
- **dex-app-builder** Managed Dex App guidance says which stacks are managed and offers TypeScript, Go, or a locally run application otherwise.
- **dex-sdk** and **dex-app-builder** point to the docs site's Markdown exports and their language variants.
- Skills link examples that show a mechanism, not product examples under `examples/*/products/`. The five product-example links now point to a pattern skeleton or a Connector example, or are removed.
- **dex-sdk** and **dex-app-builder** model a child job with its own business identity as a top-level child Flow: a Step starts it with a stable Flow ID and Request ID, and the parent receives its result durably. A routing row points to it.
- A top-level child commits its outcome in one SYNC Step and reports in the next with a stable Request ID; the parent keeps one record per child, with the outcome and terminal status as separate fields.
- StopFlow starts no new handlers in a child, so the parent reconciles every child it stops: DescribeFlow first, then the outcome Attribute; only a typed missing-run result goes to the business policy. Late reports fill the same record.
- If the attempt reaches its heartbeat deadline without a heartbeat or a Dex Stream write, Dex times out the attempt; raising only the method timeout keeps that deadline. A Step with such a silent call sets its heartbeat timeout and an explicit retry total duration.
- **Graceful timeout**: active Steps keep running while the timeout handler runs; when it commits ForceComplete or ForceFail, Dex starts closing the Flow, possibly after the deadline.
- **Cancel with child Flows** and Channel guidance: once the decision is final, do not drain the cancel Channel, so a late cancel cannot override it.
- **Inbound event loop** skeletons close with ForceCompleteIfChannelsEmpty on the reply Channel, also check resolutions on an inactivity close, and reject an empty resolution reason.
- **Drain an external Channel**: one Flow ID per entity; the RPC only publishes. The controller starts first with a per-message Request ID and publishes only to a run another start owns, also with a per-message Request ID where the released SDK supports it.
- Patterns that need confirmed handling record each message's business ID in the consuming Step's commit; the caller reads that record. The close-window detail lives in the Developer reference.
- A provider-confirmed permanent rejection routes to the failure Step from Execute; ForceFail only when the whole Flow must end at once. A fake rejection verifies that branch; a direct test verifies the recovery Step; Dex's retry scheduling is not re-tested.
- Java and Rust references show the **dex:group** and **dex:explanation** directives. Every WaitFor return path resolves to a Wait factory the analyzer can read.
- First-win losers and cancelled Partial join branches pass the cancellation signal to calls that accept it, or use short timeouts and check it, and release a reservation through an expiring lease or a durable compensation branch.
- **Long-lived parent** closes its intake: each worker returns the request it took once the intake is closed, and idle workers end through the graceful completion Condition or a wake message.
- **Short-lived parent** opens its intake only after the start batch is queued, so an empty batch completes at once; its buffer limit is soft, and a hard limit needs atomic admission.
- Polling guidance no longer restates default values.
- Fixed kinds of work use distinct domain-named Step types, never one Step type with a kind field. Skeletons use domain Step names, and the Go, Java, and Rust checklists require them.
- Every result or status a user must see has a durable read path: a result Attribute or the Flow's completion output.
- **Durable AI agents**: when using the dex-agents packages, check their message retention and paging defaults against the history the product needs.
- Concurrent read-modify-write requests through RPCs must serialize changes to the same value or shared invariant, by default in a short locking RPC. A caller refused after its lock wait or by a full queue retries or gets a "try again" answer. Independent values can use different locks.
- When callers can neither retry nor take a refusal, or the change cannot stay short, RPCs publish to a Channel that one Step applies, and the Flow closes with ForceCompleteIfChannelsEmpty.
- Rename **Stop Long-Running Work** to **Control Long-Running Work**. The pattern now shows how a loop reads control Attributes before each batch and when to queue per-item commands through a Channel.
- **dex-app-builder**: the **managed-dex-app.md** reference adds Alternative settings. When an application needs one of several sets of environment variables, such as a model API key or a bring-your-own endpoint, it declares them with **application.requiredOneOf** instead of marking every alternative required or none of them.
- Split Polling into two shapes. Polling with WaitFor Timer waits for a Timer in WaitFor, checks once in Execute, and returns GoTo to the same Step while the work is not ready. Polling with long-running Step heartbeat keeps the single-Execute loop.
- Allow again a WaitFor Timer loop that polls an external system.
- State the trade-off: the Timer shape records every round in the Flow's history, so each round is visible and Time Travel can move the run back to a round, but it is somewhat heavier. The heartbeat shape is lighter.
- Add a choice table. Between rounds the Timer shape waits durably and holds no Worker task slot. Link the Developer reference for exact failover rules.
- Add the Timer-shape rules: "not ready" is a GoTo, never an error; a round limit bounds the number of checks, not elapsed time; keep the Step input small; call the provider only in Execute; tests skip the Timer with SkipTimer.
- Keep forbidding retry policy, backoff, or RetryAfter as the polling loop, and a new Flow per page.
- Correct the heartbeat shape: each attempt lasts at most its timeout, and the retry budget only decides whether another attempt starts. Honor SDK cancellation at provider calls or other cancellation-aware boundaries. A checkpoint reduces, but does not prevent, repeated progress messages.
- Link the new WaitFor Timer polling examples in Go, Python, TypeScript, Java, and Rust.
- **dex-app-builder** now holds every Dex rule once, including the Core and language references. It routes each request first: product work takes the stage workflow; SDK-only work skips discovery and goes straight to the Flow and SDK rules.
- **Migration**: **dex-sdk** is now a transition skill for explicit invocation only. Invoking it by name still works and loads **dex-app-builder** on its SDK-only route. A later release removes it. Update all three skills together as before.
- **dex-connector-contributor** loads the Core and Go guidance from **dex-app-builder**. The skill-local version file moved to **dex-app-builder/VERSION**.
- Deadlines use durable Timers, not clock comparisons. Idempotency keys and business IDs never derive from the current time; reading the time to record a timestamp is fine.
- A waiting Step checks which Condition fired. When a Timer and a Channel are ready at once, the Timer wins and the message stays queued; Channels rank by declaration order.
- Each Channel has at most one active consumer at a time; different Step types may consume it in different phases. The Flow owning decisions and status is now design guidance, not a hard rule.
- Growing collections bound their total by chunk count or age, archiving first when the business must keep old records. Size limits are linked in the Server configuration reference.
- A parent reconciles a stopped or late child only when its result or a follow-up action depends on how that child ended; otherwise it stops the child and moves on.
- Pattern renames: **Decision with Deadline** (was Deferred choice), **Idle Timer** (was Inactivity tracker), and **Idle Timer with Resolution** (was Inbound event loop). The three Timer patterns route on the winning Condition.
- Pattern renames: **Entity Flow with Attribute Sync** (was Entity store) and **Stop Long-Running Work** (was Interruptible execution), which names the built-in ways to stop work.
- Prefer calls that can fail in Execute. A permanent provider error routes from Execute to a failure-handling Step or ForceFail, never into Step retry; WaitFor passes one to Execute through a Step execution local value.
- The hash-partitioned AttributeMap keeps its partition count in one named constant marked as persisted layout.
- Never race external calls or branches inside one Execute with in-process concurrency; use GoToMany with a sibling cancel or a Join. A whole-Flow deadline uses the Flow timeout; a ready Timer beats a queued cancel.
- Java, Python, Go, and Rust references treat not-found, not-active, and closing from StopFlow as already stopped. An agent turn's Stop writes a canceled result for every call without one.
- Compensation after exhausted retries starts with the failed Step itself, because it may still have taken effect. Testing guidance skips the Flow timeout instead of shortening it.
- Links from the skills to the **examples** in the Dex repository now point at the Dex commit the release was synced from, instead of `main`, so the example code always matches the skill text of that release.
- The product handoff and the SDK testing guidance ask the user before handoff whether they want to try two optional checks: the `dexcli visualize` lock warnings and a `dexcli dev` test run that drops finished Step and RPC results.
- New payload encryption rules: enable it for data the server must not read; every Worker and Client shares one codec and keys; Attributes the server compares stay plaintext; IDs and names are never encrypted, so they hold no sensitive data.
- **dex-app-builder** no longer converts exported workflows such as n8n JSON; the Import stage, its references, and its scripts are removed.
- **dex-app-builder** drops "the Timer wins when ready at once" as a rule: a queued message wins at once, otherwise the first event to commit.
- **dex-app-builder** adds a pattern that closes a reply window with an Attribute lock. The first reply closes it, every later reply is told the window closed, and the locked Execute gets a short retry budget.
- **dex-app-builder**: **core/flow.md** reads, waits for, and stops a claimed child run by its run ID. It removes the describe-before-and-after check and the child stop RPC used to compare run IDs.
- **core/client.md** explains how a run ID selects one retained run. A targeted stop never affects a newer run; a not-found result means the tracked run already stopped.
- A transactional or locking RPC answers a repeated request ID with its recorded reply, including a refusal. A business retry after a refusal is a new logical call with a new request ID. The back-pressure submit Step relies on the SDK default of a new request ID per retry.
- List queued messages per Channel among the Server limits. A long-lived parent's waiting list in one Channel must fit that limit; a longer waiting list is split across Channels.
- A reply RPC may record the admitted reply as the outcome under the reply-window lock. Execute still checks which Condition fired and never infers the Timer from an open window or an unset outcome.
- "Keep trying for up to X" is the Step retry total duration plus an Execute failure route; the Step computes no deadline or budget guard of its own. Work that must happen at the deadline uses a deadline watchdog.
- Drop the caveats that the retry total duration never ends a running attempt and that a wait can end well after it; the StepOptions reference keeps the exact semantics.
- TypeScript: a Step that needs the Client gets a Client provider through its Flow constructor. Flow and Step modules never import the Client or a module-level getter for it.
- App Builder SKILL.md is facts first: seventeen fact groups state how each Dex mechanism behaves in each case and its defaults, from commits, locks, and RPCs to Timers, Flow timeout, starts, runs, SubFlows, Joins, Streams, Workers, and limits.
- New inline fact tables: the ID reuse policy by the latest run's state, the Request ID with and without ignore-already-started, and the SubFlow reuse policy. A retry with the same Request ID skips the reuse policy and returns the run only with ignore-already-started.
- The default limits table adds what happens when each limit is exceeded, plus the request IDs kept per run, concurrent waits per Flow, and child results per parent. The heartbeat timeout, retry total duration, and RPC timeout defaults are stated inline.
- Corrected facts: WaitFor may write Attributes and publish or delete messages; a Timer can fire late after an outage; a retry can run past the retry total duration, by about one method timeout or longer when it queues; AnyOf selection order applies only within one check.
- Several interchangeable one-message waiters may share a Channel, such as a worker pool; Dex offers messages in the order the waits started, and a wait for more messages than are queued can starve.
- Must rules name when they apply and their business exceptions. Repeated external effects must leave the intended result even after a late attempt. Without receiver deduplication, reconciliation also undoes duplicates and late writes.
- Former Musts now state Dex behavior directly. Workers can be replaced, commits are atomic without isolation, and open runs use deployed code by Step type, RPC name, and stored data.
- Rules that follow from one or two facts are removed. Former Prefer items, provider writes and polling outside WaitFor, and generic index slots become suggestions. Start first is replaced by the fact that StartFlow decides repeats atomically per Flow ID.
- Each pattern names the facts it derives from and states its conditions: manual recovery claims a failure under a lock only when needed, a critical section returns the token on exits that keep the Flow running, and a child Flow timeout applies when its limit is fixed at start.
- A hard cutoff compares the clock with the stored deadline under the lock. Back pressure loops while the parent is full, preserving the retry budget.
- The product workflow and product constraints move from SKILL.md to references/product-route.md, which the product route reads before Stage 0. One backend language and the default store become conditional choices.
- core/patterns.md becomes an index; each pattern family lives in its own file under core/patterns/, so an agent opens only the family it needs.
- New facts: RPC request ID replay by RPC kind, Flow close waiting for admitted RPCs and Attribute Store writes, ForceCompleteIfChannelsEmpty, Join reporting and partial joins, durability, retention and start deduplication, search lag, and index capacity.
- Removed general advice that is not Dex-specific: browser permission checks, repository conduct, file-reading tips, and test harness recipes. General model and tool guidance moves from the AI agent pattern to the agents Developer reference.
- Corrected facts: a hard-delete value becomes readable only when its method commits and belongs to one run; StopFlow can also complete gracefully or force-complete; a lock conflict is never retried for the caller; a timeout handler's GoTo leaves no Flow timeout.
- New facts: history never limits a run, Channel Condition kinds, a new run inherits no state, time travel, heartbeat checkpoints, Server restarts interrupting attempts, the already-started error without a Run ID, and RPC and timeout handler loads.
- Corrected facts: a canceled attempt can finish its call after compensation starts; all RPC names share one request ID window; canceling a Step releases its locks; time travel is a Client operation; an RPC Context has no first-attempt time; an Attribute write wakes no Step.
- New pattern rows for changing Flow code with open runs and for interrupting one turn. Pattern rows state the facts that connect at hand-offs, such as a reply that commits after a Timer won but before the deciding Execute takes its lock.
- New Time travel and IDs across repeats facts: what is restored and reapplied, Wait Timers keep their fire times, hard-delete values and request IDs stay current, and a Step execution ID created after the point can name other work, so keys come from business data.
- New pending close facts: which requests fail with FLOW_CLOSING, which RPCs commit without their Step starts, and that a requested graceful completion is not a pending close and never checks Channels.
- Corrected facts: WaitFor's failure policy can proceed to Execute; skipping the Flow timeout fires it; only unknown Step types and undelivered tasks return without a retry; locks are released when the result commits; Dex never retries an RPC.
- A parent tracks a started or claimed child's outcome by Run ID until closed or missing. Exceptions cover a successful cancel, fail, or terminate by Run ID and a Flow ID that identifies a single run throughout tracking. A child report alone cannot establish its terminal status.
- A method leaves retry budgets to Dex and sizes each call timeout to the call and method. Work due during retries needs an independent Timer or a Handler-policy Flow timeout. Execute handles business cutoffs and confirmed permanent errors as normal decisions.
- Keep external calls out of Steps and timeout handlers that hold an RPC lock. Decide under the lock and call in an unlocked Step, unless callers can wait for the lock, accept a busy answer, or cannot call the RPC then.
- Use a Flow timeout for an end fixed at start. Fail and Cancel close without a Worker. A Timer Execute and a Handler for cleanup or an outcome need one. Exceptions cover moving or partial deadlines and businesses that can wait for a Worker to close the Flow.
- New Must: branches that need their own recovery are Steps or child Flows, not tasks inside one Execute, because a retry reruns the whole method and no call's result is durable until it commits.
- New fact: a closed run can be time traveled, so a terminal status read earlier can change.
- The deadline watchdog cannot be replaced by a round count or a Worker clock.
- Corrected: a shorter timeout handler retry budget does not bound when closing begins, so a design names who rejects or reconciles late effects. A retry total duration shorter than the Flow timeout does not guarantee that the failure route runs first; the margin also covers the recovery Step.
- The Channel Condition table describes each Condition without language-specific names.
- Patterns name the specific Must they rely on, and the reply-window variant of the idle conversation pattern handles lock conflicts.
- Rust: pass a cancellation check into a call that can poll it, so a canceled branch ends its open request.
- Ranked events need an explicit arbitration boundary: Channel order ranks only events queued at evaluation; to rank every admitted event, RPCs append candidates to AttributeMaps keyed by round ID under that round's locks, and an arbitration Step closes the round and picks the winner.
- Locks cover short commits only: no Execute lock on a Step that makes a slow external call, polls, sleeps, or waits long.
- Every external call has its own timeout; the heartbeat timeout covers the longest silent interval with a margin. The code check adds these items and splits the deadline item into separate checks.
- Complete all requested deliverables; pause only the part that needs a missing fact, access, approval, decision, or API. Record routine decisions and keep required approvals.
- SKILL.md adds pattern rows for a bounded concurrency pool and for controlling long-running work, and rules for child Flows that end without reporting, start dedup with a stable Request ID, the partition count constant, and Client use inside a Step.
- The Polling row now forbids polling the provider in WaitFor, consistent with the read-only, time-bounded WaitFor call rule.
- A deadline measured from an event is a Timer started when the event is handled, never a remaining time derived from a stored timestamp.
- Once the decision's snapshot or a closed window fixes the candidates, no clock or Timer grace window waits for later events. The reply RPC publishes the reply and closes the window in one locked commit. The waiting Step's Execute decides the outcome.
- A client timeout on a blocking call that cannot observe cancellation is now a recommendation. The method or heartbeat timeout still ends the attempt, and Dex schedules later attempts by the retry policy.
- A child Flow reopened by its business number keeps it as the Flow ID. A reopen is a new start request with a new Request ID, under a reuse policy that allows the needed closed state and rejects an active run. The parent trusts only its claimed run ID.
- A rejected child admission is its own state, never ended or failed.
- The lock rule states the decision-commit deadline first: the stop RPC and the deciding Step share the lock, and the next, unlocked Step calls the external system. The no-lock grace variant is a separate, shorter rule.
- Split the child-job rule in App Builder into identity and start, the already-started error, and ending and reconcile. A rejected admission is its own state, never ended or failed, and every report lists it as rejected.
- Tying a child's reads, reports, and stops to the claimed run ID is now a business decision: it is needed when a child number can be reopened while the parent waits; with one run per number, the Flow ID is enough.
- The Timer rule keeps its core and points to the deadline watchdog, now a full pattern in Polling with WaitFor Timer. A Timer duration computed from a stored deadline is no longer banned.
- A per-call timeout is now a recommendation: pass the cancellation signal into calls, and give only a call that cannot observe cancellation its own timeout. A call that can stay silent past the heartbeat timeout still needs a higher heartbeat timeout or heartbeats.
- The lock rule now asks whether an RPC takes the lock: under such a lock, decide and commit, then call external systems or other Flows in the next, unlocked Step. A lock that only Steps share may cover an external call. When a repeat is acceptable, no lock is needed.
- A business priority such as "wins at the same moment" is kept, never dropped: the design states whether it means server commit order under a reply window or the events present when the wait is evaluated.
- The SubFlow gate is replaced: prefer parallel Steps, and use a SubFlow when the child needs its own lifecycle, history, or retries, or one fan-out is very large. User confirmation and the 200-Step threshold are gone.
- Tests are written only when the user asks or the project has tests. Test scenarios no longer re-test Dex behavior such as retries, heartbeat timeouts, Worker registration, or read-after-write.
- The code check is a short, optional list of correctness items; the handoff lists only unmet items. StepOptions, retry total duration, and the design record are needed only where the defaults do not fit.
- Edge-case rules are now recommendations: retries as a polling loop, in-process concurrency for idempotent reads, clock checks that validate requests, configurable test durations, naming, slot counts, and Stream layout.
- A child start that hits another request's run records a rejected admission unless the stored business identity matches, when other entry points can start that Flow ID. A child's deadline is its Flow timeout with a reporting timeout handler, never a Timer Step.
- Version-specific details of Attribute Store sync, hard-delete Attributes, BlobCache setup, and clone fork now live only in the Developer reference. A missing capability in a higher-level library is built with the Dex SDK instead of pausing the work.
- State that a deploy never changes the conditions of a Step that already waits, and show how to shorten such deadlines with the new duration plus `SkipTimer`, or change the wait by publishing to its Channel, before restarting the Step.
- State one WaitFor rule everywhere: WaitFor never mutates an external system but may make read-only, idempotent, time-bounded calls, such as reading a due date for a Timer. Provider mutations and Connector writes run in Execute. Add when to read a provider deadline in the previous Step instead.
- Add the Workflow DSL pattern for versioned workflow definitions that one interpreter Flow runs, with guidance on condition routing, action retries, and loop idempotency.

## 1.2.3 - 2026-11-18

- Document that a task slot is served by one stream in both fixed and adaptive Workers. Add the sizing rule: a fixed Worker holds a Server stream for every slot, while an adaptive Worker holds about its floor while idle, so choose adaptive for bursty, I/O-bound load.
- Add a Worker sizing checklist to the Application reference: set task slots explicitly, match slots to I/O-bound or CPU-bound work, scale on the oldest queued Step age, and split clusters past one node.

## 1.2.2 - 2026-11-17

- `dex-sdk` operator recovery explains **Clone Fork**: what the new Flow copies from the source point, that the source is only read, a table for choosing Time Travel, Clone Fork, or **StartFlow**, and anti-patterns such as a fork that shares the source's task queue.
- `dex-sdk` explains the **SubFlow reset policy** for Time Travel and Clone Fork: when to attach, restart, fail, or reject a restored or copied SubFlow wait, and why a running child cannot attach under Clone Fork.
- Correct the Worker dispatch rules in `dex-sdk`: each Worker serves one task queue, a Flow type name must be unique within one task queue rather than on a whole Server, and sticky routing never crosses task queues.
- Add the **graceful completion** Condition to `dex-sdk` `step.md`: it completes when the Flow has a graceful completion request, from a **GracefulComplete** decision or a Flow stop with graceful complete. **AnyOf** checks it after Timers, Channels, and SubFlows. Its result reports completed whenever a request exists, so **Execute** handles consumed messages first and returns **DeadEnd** only when there are none.
- Correct the Mutation resend rule in `dex-sdk` `connector.md`: a Connector operation that declares a bounded resend limit may resend within that limit when the outcome is unknown, reading the write back first when the provider supports it. It selects the uncertainty branch only when the outcome is still unknown. Such a Mutation stays a non-idempotent write, and application code never resends on its own.
- **dex-app-builder** asks early whether an application runs locally only or
  is a **Managed Dex App** that Dex Cloud imports from GitHub, and adds the
  **managed-dex-app.md** reference: start from the example repository,
  repository rules S1 to S8, strict YAML for **dex-app.yaml**, the checks,
  import, Live, and how to read a refused import.

## 1.2.1 - 2026-11-12

- Move release-specific UI details and edge-case semantics out of the Skills into the Developer reference, and keep one short rule with a link in each place. The Developer reference now holds Step cancellation, completion requests, and Flow outputs (new Step and Flow close page), Attribute lock order, Channel waiter order, Join edge cases, and SubFlow reuse by later parent runs and parent close.
- Shorten the Flow ID reuse policy, StartFlow retry dedupe, Flow closing request, canceled Step message, Channel delete, and SubFlow reuse policy rules in `dex-sdk`, and point to the existing reference pages.
- Remove Dex Web page layout, Experimental labels, Start Flow placement, routing details, local Connector connection details, and Flow Definition Graph replacement details from `dex-sdk` and `dex-app-builder`. The Dex Web and Server references hold them.

## 1.2.0 - 2026-11-11

- Dex Web reads Flow Definition Graphs from the Dex Server. A Worker publishes the graphs it is given when it starts, and `dexcli` publishes them from a script. The Server keeps one graph per Flow type, and a graph with a later generation time, recorded in the graph, replaces an older one, whatever the upload order. A definition directory for Dex Web is optional and wins for its Flow types. `dex-sdk` `web.md`, `application.md`, `server.md`, and `cli.md` describe the relation.
- Correct `dex-app-builder` packaging in `verification-handoff.md`: ship validated definitions with the Worker instead of requiring a Dex Web directory. Dex Web marks an invalid definition on its own and keeps the others working.

## 1.1.1 - 2026-11-11

- Add the SubFlow naming rule to `dex-sdk` `subflow.md`: a Step whose Step type contains `-` cannot start SubFlows, because the child Flow ID joins its parts with `-`.

## 1.1.0 - 2026-11-10

- Join parallel branches with the Join in `dex-sdk`. The Await parallel Steps skeleton in `patterns.md` and the Go, Python, and TypeScript pattern guidance now fork a Join, end each branch with endBranch, and wait forAllBranches, instead of counting Channel signals.
- Add the Partial join and reset pattern: the join waits forBranches or forFirstBranch, the next round's split Step resets the previous round with forRemainingBranches, and a cancelling join cancels its sibling branches.
- Add the Join rules: each branch reports exactly once per round on every exit path; a multi-Step branch passes the round token to its last Step; fork one Join at most once per Step method, while explicit-round-key forks may repeat with distinct keys and are what an RPC uses; reset every looping round whose other branches keep running, but never a cancelling join's round, whose canceled branches never report; branches of an RPC-forked round are siblings of every Step that RPC name started, so cancel them by Step type; a first-branch or n-branch wait on an empty round fails; a canceled branch never reports, so cancel the join with the branches or add a Timer; never publish to the Join's ChannelMap.
- `dex-app-builder` maps the n8n Merge node and fan-out to a Join instead of a Channel count.
- `channel.md`, `step.md`, the Java and Rust primitives tables, and `dex-app-builder` product discovery point joins to the Join, which is built on a ChannelMap.

## 1.0.13 - 2026-11-10

- Correct the ID reuse table in `dex-sdk` `flow.md`: allow-if-previous-failed starts a new run after a failed, canceled, or terminated run, not only a failed one.

## 1.0.12 - 2026-11-10

- Correct the start identity rule in `dex-sdk` `error-handling.md`: a StartFlow retry whose Request ID matches the latest run's start returns that run under every ID reuse policy and never starts a second run or terminates the first. A rejecting policy still keeps the original run the latest one.

## 1.0.11 - 2026-11-10

- Remove the internal handler timeout rule from the `dex-sdk` Client wait guidance. Waits no longer have that setting.

## 1.0.10 - 2026-11-10

- Classify Attribute Store sync as an Attribute feature, not a Component. Its rules move from `external-attribute-sync.md` into the Attribute Store sync section of `dex-sdk` `attribute.md`; the rules themselves are unchanged.
- Classify Connector as a concept, not a Component, in `dex-sdk` `SKILL.md`. The Components are the application, server, dexcli, and Dex Web.
- Add Connector operation effect classes to `connector.md`: a Query is a read, a Mutation marked safe to repeat is an idempotent write, and every other Mutation is a non-idempotent write.
- Say Flow run instead of Flow execution.

## 1.0.9 - 2026-11-10

- Correct the local Connector setup rule in `dex-sdk` and `dex-app-builder`: Dex Web in `dexcli dev` no longer configures only the connections that loaded Flow definitions use. It can also add a named connection that no Flow uses, such as one an agent tool opens by name.

## 1.0.8 - 2026-11-10

- Add a control structure quick reference to `dex-sdk` `patterns.md`. It maps sequence, choice, parallel split, fork and join, several waiters, first result, first external event, mutual exclusion, critical section, task and case cancellation, loops, schedules, and multiple instances to their Dex recipes. Fork and join requires every branch to publish its signal on every exit path, including failure recovery, and a canceled branch never publishes, so the join must not count branches that may be canceled.
- Add three design patterns: Deferred choice (route on the first of several events with AnyOf over Channels and a Timer), Critical section (a one-message Channel token taken by a pure handoff Step and returned on every exit of a multi-Step section; never cancel a Step that does protected work), and Cancel with child Flows (list the cancel condition first in every wait, stop each child from the cancel-Channel path, and give each child its own Flow timeout as a backstop).

## 1.0.7 - 2026-11-10

- Add the commit isolation rule to `dex-sdk`: a Step method or RPC commits atomically but reads a snapshot, so a read-modify-write without a shared Attribute lock can lose an update, also in a transactional RPC.
- Add Attribute lock order: Steps get a lock in the order they started waiting, while an RPC takes a free lock ahead of queued Steps.
- Add Channel waiter order: waiting Steps get new messages in the order they started waiting, and a wait that needs more messages than are pending is skipped, so it can be starved.
- Add that a GracefulComplete request stays in force until no Step is active, that cancellation keeps what earlier methods committed, and that a canceled handler's external calls take effect even after the Flow closed.
- Add SubFlow lifecycle rules: a later run of the same parent Flow ID reuses the earlier run's running or completed child under the default reuse policy, and a child keeps running when its parent Step is canceled or its parent Flow closes.
- Correct the Channel message deletion rule: a missing message fails only a transactional RPC or a direct delete from dexcli or Dex Web; from a Step or a non-transactional RPC it is a no-op.

## 1.0.6 - 2026-11-10

- Correct the Channel and Step cancellation rules in `dex-sdk`: a Step canceled after its wait consumed messages, before its Execute committed, returns them to the front of their Channels in their original order. Dex drops them only when the Flow close itself cancels the Step, such as a StopFlow request or a Flow timeout; after any other cancellation they stay pending, even in a run that GracefulComplete then closes. A Step that a commit cancels never takes that commit's own publications, unless the commit also closes the Flow at once.

## 1.0.5 - 2026-11-09

- Remove the Dex Web v2 product name from `dex-app-builder`. There is one Dex Web. Its Flow Definition Graph features are labeled Experimental, and Start Flow is in the Work Queue list header.

## 1.0.4 - 2026-11-09

- Correct the Flow result rule in `dex-sdk`: only a COMPLETED Flow keeps the outputs of its completing decisions. A Flow that fails, is canceled, is terminated, or times out has none.
- Add Server Channel publishes (from dexcli or FlowService) to the requests that Flow close cleanup rejects with the Flow closing error.

## 1.0.3 - 2026-11-09

- Correct the Dex Web run page description in `dex-sdk`: the event panel replaced the Details panel, and routing names the task queue.

## 1.0.2 - 2026-11-07

- Remove obsolete Server migration guidance.

## 1.0.1 - 2026-11-06

- Classify Connector as a Component alongside the other Dex Components.

## 1.0.0 - 2026-11-06

- Rewrite the Skills as the coding-agent version of the Dex stable layer. They cover the same scope as the docs Primitives, Components, and Design patterns: mental models, decision tables, rules and anti-patterns, design patterns with code skeletons, language idioms, and a self-check list. Each rule is complete without its links.
- Split the `dex-sdk` core references into one file per Primitive (`flow.md`, `step.md`, `attribute.md`, `channel.md`, `rpc.md`, `stream.md`, `timer.md`, `subflow.md`, `connector.md`, `client.md`) and per Component (`application.md`, `server.md`, `cli.md`, `web.md`, `external-attribute-sync.md`), plus `patterns.md`, `error-handling.md`, `data-handling.md`, `testing.md`, and `self-check.md`. `SKILL.md` now holds the mental model, the Primitive and mechanism tables, and the task routing table. The old files are merged into the new ones: `primitives.md` into `SKILL.md` and the Primitive files, `modeling.md` into `flow.md`, `step-options.md` into `step.md`, `read-after-write.md` into `client.md`, `pull-workers.md`, `getting-started.md`, and `versioning.md` into `application.md`, `operations.md` into `server.md`, `application.md`, `connector.md`, `cli.md`, and `error-handling.md`, `ai-agents.md` into `patterns.md`, `design-review.md` into `self-check.md`, and `troubleshooting.md` into `error-handling.md`. `bundle-baselines.md` is removed.
- Rewrite the Go, Python, Java, TypeScript, and Rust references as language idioms on top of the core rules: an entry file for setup, registration, and wiring, plus `primitives.md`, `error-handling.md`, and `testing.md`. Go, Python, and TypeScript keep a `patterns.md`; Java and Rust map the patterns in `primitives.md`. The former `data-handling`, `advanced-features`, `observability`, `versioning`, and `gotchas` files are merged into these files.
- Rewrite `dex-app-builder` as a stable workflow without version pins. Merge the business contract, application surface, and build-test-handoff stages into the remaining references, and drop volatile Dex Web and Connector details. Fix the `dex-sdk` links in `dex-connector-contributor`.
- Remove version numbers, release history, volatile parameters, and pinned source excerpts. Defaults, limits, configuration, flags, and version differences now live in SDK doc comments and the versioned docs Developer reference.
- Link only to the Developer reference and to runnable examples on the default branch. `dex-sdk` tells the agent to find the project's SDK version and open the matching version of the Developer reference. No link pins a release tag or commit.
- State these rules once and the same way in every language: WaitFor declares the wait and never calls an external system; Step execution local values are committed with the method result and survive Worker replacement; map size and key enumeration need a whole-map load; Steps a decision or RPC result schedules are never canceled by it; shutdown stops admission, drains the Worker, then closes the Client and cache; retry an UNAVAILABLE mutation only when it is idempotent or after reconciliation; keep Flow, run, and Step execution IDs in structured logs, never in metric labels. Add the inbound event loop pattern, the exact polling heartbeat bound, and the failure-path, running-Step signal, recording fake, and parallel Worker replacement testing rules.
- Replace the validators. `check-package.py` now checks packaging, front matter, the three-skill layout, local links and anchors in the standalone bundle, the product and concept boundaries, including lowercase backend names and mechanisms, and that skill content has no Dex version numbers, including "Since" and "Changed in" notes. External links go only to the Developer reference and to examples on main, plus a short list of exceptions, each with its reason: the Connector catalog file, the Connector library and its examples and READMEs, and the Skills repository and its latest-release lookup. It no longer checks exact files or sentences. The source-excerpt and upstream-baseline validators and all `DEX_*BASELINE` files are removed, so a Dex release never requires a skills change.
- Add `doc-map.yaml`, which maps each core Primitive, Component, and pattern file and the App Builder references to the docs pages that hold the same stable knowledge. Language references and skill-only files are not mapped. Check Gate CI fails a pull request that changes one side of the map without the other, unless its description states why with `doc-map: no change needed: <reason>`. Changes also pair through the base branch's mappings, every skills file and doc-map docs page must be mapped or listed as unmapped, and an empty map fails. Check Gate waits for Skills CI on docs-only changes to the Primitives and Design patterns pages. It runs the release metadata and doc-map checks itself against the description it fetches on every run, including after an edit, so a stale Skills CI result cannot approve a description.
- Release only when stable content changes. A typo, link, or wording-only change states `skills-release: no bump needed: <reason>` in its pull request instead of bumping the version. The 0.x release notes moved to `CHANGELOG-0.x.md`.
