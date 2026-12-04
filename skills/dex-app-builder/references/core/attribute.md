# Attribute and AttributeMap

An Attribute is typed durable state inside one Flow run. Use Attributes for current state and Channels for ordered messages; never use a Channel as storage.

## Lifetime and schema

- Register every Attribute and AttributeMap in the Flow's persistence schema before reading or writing it.
- An Attribute lives as long as its Flow run and is deleted with it at retention. Data that must outlive the Flow needs [Attribute Store sync](#attribute-store-sync) or an application database.
- Writing null deletes the Attribute. A deleted or never-written Attribute reads as unset.
- Attribute names are durable data for open Flows; do not rename them as a refactor ([versioning](application.md#versioning-flow-code)).

## Attribute or AttributeMap

| Use | When |
| --- | --- |
| One Attribute | The value is cohesive and is read and replaced as a unit. |
| AttributeMap | Keys are known only at runtime, and instances are read, written, or deleted independently. Changing one instance does not rewrite the others. |

- Instance keys are never encrypted and each instance has its own overhead, so usually use stable domain keys or monotonic chunk IDs, not volatile or unbounded user text.
- Instance keys cannot contain `/`.
- Usually delete instances the Flow no longer needs, so its active state stays under the [limit](flow.md#default-limits).
- Group very small records into bounded chunks when per-instance overhead would dominate.
- Map size and key enumeration in a handler include its own buffered writes and are not paginated; an unbounded map is expensive to enumerate.
- For growing collections, use the [sequentially chunked](patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) or [hash-partitioned](patterns/flow-shapes-and-state.md#hash-partitioned-attributemap) layouts.

## Attributes, loading, and secrets

- Ordinary Attributes and Channel sizes load automatically. AttributeMap values and pending messages load only when the handler's options select them; reading one that is not loaded fails. A lock loads nothing. A pending-message read shows the snapshot, not the handler's own staged publishes and deletes.
- Ordinary Attribute values stay in retained history after an overwrite or delete. A short-lived secret the Flow must hold goes in a hard-delete Attribute, deleted after use: after a committed delete or null it is gone for good. Long-lived credentials, including Connector credentials, stay outside Flow state.
- Payload encryption does not cover indexed or plaintext-declared Attributes, names, or IDs; never put secrets there.
- Never write secrets to logs or Streams.
- Search is eventually consistent; a Flow decision reads its own state, not search.
- Attribute Store sync copies Attribute values into the application's PostgreSQL tables in the background. Commits never wait for it. Its writes can repeat or be dropped, and it never backfills; treat the table as eventually consistent.

## Loading

- Select AttributeMap values explicitly: exact instances for known keys, the whole map only to enumerate it.
- Map size and the list of instance keys need a whole-map load; with only exact instances loaded they raise the not-loaded error. To test whether one known key exists, load that instance and read it.
- A load controls data transfer only. It does not lock or make an RPC transactional.

## Repeated execution, snapshots, and locks

- Every Step method and timeout handler may run more than once: on retry, after a Worker crash, after an ASYNC rollback, and as overlapping attempts after a cancellation.
- A method or locking RPC reads its snapshot only after it holds all its locks.
- All retries of one WaitFor, Execute, or timeout handler call reuse the snapshot of its first started attempt, so a retry never sees a later fix by another writer. Each RPC handler run reads a new snapshot.
- A method holds its locks from its first started attempt until its result commits, its retries run out, it is canceled, or the Flow closes. Locks are held through external calls, retry backoff, and the queue wait of a retry. No command releases one lock.
- A Step that needs a held lock queues and waits; it does not fail. A method takes all its locks at once, so locks never deadlock. Waiting RPCs go ahead of waiting Steps, so sustained RPC traffic can starve a Step.
- A locking RPC caller's deadline includes the lock wait. An expired lock wait or a full queue returns a lock conflict before the handler runs; the caller retries with the same request ID and backoff, or reports busy. See [RPC lock waits and queue limits]](https://docs.superdurable.io/reference/server/runtime-data#rpc-lock-conflicts).
- Locks are never inferred: a read or write without the declared lock bypasses it.
- WaitFor and Execute each have their own snapshot and lock set; they never share one commit. No lock is held while the Step waits between them.

## Locks

Attribute locks serialize the Steps and RPCs of one Flow run that declare the same lock.

- Lock the exact AttributeMap instance when parallel Steps or RPCs read-modify-write the same value. Unrelated instances stay concurrent.
- An Attribute, AttributeMap, or Channel definition can require a declared lock for every write or publish; the Worker then fails a WaitFor, Execute, or RPC call that wrote without it. The check uses the registered definitions and locks, not per-call overrides, and skips the timeout handler, so keep overrides consistent and register the same definitions on every Client and Worker.
- Usually keep locked RPCs short: a free lock goes to an RPC ahead of queued Steps. Lock order: [Attribute lock reference](https://docs.superdurable.io/reference/server/runtime-data#lock-order).
- A read-modify-write of a dynamic instance selects that instance both as a lock and as a load.
- A Step takes its locks when Dex hands its attempt to a Worker. See [step.md](step.md#retry-snapshots-and-locks) for queued and retrying attempts.
- A lock that only Steps share may cover an external call, but it runs those Steps one at a time, long parallel branches included, and a failing Step holds it through its retries.
- When an RPC stops an action that a Step decides, such as a reminder, choose by what the business promises:

  | The business accepts | Design |
  | --- | --- |
  | The decided action may still happen once after the stop | No lock. The stop RPC publishes the stop and answers "received". The deciding Execute checks the stop Channel, also when a Timer was selected first, and every later interruptible wait includes the stop Condition. The action carries a stable occurrence ID that the receiver deduplicates. |
  | No action may be decided after the stop RPC returns | The stop RPC and the deciding Step share a lock. The deciding Step commits the decision under the lock only when no stop is committed, and an unlocked Step acts after the commit. |

  Parallel waiters and the per-branch grace follow the [Reminder](patterns/polling-and-timers.md#reminder) rules.

### Whole-map coordination

When a write invariant spans several instances or the whole map, register a separate singleton bool Attribute, not indexed, as the coordination lock, such as `currentMessagesLock` for the AttributeMap `currentMessages`.

- Every Step, timeout handler, and RPC that changes the protected map declares that singleton lock.
- A writer that takes only an instance lock does not conflict with it and can break the invariant.
- The bool value is not the lock state. Never read, toggle, or release it by hand.

## Indexed Attributes and search

An indexed Attribute is copied to a Flow search field for SearchFlows, `dexcli flow search`, and Dex Web. Search is eventually consistent ([client.md](client.md#read-after-write)).

Index registrations are permanent on a Server and share its finite search capacity. Usually assign each application index an explicit generic key from a typed slot pool, reused across Flow types, instead of a business name or the default Attribute-derived key:

```text
keyword1, keyword2, ...    keywordList1, keywordList2, ...
text1, text2, ...          int1, int2, ...
bool1, bool2, ...          double1, double2, ...
datetime1, datetime2, ...
```

- Keep the Attribute name meaningful to the business; only its search key is generic.
- A reused slot may mean something different in each Flow type of the same index type. Two indexed fields in one Flow need distinct slots. Keep one index type per key.
- Dex system indexes keep their reserved names.
- A query on a generic slot for one Flow type constrains FlowType, combined with the caller's filter in parentheses so an OR cannot bypass it. A cross-type query accounts for each type's slot meaning.
- Indexed values are never encrypted. Never index secrets. Index personal data only when plaintext on the Server is acceptable; otherwise index an opaque derived key.
- A test or abandoned registration uses a slot for good. Some search backends cap slots per type and the length of an indexed Keyword value ([Server search reference](https://docs.superdurable.io/reference/server/search)); index long text as Text, or a short derived key.
- Renaming an index key does not backfill existing Flows. Plan a migration for open Flows.
- Keep the SearchFlows query identical across pages when you pass a page token.

An indexed AttributeMap has one search field for all instances, replaced by each write, and instance keys are not searchable. For a bounded searchable collection, index a regular Attribute as a keyword list. For per-instance queries, use an external projection.

## Hard-delete Attributes

Use a hard-delete Attribute or AttributeMap for a short-lived secret that the Flow itself must hold, such as an API key it uses a few times.

- Dex keeps the value out of Flow history. Delete it, or write null, as soon as the Flow no longer needs it; the stored value is then gone for good. Return it only to callers authorized to hold it.
- It cannot be indexed, synced to an Attribute Store, or used in an Attribute match or an Action condition. Keep a revision in a regular Attribute when something must wait on a change.
- Time travel keeps its current value or absence, so a re-run Step can read a newer value than the point had, or none. When it can be absent, the Flow requests a fresh secret.

Value types, write paths, and edge cases: [hard-delete Attributes reference](https://docs.superdurable.io/reference/server/runtime-data#hard-delete-attributes).

## Attribute Store sync

Attribute Store sync is a Dex Server feature that projects selected Attribute writes into PostgreSQL tables the application owns and queries with SQL. Each destination is an Attribute Store.

- The Flow stays the source of truth; a Flow decision reads the Flow's own state, never the table.
- A Flow opts in per Attribute or AttributeMap, and names the stores in its Flow configuration at start.
- Dex never creates, migrates, or backfills a destination; the application owns the tables and their retention.
- A projection failure never rolls back Flow state, and a write can be dropped after its retries, so make important projections reconcilable from the Flow.
- A row key template makes the Flow ID format a storage contract. Settle both before the first write.
- Change a projected value only through the Flow; the application may still purge rows by its own retention.

Store types, row keys, column mapping, AttributeMap tables, schema changes, Flow close, the fencing table, and metrics: [Server Attribute Store reference](https://docs.superdurable.io/reference/server/attribute-store-sync). `dexcli dev` accepts an Attribute Store configuration file ([CLI reference](https://docs.superdurable.io/reference/cli/#start-locally)).
