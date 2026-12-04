# Parallel patterns

Part of the [design patterns](../patterns.md), which hold the pseudocode conventions and the runnable examples.

## Joins

- A Join is a named ChannelMap that counts committed branch result messages per round; it does not infer one completion per branch. A report commits with its method, so a retry counts once; two reports from one branch, or from two logical calls, count twice.
- Rounds are kept apart only by their round key, so never reuse one. A replacement branch that reports in the same round adds an extra result, and a join for all branches then takes the first results in commit order.
- Canceling a branch produces no result and runs no failure route; a report committed before the cancel stays. Dex picks the Steps to cancel at commit time, so a canceller cannot safely report for a branch from its own snapshot.
- A sibling cancel reaches only active Steps of the named types started by the same Step execution that started the decider. Later Steps of a multi-Step branch and recovery Steps are not siblings.
- A partial join consumes only its selected results; results of late uncanceled branches stay pending until a reset.

## Parallel Steps

Derived from: [Joins](#joins), [Cancellation](../flow.md#flow-timeout-completion-and-cancellation), [Snapshots](../attribute.md#repeated-execution-snapshots-and-locks).

Parallel Steps are the default when branches share one Flow identity and lifecycle. Every shape fans out with GoToMany. Go folder: `parallel`.

### Static parallel Steps

Use when the branches are a fixed set of distinct Step types, each with its own responsibility and input type.

```text
AcceptOrder.execute -> goToMany(ChargePayment(order), ReserveStock(order))
ChargePayment.execute -> deadEnd() or gracefulComplete(...)
ReserveStock.execute  -> deadEnd() or gracefulComplete(...)
```

- Add a join only when the business outcome needs one.
- Usually give each fixed kind of work its own domain-named Step type, even when branches look alike, not one Step type with a kind field. Each then shows in the graph with its own StepOptions and failure route.

### Dynamic parallel Steps

Use when the number of branches is known only at runtime and every branch runs the same Step type.

```text
SplitItems.execute(items) -> goToMany(for each item: ProcessItem(item))
ProcessItem.execute(item) -> do the work; deadEnd()
```

- Bound the fan-out by the [active Step executions limit](../flow.md#default-limits), which counts waiting Steps too. Batch when it can grow large, and split a very large fan-out across [Parallel SubFlows](#parallel-subflows) or top-level Flows.
- Keep a durable correlation between each input item and its result.

### Await parallel Steps

Use when the Flow continues only after every branch finishes. Join the branches with a Join: a named ChannelMap of branch results that counts the branches and keys each round.

```text
Completed = Join<Result>("work-completed")        // register it with the Flow's Channels

SplitItems.execute(items) -> goToMany(Completed.fork(
                           for each item: round -> ProcessItem(item, round),
                           round -> AwaitAllItems(round)))
ProcessItem.execute(item, round) -> do the work; return Completed.endBranch(round, result)
AwaitAllItems.waitFor(round) -> Until(Completed.forAllBranches(round))
AwaitAllItems.execute(round) -> gracefulComplete(combine(Completed.branchResults(round)))
```

- Fork starts the branches and the join Step in one decision and gives them one round token (round key and branch count). The application keeps no counter or key; pass the token unchanged in Step inputs.
- Each branch that ends while the Flow stays open reports exactly one result per round on every exit: success, early exit, and the failure recovery route. endBranch reports and ends the branch; reportBranchResult only reports.
- In a branch of several Steps, only the last Step gets the token and reports. A branch never waits on the join's conditions. Exactly one join Step waits per round; two waiters split the results.
- ForAllBranches on an empty branch list is satisfied at once; ForFirstBranch and ForBranches on it fail ([Joins](#joins)). Skip the join when nothing was selected and no continuation needs it. Forking more than once per method or from an RPC follows the [Join reference](https://docs.superdurable.io/reference/server/runtime-data#join).
- A canceled branch produces no result, so a wait for every branch never fires unless it reported before the cancel. Cancel the join with the branches, or wait `AnyOf(Completed.forAllBranches(round), Timer(deadline))` and handle the deadline in Execute.
- The Join's ChannelMap accessor reads a round's pending results, such as in a read-only RPC. Never publish to it directly.
- An exhausted branch without a failure route fails the Flow. To continue, route it to a recovery Step that reports a failed result.

### Partial join and reset

Derived from: [Joins](#joins), [Cancellation](../flow.md#flow-timeout-completion-and-cancellation).

Use when the Flow continues after the first branch or after n of m branches. With rounds, the next round's split Step resets the previous round before it forks again. Go folder: `workflow-patterns`, in [partial_joins.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/workflow-patterns/partial_joins.go); Rust keeps it in [examples/rust/src/workflow_patterns](https://github.com/superdurable/dex/tree/main/examples/rust/src/workflow_patterns).

```text
Split.waitFor(input)
    if input.previousRound is none: skipImmediately()
    else: Until(Quotes.forRemainingBranches(input.previousRound, input.n))   // the reset
Split.execute(input)
    if input.previousRound: record Quotes.remainingBranchResults(input.previousRound)
    goToMany(Quotes.fork(for each supplier: round -> RequestQuote(supplier, round),
                         round -> AcceptQuotes(input, round)))
RequestQuote.execute(supplier, round) -> return Quotes.endBranch(round, quote)
AcceptQuotes.waitFor(input, round) -> Until(Quotes.forBranches(round, input.n))   // forFirstBranch(round) when n is 1
AcceptQuotes.execute(input, round)
    accepted = Quotes.branchResults(round)
    another round: goToMany(PlaceOrder(accepted), Split(next input with previousRound = round))
    last round:    goTo(PlaceOrder(accepted))       // late results stay pending until the Flow closes
```

Cancelling variant: the join Step cancels the rest instead of waiting for them.

```text
AcceptBids.execute(n, round)
    goTo(ConfirmBooking(Bids.branchResults(round))).cancelSiblingSteps(BidFromA, BidFromB, BidFromC)
```

- In a loop, reset every round whose other branches keep running; otherwise its late results stay pending until the Flow closes. Never reset a cancelling join's round: canceled branches produce no result, so a forRemainingBranches wait never finishes. Its next round forks directly; the new round key keeps it apart.
- In the cancelling variant, each branch handles its Step's cancellation signal as in [First-win parallel Steps](#first-win-parallel-steps).
- Sibling Steps are the active Steps of the named Step types that the same Step execution started. Fork starts branches and join together, so a sibling cancel selects exactly this round's branches, not later Steps of a multi-Step branch. All Steps started by any invocation of one RPC are siblings, so a round an RPC forked needs an explicit cancel by Step type; see the [Join reference](https://docs.superdurable.io/reference/server/runtime-data#join).

### First-win parallel Steps

Derived from: [Joins](#joins), [Cancellation](../flow.md#flow-timeout-completion-and-cancellation), the Must that [branches that need their own recovery are Steps or child Flows](../../../SKILL.md#must).

Use when the first acceptable result is enough.

```text
RequestQuotes.execute -> goToMany(FetchQuote(a), FetchQuote(b), FetchQuote(c))
FetchQuote.execute -> gracefulComplete(result).cancelSiblingSteps(FetchQuote)
```

- Branches that need their own retries, failure routes, cancellation by Dex, or durable results run as Steps or child Flows ([Must](../../../SKILL.md#must)). Race sibling Steps with a sibling cancel only when the rest should stop; collect them with a Join only when a later Step waits for their results. A sibling cancel does not stop a child Flow: the parent stops a losing child run itself.
- In-process concurrency inside one Execute (tasks, promises, threads) retries as one method, so it fits only repeat-safe calls the business accepts redoing together. A heartbeat checkpoint can skip some on a rerun, but it can be older than the last finished call.
- The sibling selector cancels executions of the same Step type started by the same parent, not unrelated branches.
- Make the winning result durable. Losers must be safe to cancel or harmless to finish: cancellation is cooperative and undoes no external effect.
- Each loser watches its Step's cancellation signal (named in the language reference) and passes it to calls that accept it. A canceled loser runs no failure route, so release a reservation it made from a durable branch keyed by the business ID.

## Parallel SubFlows

Derived from: [SubFlows and child Flows](../subflow.md#subflows-and-child-flows), [Conditions](../channel.md#conditions-and-channel-messages), [Default limits](../flow.md#default-limits).

Use these when the children need their own lifecycle, history, or retries, or when one fan-out is very large; see [subflow.md](../subflow.md#when-to-use-a-subflow). Go folder: `parallel-subflows`.

### Basic

One child per input; the parent waits for all.

```text
RunChildren.waitFor(requests) -> AllOf(for each request: SubFlow(ChildFlow, request))
RunChildren.execute -> gracefulComplete(results)
```

### Short-lived parent

Derived from: [Conditions](../channel.md#conditions-and-channel-messages), [Flow completion](../flow.md#flow-timeout-completion-and-cancellation), [RPCs](../rpc.md#rpcs), [Locks](../attribute.md#repeated-execution-snapshots-and-locks).

Drain an admitted batch, then complete without racing new requests.

```text
AdmitBatch.execute(requests)                     // locks admission
    if requests is empty: gracefulComplete()     // the intake never opened
    publish each to Requests; admission = { open: true, activeChildren: 0 }
    goToMany(HandleRequest x N)
HandleRequest.waitFor -> Until(Requests.ForOne())
HandleRequest.execute -> admission.activeChildren += 1 (lock admission); goTo(HandleChild, request)
HandleChild.waitFor(request) -> Until(SubFlow(ChildFlow, request))
HandleChild.execute -> admission.activeChildren -= 1 (lock admission)
    if activeChildren == 0: forceCompleteIfChannelsEmpty([Requests], else goTo(HandleRequest))
    else: goTo(HandleRequest)
rpc sendRequest(request)                         // reads admission; takes no lock
    if not admission.open or Requests.size >= buffer limit: return false
    Requests.publish(request); return true
```

- Complete with the atomic complete-if-Channels-empty decision, not a size check in code. It counts a request another HandleRequest consumed whose Execute has not finished, covering the gap before the counter rises ([ForceCompleteIfChannelsEmpty](../flow.md#flow-timeout-completion-and-cancellation)).
- The Steps that change the counter declare the same `admission` lock. The RPC takes no lock; it only reads the gate.
- The intake opens only after the first Step queued the start batch, so an earlier RPC is rejected and an empty start batch completes at once. Check the start batch against the limit at the start boundary.
- The buffer limit is soft: concurrent RPCs can read the same size, and the size counts only queued requests. A hard limit needs atomic admission, such as a locked reservation.
- When the caller must confirm each request was handled, the consuming Step records the request's business ID in the same commit and the caller reads it; see [Confirm that a message was handled](https://docs.superdurable.io/reference/server/runtime-client#confirm-message-handled).
- The runnable example has no intake gate and starts workers even for an empty batch. Follow the skeleton.

### Long-lived parent

Derived from: [Conditions](../channel.md#conditions-and-channel-messages), [Default limits](../flow.md#default-limits), [RPCs](../rpc.md#rpcs), [Locks](../attribute.md#repeated-execution-snapshots-and-locks).

The parent stays available to admit and coordinate children over time.

```text
OpenIntake.execute -> goToMany(HandleRequest x N, CloseIntake)
HandleRequest.waitFor -> AnyOf(Requests.ForOne(), GracefulCompletionRequested())
HandleRequest.execute                            // locks intakeClosed
    if no request was consumed: deadEnd()        // queue empty and the Flow is closing
    if intakeClosed: goTo(ReturnRequest, request)
    goTo(HandleChild, request)
ReturnRequest.execute(request)                   // no lock: reply keyed by the request ID
    send the returned request back to its submitter idempotently; goTo(HandleRequest)
HandleChild.waitFor(request) -> Until(SubFlow(ChildFlow, request))   // no lock
HandleChild.execute -> record the result; goTo(HandleRequest)
rpc sendRequest(request)                         // locks intakeClosed
    if request.id is already admitted: return true                   // business request ID
    if intakeClosed or Requests.size >= buffer limit: return false
    Requests.publish(request); record request.id as admitted; return true
rpc closeIntake() -> intakeClosed = true; CloseRequests.publish()   // locks intakeClosed
CloseIntake.waitFor -> Until(CloseRequests.ForOne())
CloseIntake.execute -> gracefulComplete()
```

- The N interchangeable workers share one Requests Channel; timing decides who gets a request ([several waiters on one Channel](../channel.md#conditions-and-channel-messages)).
- The admission RPC checks the Channel size, which every RPC receives; keep no separate waiting counter. A waiting list in one Channel must fit the [pending messages limit](../flow.md#default-limits); split a longer one across Channels.
- The admission RPC deduplicates by the recorded business request ID, because a submitter may retry with a new RPC request ID and a run keeps only its newest RPC request IDs ([Default limits](../flow.md#default-limits)). Keep the growing record in a [hash-partitioned AttributeMap](flow-shapes-and-state.md#hash-partitioned-attributemap) the RPC locks and loads per instance, and prune it after a retention window longer than the submitter's retry period; a pruned ID can be admitted again.
- The worker's wait takes no lock; the later locked Execute decides to process or return the consumed request, which that worker owns. A close must define which queued requests it finishes: here admitted children finish and still-queued requests are returned. Under the `intakeClosed` lock the worker only commits its next move: `HandleChild` starts the child without the lock and finishes even after the close; `ReturnRequest` sends the request back without the lock, idempotently keyed by the request. The RPCs wait a bounded time for that lock, so the locked Execute calls no other system or Flow. A submitter that gets a lock conflict can resubmit, as in [Back pressure](#back-pressure). No queued request is dropped or returned twice.
- The runnable long-lived examples show the basic variant: a later Step starts each child and a stop RPC ends the workers, with no closable intake, admission lock, admitted-ID record, or returned-request reply.
- After the close, Channel Conditions still win over the graceful completion Condition, so workers keep returning queued requests. Once the queue is empty, idle workers wake through the graceful completion Condition and DeadEnd. Running children finish first; the Flow completes when the last branch ends.
- An admission RPC that sees the intake closed rejects the request, so the caller can resubmit to a new parent run.
- Where the graceful completion Condition is unavailable (see the [Server reference](https://docs.superdurable.io/reference/server/step-and-flow-close#graceful-completion-condition)), the close Step publishes one message per worker to a Wake Channel, and each worker waits `AnyOf(Requests.ForOne(), Wake.ForOne())` and ends on a Wake message.

### Wait for half

Derived from: [SubFlows and child Flows](../subflow.md#subflows-and-child-flows), [Conditions](../channel.md#conditions-and-channel-messages), [Cancellation](../flow.md#flow-timeout-completion-and-cancellation).

A quorum of children is enough; the rest are stopped.

```text
StartChildren.execute -> goToMany(WaitForQuorum(total), RunChild x N)
RunChild.waitFor(request) -> AnyOf(SubFlow(ChildFlow, request), AllDone.ForOne())
RunChild.execute -> if child finished: ChildCompleted.publish(); gracefulComplete()
                    else: stop own child by its SubFlow ID
                          stopped, or not found, not active, or closing:
                              read the child through the Client
                              closed: record its terminal status and stored result
                              running or closing: return an error so the Step retries
                              missing: record "unavailable" (business policy)
                          other stop or read errors: return them so the Step retries
                          gracefulComplete()
WaitForQuorum.waitFor(total) -> Until(ChildCompleted.ForN((total + 1) / 2))
WaitForQuorum.execute -> publish one AllDone message per unfinished child; gracefulComplete()
```

- The parent does not complete at the threshold. Every unfinished child Step stops its own child, then completes.
- When the result or a follow-up depends on how each child ended (counting results, undoing side effects, showing every outcome), read each child's terminal status and stored result after every stop, as in the skeleton, and record every child in one record keyed by its SubFlow ID. A child can finish as its stop message arrives, and a Channel Condition wins over a SubFlow Condition, so only this read counts it. When only the quorum matters, stop the rest and skip the read. The runnable examples skip the read after a successful stop.
- With [top-level child Flows](../flow.md#child-jobs-with-their-own-identity), the quorum Step stops each child that has not reported and, when the parent needs its outcome, reconciles it by the rules there, into one record keyed by the child Flow ID.

### Partitioning

Derived from: [Starting a Flow and ID reuse](../flow.md#starting-a-flow-and-id-reuse), [RPCs](../rpc.md#rpcs).

Spread children across several parent Flow IDs to raise total concurrency.

```text
Submit.execute(request)
    parentId = parents[stableHash(request.key) % parentCount]
    try invokeRPC(parentId, sendRequest, request)
    on missing-or-inactive: startFlow(Parent, parentId, input = request,
                                      reuse = allow if not running)
The parent's first Step publishes its start input to Requests, so nothing is lost.
```

- The same key always reaches the same parent. Each parent bounds its own buffer and concurrency.
- A lost start race makes the start fail; the Step retries and then reaches the RPC.
- Changing the parent count or order remaps keys.

### Back pressure

Derived from: [Conditions](../channel.md#conditions-and-channel-messages), [Default limits](../flow.md#default-limits), [RPCs](../rpc.md#rpcs), [Locks](../attribute.md#repeated-execution-snapshots-and-locks), [Timers](../timer.md#timers), [Workers and time bounds](../step.md#workers-attempts-and-time-bounds).

Separate admission from processing and make admission durable.

```text
// The Client starts one SubmitFlow per business request; flowId and Request ID derive from request.id.
SubmitRequest.waitFor(attempt) -> if attempt.round == 0: skipImmediately()
                                  else: Until(Timer(interval))
SubmitRequest.execute(attempt)
    accepted = invokeRPC(parentId, sendRequest, request)   // new RPC request ID per call, the SDK default
    if accepted: gracefulComplete(parentId)
    goTo(SubmitRequest, attempt.round + 1)                 // buffer full: a normal loop, not a retry
```

- The Client starts a short submit Flow instead of retrying an RPC in memory, so submissions survive submitter and Worker restarts.
- When `sendRequest` returns false (buffer full), loop with a WaitFor Timer and a normal GoTo. Returning an error spends the retry budget (4 hours by default); a parent full for longer fails the submit Flow and loses the submission ([Workers and time bounds](../step.md#workers-attempts-and-time-bounds)).
- `sendRequest` holds a lock, so a repeated RPC request ID returns the recorded reply without running the handler. Each round sends a new RPC request ID, and the parent deduplicates by business request ID, as in [Long-lived parent](#long-lived-parent).
- An already-started error or a lock conflict loops the same way. Bound the loop with a round limit or the submit Flow's timeout when the business must give up.
- On acceptance, the submit Flow completes with the parent ID.
