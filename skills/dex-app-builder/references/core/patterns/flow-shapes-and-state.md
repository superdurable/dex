# Flow shape and state patterns

Part of the [design patterns](../patterns.md).

## Workflow DSL

Derived from: [Conditions](../../../SKILL.md#conditions-and-channel-messages), [Repeated execution](../../../SKILL.md#repeated-execution-snapshots-and-locks), [Joins](../../../SKILL.md#joins), [Workers](../../../SKILL.md#workers-attempts-and-time-bounds), the Must to [make each external effect safe to repeat](../../../SKILL.md#must).

Use when operators, customers, partners, or another system must define workflows at runtime from the same set of actions and external conditions. Give definitions a serializable schema, usually JSON, and version them in the application's own definition store. One interpreter Flow runs them all. Go folder: `products/deal-dsl`.

```text
SaveDefinition(definition) -> validate and save a version in the application store
StartWorkflow(version) -> load and validate the definition, then start the interpreter
Start.execute(definition) -> save the snapshot and initial state data; goTo(WaitForState(initialState))
ReceiveCondition.rpc(name, message) -> validate name against the definition; publish to Conditions[name]
WaitForState.waitFor(state) -> wait for one message on Conditions[precondition], if declared
WaitForState.execute(state) -> merge the message; goTo(RunAction(state, 0) or EvaluateTransition(state))
RunAction.execute(state, index) -> run one action; merge the result; goTo(next action or transition)
EvaluateTransition.waitFor(state) -> wait for one message on Conditions[transitionCondition], if declared
EvaluateTransition.execute(state) -> merge the message; choose the next state from shared data;
                                     goTo(WaitForState(nextState)) or complete
```

- Reject an invalid definition at the application boundary, before StartFlow.
- Keep one active position per branch. Use a fixed set of Step types for startup, waiting before state entry, running one action, and evaluating a transition, and advance with `GoTo`. After startup, pass only the position in Step input, such as state name and action index.
- Give each action its own Step execution, so it has its own checkpoint and retries and a retry leaves earlier actions intact. Run the registered handler or script in `Execute`; treat scripts as external calls with timeouts, retries, and idempotency.
- Declare one `ChannelMap` in code and key it by the condition names supplied at runtime. The receiving RPC validates the name against the definition and publishes to that key. Each wait takes one message.
- Keep one shared state data map. Merge condition messages and action results into it and read it when evaluating transitions.
- Write the DSL's progress, such as the current state, step, or a custom stage, to Attributes for the Client to read; use Attribute Sync when it must be searchable.

Choose how a running Flow reads the definition:

- **Snapshot at start** (the example). Use when edits apply to new runs: the start Step stores the full definition in an Attribute, and later Steps read only that copy.
- **Read the latest definition.** If edits must reach running Flows, read the store in `Execute` at every state entry or transition evaluation, as an external call that can fail and retry. A newer version can rename or remove the current state or an awaited condition, so define compatibility rules or migrate the saved position between versions.

For parallel branches, use `GoToMany` to start them with a separate position in each branch's Step input. Bring branches together at a Join. Protect concurrent writes to shared state with an Attribute lock, or let each branch write its own data and merge it after the Join.

Anti-patterns:

- **One Channel per condition.** Channels are declared in code; condition names arrive at runtime. Use keys on the shared `ChannelMap`.
- **Actions or state changes in an RPC, in this interpreter pattern.** Keep the RPC to validation and publishing. Perform actions and update state in the interpreter Steps.
- **Flow ID and action name as the key for a repeated action.** The provider drops the second round as a repeat. Use the Flow ID and `StepExecutionID`, as in `claim-77/ExecuteClaimAction-5`: each round gets a new execution ID, and retries of that round keep it.

## Root Flow admission

Derived from: [Starting a Flow and ID reuse](../../../SKILL.md#starting-a-flow-and-id-reuse).

Start one domain-named root Flow directly from the application boundary.

- Use a stable Flow ID for the logical operation and a Request ID derived from the complete start request. Set a reuse policy from the [ID reuse table](../flow.md#id-reuse-policy) when the default does not fit the lifecycle.
- A retry of the same request reuses both identities. Under a policy that rejects the existing run, the same Flow ID with a different Request ID is another logical request, unless the domain intentionally routes commands to one coordinator. A deliberate reopen after close is a new request with a new Request ID.
- When Dex owns the triggering fact and retained Flow identity covers the required retry window, start directly; an extra admission store, such as a table, outbox, lease, or cache, adds no guarantee. An external authoritative transaction or a deduplication lifetime longer than the Flow's retention may need its own durable handoff. When the uniqueness key is not the Flow ID, route starts through a Flow whose ID is that key. Store request fingerprints only when they are real fields of the owning domain record.
- When the caller needs durable acceptance before completion, wait for the named admission Step, then read the domain record.

Full rules: [error-handling.md](../error-handling.md#start-identity-and-duplicate-starts).

## Entity Flow with Attribute Sync

Derived from: [Starting a Flow](../../../SKILL.md#starting-a-flow-and-id-reuse), [Locks](../../../SKILL.md#repeated-execution-snapshots-and-locks), [Runs and reads](../../../SKILL.md#runs-reads-and-outputs), [Attributes](../../../SKILL.md#attributes-loading-and-secrets).

One Flow per entity, whose Attributes the Attribute Store syncs into a SQL table for queries. Go folder: `entity-store`.

The plain Entity Flow is the same shape without the SQL table: one long-lived Flow per entity, with a Flow ID from the entity ID, state in Attributes, changes through short locked RPCs that can return the resulting state, and reads through the Client. When bursts would exceed the [lock wait or queue limits](../../../SKILL.md#repeated-execution-snapshots-and-locks), route changes through a Channel to one applying Step; it applies messages in the order Dex stored them and enforces any other business order, such as a sequence number. Go folder: `entity-flow`; in Rust, [data_storage/entity_flow](https://github.com/superdurable/dex/tree/main/examples/rust/src/data_storage/entity_flow).

- Use when an entity needs durable state and RPC updates, and the application needs database queries over latest state.
- The Flow ID is the entity ID. It becomes the table's primary key, or its key columns with a row key template.
- Mark the projected Attributes for sync, and select the Attribute Store in the Flow configuration at start.
- Update through a typed RPC that validates, then writes every projected Attribute. Read authoritative state from the Flow.
- The SQL table is an asynchronous latest-state projection, so a Flow decision reads the Flow's own state, not the table. Deleting an Attribute keeps the row and projects NULL.
- Define optimistic concurrency, deletion, retention, and open-Flow compatibility. See [attribute.md](../attribute.md#attribute-store-sync).

## Partitioned AttributeMap state

A single Attribute that grows rewrites its whole value on every write. Split it into bounded AttributeMap instances.

| | Sequentially chunked | Hash-partitioned |
| --- | --- | --- |
| Fits | append-only ordered history: messages, audit events, subscriber history | keyed records with direct lookup and update: profiles, account metadata |
| Contention | every append contends on the active chunk | independent per-partition locks; hot keys make hot partitions |
| Old data | archived chunks are immutable | any record can be updated |
| Fixed layout | chunk size | partition count and hash algorithm |

Neither creates server-side map pagination or a secondary index. The layout is persisted schema: changing it needs a migration or a new Flow version.

### Sequentially chunked AttributeMap

Derived from: [Default limits](../../../SKILL.md#default-limits), [Loading](../../../SKILL.md#attributes-loading-and-secrets), [Locks](../../../SKILL.md#repeated-execution-snapshots-and-locks).

Go folder: `sequentially-chunked-attribute-map`.

```text
state: Attribute { nextSequence, newestArchivedToken, oldestRetainedToken }
chunks: AttributeMap; instance "current" is the only mutable chunk

rpc appendRecord(record)       // locks state and chunks["current"]; loads chunks["current"]
    current.append(record)
    if current is full:
        chunks[zeroPadded(firstSequence)] = current     // archive, immutable
        chunks["current"] = empty
        state.newestArchivedToken = zeroPadded(firstSequence)
        bound the total:
            delete chunks[token] for each token past the count or age limit, by key,
                after archiving it elsewhere when the business must keep it
            state.oldestRetainedToken = oldest token still kept
    state.nextSequence += 1                             // all in one commit

rpc getPage(token)             // invocation option loads only chunks[token]
    if token is older than state.oldestRetainedToken: return page not found
    return records newest first, plus the next older token
           (no older token at state.oldestRetainedToken)
```

- Use it for a collection that can grow without a small business bound; a collection with a small bound fits in one Attribute.
- For a long-lived Flow, also bound the total by chunk count or age, because one value and a run's active state each have a [size limit](../../../SKILL.md#default-limits). Archiving, pruning, and recording the oldest retained token happen in one commit, as above.
- The `current` token is always valid; an empty `current` returns an empty page.
- Concurrent appends take the same lock on `current`. Retry only the invocation that returned a lock conflict.
- Updating old records needs another pattern or an index.
- When bursts exceed the RPC lock wait or queue limits, route appenders through an RPC that publishes to a Channel consumed by one writing Step, as in the [Idle Timer with Resolution](polling-and-timers.md#idle-timer-with-resolution), instead of having each RPC lock and rewrite `current`.

### Hash-partitioned AttributeMap

Derived from: [Default limits](../../../SKILL.md#default-limits), [Loading](../../../SKILL.md#attributes-loading-and-secrets), [Locks](../../../SKILL.md#repeated-execution-snapshots-and-locks).

Go folder: `hash-partitioned-attribute-map`.

```text
const PARTITION_COUNT = 16

partition(key):
    canonical = trim and lowercase key; reject empty or invalid input
    return "partition-" + format(versionedHash(canonical bytes) % PARTITION_COUNT)

rpc upsertProfile(profile)     // invocation options: lock and load chunks[partition(profile.email)]
    bucket = load that instance, or an empty dictionary
    bucket[canonical email] = profile
    write the instance back

rpc getProfile(email)          // invocation options: load only chunks[partition(email)]
    return bucket[canonical email] or not found
```

- The partition count and hash are persisted layout. Changing them needs a complete rehash or a new Flow version.
- Every writer uses the same instance-lock rule. Locks are cooperative.
- Retry an idempotent upsert after a lock conflict.
- For a map-wide invariant, use the singleton coordination lock in [attribute.md](../attribute.md#whole-map-coordination).
