# Agent self-check

Both lists are optional self-review aids. Neither needs a written answer per item. In the handoff, list only the code check items the code does not meet.

## Design review

1. **Prior art.** Check the runnable [examples](https://github.com/superdurable/dex/tree/main/examples/) and [patterns.md](patterns.md) before designing.
2. **Premises.** Verify any claim about what Dex can or cannot do against the installed SDK or the matching Developer reference. An unverified premise is a question for the owner, not a constraint.
3. **Primitive check.** Before building a workaround, check whether a Dex primitive covers the need: canceling Steps, chunked or hash-partitioned AttributeMaps, Attribute locks, durable Timers, Channels with atomic complete-if-empty, and SubFlows.
4. **Persisted layout.** Settle Flow, Step, RPC, Attribute, AttributeMap, Channel, and Stream names, instance keys, chunk size, partition count, hash algorithm, value schemas, and RPC types before the first release. Changing them later means reading both forms while old Flows or values exist. Usually define the partition count and chunk size as named constants with a code comment that they are persisted layout; changing the partition count moves keys to other partitions.
5. **Owner review.** Proceed when the request authorizes the work. Get the owner's confirmation before implementing any decision that requires it.

## Model before implementation

Sketch, for every non-trivial Flow:

- [ ] Flow type, Flow ID derivation, and lifecycle
- [ ] typed start input and completion output
- [ ] Steps, transitions, and each Step's recovery boundary
- [ ] StepOptions where the defaults do not fit, and failure routes
- [ ] durable state: Attributes and AttributeMap layouts
- [ ] messages: Channels and their producers and consumers
- [ ] synchronous RPCs, their locks and loads
- [ ] best-effort Streams
- [ ] Timers, deadlines, and the Flow timeout
- [ ] SubFlows, where the child needs its own lifecycle; see [subflow.md](subflow.md#when-to-use-a-subflow)

## Code check

- [ ] Provider writes usually run in Execute, not WaitFor.
- [ ] Every external effect has an idempotency key that the receiver deduplicates and that stays the same across the [repeats that apply](../../SKILL.md#ids-across-repeats), or a reconciliation against the intended result that also undoes duplicates after a retry that succeeded and late writes from earlier overlapping attempts, unless repeating it, even late after other work, leaves the same business result ([Must](../../SKILL.md#must)).
- [ ] Compensation after an exhausted Step starts with that Step.
- [ ] A Step that can stay silent longer than the heartbeat timeout raises it or heartbeats.
- [ ] Every read-modify-write that can race declares the same Attribute lock in every writer, or goes through one consuming Step ([Commits](../../SKILL.md#commits-and-isolation)). When bursts exceed the [lock wait or queue limits](../../SKILL.md#repeated-execution-snapshots-and-locks), a publishing design drains accepted updates before closing.
- [ ] No method computes its own retry deadline or sizes a call's timeout to the remaining retry budget; a business cutoff or a confirmed permanent error routes as a normal decision in Execute ([Must](../../SKILL.md#must)).
- [ ] Concurrent calls that need their own retries, failure route, or cancellation run as separate Steps or child Flows, not tasks inside one Execute ([Must](../../SKILL.md#must)).
- [ ] A method that shares a lock with an RPC commits under the lock and lets the next, unlocked Step call an external system or another Flow, unless the "Unless" case of the lock [Must](../../SKILL.md#must) applies.
- [ ] Consumers that share a Channel are interchangeable one-message consumers; otherwise each has its own Channel or ChannelMap key. Message handling is idempotent.
- [ ] A deadline that triggers work is a durable Timer, raced in the waiting Step or run as a deadline watchdog for retrying work, and Execute checks which Condition fired; a whole-Flow deadline with a fixed limit is the Flow timeout, unless the business accepts that closing waits for a Worker; closing that must begin without any Worker uses Fail or Cancel.
- [ ] A Flow that closes while RPCs can still publish closes with the atomic complete-if-empty decision, or its publishing RPCs check a closed flag under the same lock.
- [ ] The API usually starts one owning Flow; dependent starts happen in its Steps.
- [ ] Terminal reads never use history. Business fields come from a Client Attribute read or a query-only RPC; lifecycle status comes from the run's status. A parent that must know how a top-level child ended reads the claimed run's status by its run ID, unless its own cancel, fail, or terminate StopFlow of that run by run ID succeeded ([Must](../../SKILL.md#must)); an Attribute or a read-only RPC does not show that the run closed.
- [ ] No correctness state lives only in Worker memory ([Workers](../../SKILL.md#workers-attempts-and-time-bounds)); Stream data is never the record.
- [ ] Every Attribute, Channel, and Stream is in the persistence schema.
- [ ] Step types, RPC names, and Attribute and Channel names stay compatible with open Flows ([Workers](../../SKILL.md#workers-attempts-and-time-bounds)).
