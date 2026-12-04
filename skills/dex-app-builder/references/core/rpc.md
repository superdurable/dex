# RPC

## RPCs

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

## When to use an RPC

| Need | Use |
| --- | --- |
| Write Flow-owned Attributes, AttributeMaps, Channels, or ChannelMaps from outside | RPC. It is the only application write path. |
| Enqueue work without synchronous handling | Publish to a Channel through an RPC, and let a Step consume it |

Usually name an RPC with an action verb and its subject, such as `getQueuedMessages` or `moveQueuedMessageToPrioritizedMessages`. The RPC name is durable for open Flows.

## Commit boundary

- Keep RPC handlers short and free of external calls; start a Step for external work.
- When the caller must get a definite answer about a race with a deciding Step, the RPC takes the same lock as that Step.
- An RPC result can return output, update or delete Attributes, publish, delete, or move pending messages, start new Steps, and cancel running Steps.
- When the business ranks events against each other, each event's RPC validates, records its candidate, and answers "received"; an arbitration Step decides. Lock order is commit order, not business priority. See [Arbitrate by business priority](patterns/control-structures.md#arbitrate-by-business-priority).

## Execution modes

| Mode | Selected by | Runs on | Needs an active Flow |
| --- | --- | --- | --- |
| Snapshot (query-only) | no locks, not transactional, no durable effects returned | a snapshot of the current or retained run | No. A retained closed run can serve it, so use DescribeFlow when the response needs status. |
| Non-transactional with effects | returns durable effects, no locks | a snapshot; effects applied after the handler | Yes for the effects. If the Flow closes first, they fail as not active after the handler ran, so keep its external calls idempotent. |
| Transactional | Attribute locks, or the explicit transactional option | the handler and its effects commit together | Yes for a new invocation. Dex rejects it before the handler runs. |

- Every mode runs the handler on a snapshot. Steps and other RPCs can commit between the snapshot and the RPC's commit, even in transactional mode; only a shared Attribute lock excludes a Step or RPC that declares it.
- A read-only RPC returns application state. It adds no terminal status the application did not persist.
- Select transactional execution when an RPC must validate a pending message ID and commit its deletion with other writes.

## Options

| | Registration options | Invocation options |
| --- | --- | --- |
| Set | once, when the Flow declares the RPC | per call, from request data |
| Own | handler timeout, lock wait, singleton Attribute locks, transactional mode, whole-map loads, singleton Channel loads | only additions: exact AttributeMap instance locks, exact AttributeMap instance loads, exact ChannelMap instance loads |
| Can remove registered settings | n/a | never |

- The Client validates invocation selections before any network call: every definition belongs to the RPC's Flow, every dynamic lock targets an AttributeMap instance, and every instance name is nonempty with no `/`.
- A dynamic read-modify-write adds the same instance as a lock and as a load. A read needs only the load.
- The RPC timeout bounds one Worker handler invocation and is fixed at registration. The caller's context can only stop waiting sooner.

## Run ID

Without a Run ID, the Server pins the current run for the whole call, so an ordinary RPC usually omits it and needs no search for one first. Pass one to target an exact run across Flow ID reuse.

## Read models

Separate calls can read different commits. So a page that needs conversation Attributes, a description, and pending queues from one state gets one read-only snapshot RPC that loads all of them. Split it when parts refresh at different rates or a large queue pages on its own.

## Cancel running Steps from an RPC

An RPC result can cancel active Steps by Step type across the whole Flow. It has no parent Step, so it cannot select siblings.

- Dex commits Attribute writes and publications, then applies cancellation, then queues the RPC's next Steps. The RPC's own next Steps are never canceled.
- The cancel set is chosen at commit time, so a new Step of a selected type that started after the handler's snapshot is canceled too. Dex does not reject the RPC when a selected Step already finished.
- Attribute locks do not close this race. They serialize only with methods that declare the same lock.
- During a [pending close](flow.md#flow-timeout-completion-and-cancellation), an RPC that commits still writes its Attributes and returns success, but the Steps it starts or cancels are ignored.

For a full stop-and-resolve example, see [Durable AI agents](patterns/ai-agents.md#stop-a-turn-with-canceling-steps).

## Retries and request identity

- Base rules: [RPCs](#rpcs) and [RPC request IDs](https://docs.superdurable.io/reference/server/runtime-data#rpc-request-ids). A transactional or locking RPC replays its recorded reply for a repeated request ID, including a refusal such as `false`, and even after the run closes while it is retained. A business retry after a refusal, such as offering again later, is a new logical call with a new request ID.
- Make handlers safe to repeat, or reconcile with a typed read before you retry a write.
- A failed handler that committed nothing records nothing, so a retry runs it again.
- An RPC name that no connected Worker registers fails with FAILED_PRECONDITION naming the RPC.
