# Error handling and recovery

Read this before you write any Client boundary: a Flow start, an RPC, a wait, cleanup, admission, or an external Stream write. Design each failure outcome with the happy path, then read the language's error-handling file for the exact error types.

A successful direct-state RPC write followed by a typed read-only RPC or a Client Attribute read needs no polling; see [client.md](client.md#read-after-write). A failed or ambiguous write still needs reconciliation.

## Classify at the decision boundary

Branch on the SDK's typed Dex errors; usually use a named status or sub-status only when no more specific type exists. Each SDK has its own error model, so never copy a catch pattern between SDKs.

## Error families an application handles

| Family | Meaning | Typical handling |
| --- | --- | --- |
| Flow already started | The reuse policy rejected a start, or a retry of the latest run's start had no ignore-already-started. | See [start identity](#start-identity-and-duplicate-starts). |
| Combined missing-or-inactive target | No readable target, or the target is closed for an operation that needs an active Flow. | Interpret by operation; see [closed-Flow races](#closed-flow-races). |
| Flow not found | No readable run. From DescribeFlow and the Client Attribute read. | Return the contract's not-found result. |
| Flow closing | A request, such as a transactional RPC, a wait, or a Channel publish, arrived while the Flow was closing and was not accepted. [Which requests](https://docs.superdurable.io/reference/server/runtime-client#requests-during-flow-close). | Read the terminal state, then decide. |
| RPC lock conflict | The lock wait or a waiter limit ran out before the RPC got its keys. | Retry with bounded backoff, or return busy. See [locks](attribute.md#locks). |
| Channel message not found | A pending-message delete or transactional move named a message no longer pending: consumed, deleted, or moved by an earlier attempt of this call. | Pass a stable RPC request ID so a retried move returns its recorded reply; otherwise reload the pending list. |
| Request timeout | A Client wait reached its caller-set timeout. | Not a Flow failure. See [waits](client.md#waits). |
| Flow definition error | A definition is not registered or does not match. | Local defect. |
| Value mapping error | A value cannot be encoded or decoded. | Local defect. |
| Service error | Any other remote failure. | Bounded retry or translation. |

### Capacity and rate limits

Capacity and rate limits fail with RESOURCE_EXHAUSTED, not INTERNAL, keeping the message and any retry-delay hint.

- Use the SDK's named status and details. Do not parse text.
- It is not always retryable. When it reports load, retry with backoff inside the caller's deadline, honoring a retry hint, unless SDK-managed retries already ran or used up the deadline. A Flow over its active-state budget, or a value over the size limit, fails again until it shrinks; see [default limits](../../SKILL.md#default-limits). A failed mutation's outcome can still be uncertain: reconcile through its stable identity before you repeat an effect.
- A pull Worker stream rejected with RESOURCE_EXHAUSTED is a registration problem; see [application.md](application.md#worker-registration-and-readiness).

### Indexed search limits

A search backend can cap index keys per type and indexed Keyword length. Both failures are design or deployment defects; never retry them.

- **Index capacity.** Only Worker startup registers indexes; over capacity, the Worker does not start. Fix the index key plan.
- **Keyword too long.** A StartFlow or RPC that writes an over-long indexed Keyword fails with INVALID_ARGUMENT and commits nothing, after the RPC handler ran. Validate or shorten the value first. Index long text as Text, or a short derived key.
- **Step results.** Such a value fails the attempt without retry, and the Step's failure policy applies. A recovery Step sees a value-too-large error type with the Attribute name in the detail.

Without a typed SDK error, these surface as a generic service error; do not branch on the detail text. Per-backend limits: [Server reference](https://docs.superdurable.io/reference/server/search).

## Start identity and duplicate starts

### StartFlow decides repeats

StartFlow resolves every start of a Flow ID, concurrent ones included, atomically by the [reuse policy and Request ID](flow.md#id-reuse-policy). Call it first, with no preflight read.

- Derive the Flow ID from the logical operation or resource.
- Give each logical start one stable Request ID, such as a stored operation ID or one derived from the complete request, and keep it across retries. Another logical start with the same Request ID, even with an identical payload, counts as a retry of the first.
- Starts are atomic per Flow ID only. To serialize starts across Flow IDs, start them from one owner Flow.

A stable Request ID alone does not suppress AlreadyStarted; also set ignore-already-started ([option names](https://docs.superdurable.io/reference/python/start-flow-options#flow-id-request-id-and-already-started)).

Handle each result:

- **Success.** An acceptance-only contract returns the accepted response from validated request fields and known initial values, with no wait. Success does not mean the work finished or that state is still initial.
- **AlreadyStarted.** A domain conflict unless the contract allows reuse. When the outcome needs existing business state, read it in this branch with a Client Attribute read or a typed read-only RPC, and verify the request identity or invariant before reporting success. Never retry a proven conflict forever or report it as unavailability.
- **Unknown acceptance** (transport failure or timeout). Retry boundedly with the same Flow ID, Request ID, and options, with no read first. Under a policy that starts a new run after close, a retry after a newer run started counts as a new request. Without a stable Request ID, claim no deduplication across calls. Report an unknown outcome when acceptance cannot be proven.

### Wait for a required business milestone

When the response must confirm that an operation finished, wait right after StartFlow succeeds or deduplicates, with the Attribute-match wait or the Step-completion wait. A deduplicated start does not skip the wait, and no read goes between. Publish the Attribute, or complete the Step, only after the milestone commits, such as a database row commit in Execute. Step completion returns no Step output and does not prove the Flow finished.

- Choose the smallest durable condition that proves the promise.
- Bound the wait by the caller's deadline. A wait timeout neither undoes the start nor proves failure: return pending or unknown, and never start a replacement.
- An Attribute wait needs an active Flow. If the Flow can close before the wait attaches, handle the wait error through authoritative business state.

### Admission after a fast close

When an API must return the first admission decision and the Flow can close quickly, wait for the admission Step or the Flow result, then read accepted state with a Client Attribute read or a typed read-only RPC. An active-only mutation RPC cannot be the only source of truth after closure.

### SubFlow start rejection

When Dex rejects a SubFlow start before the child begins, the parent Step's failure carries the rejection detail. Keep it visible in the failure route or recovery record, not replaced by a generic timeout or retry outcome. Branch on the error type, not the text.

## Closed-Flow races

For an operation that needs an active target, a not-active error proves only that no active target existed, not that the work succeeded.

1. Reconcile first from loaded domain state and operation invariants.
2. Call DescribeFlow only when the outcome depends on running versus completed versus missing, and nothing else tells you.
3. Skip the status call when every state leads to the same idempotent outcome.

| Need, for a known Flow ID | API |
| --- | --- |
| Status, type, start time of the latest run, or of one run by run ID | DescribeFlow; it does not wait. A missing Flow returns Flow not found. |
| Business state | Client Attribute read or typed read-only RPC |
| Terminal result and output | WaitForFlow |
| Find Flow IDs | SearchFlows |

Which RPC kinds need an active Flow: [RPCs](../../SKILL.md#rpcs) and [rpc.md](rpc.md#execution-modes).

### Terminal read RPC rule

Before you handle a not-active error from an RPC, check its registered options, invocation locks, and handler result. A business snapshot RPC with no locks, no transactional execution, and no durable effects reads the retained run directly; closure alone must not fail it.

Never add a `not-active -> WaitForFlow -> decode an earlier Step output` fallback to a business read. History is not the entity's read contract, and an intermediate Step output can omit later state.

Use WaitForFlow only for the terminal status or completion output, or to reconcile an inactive mutation that business state cannot settle. Use history only for diagnosis and operator recovery.

A Client Attribute read also reads a retained closed run, without a Worker; use it when the snapshot is only stored Attributes and exact AttributeMap instances. A missing Flow returns Flow not found, never the combined error.

### Missing query targets

At a business Get that reads through a confirmed query-only RPC or a Client Attribute read, map the combined missing-or-inactive error, or Flow not found, directly to the contract's not-found result. A retained closed run is readable there, so the error means no readable run exists.

- Do not follow it with WaitForFlow, DescribeFlow, search, history, a short timeout probe, or a retry to tell missing from closed.
- The RPC call reports not-found as the combined type even for a query; that does not make the query active-only.
- No readable run does not prove the entity never existed. Keep a retention or unavailable distinction when the contract needs one.
- Keep definition, value mapping, argument, Worker, and service errors visible. Do not map every read error to not found.

This applies only at a confirmed query-only boundary. Mutating, transactional, and locked RPCs can fail because a run closed; reason about them as above.

## Ambiguous mutations

After an ambiguous provider or Client mutation, reconcile authoritative state before you repeat an effect whose replay is not known to be safe. A StartFlow retry replays as in [start identity](#start-identity-and-duplicate-starts). Bound retries and keep repeated mutations idempotent.

An RPC retry is a new request, and can run the handler again, unless every attempt passes the same caller request ID where the SDK accepts one; see [RPCs](../../SKILL.md#rpcs) and [RPC request IDs](https://docs.superdurable.io/reference/server/runtime-data#rpc-request-ids). Make RPC handlers safe to repeat, or reconcile with a typed read before you retry a write.

## Best-effort output

When a Stream or progress write is explicitly best effort:

- Catch only service-backed failures, with the language's service-error type.
- Log sanitized identity and phase metadata, and continue the Flow.
- Let definition, validation, serialization, and programming failures surface.
- A RESOURCE_EXHAUSTED Stream write is retryable after a short delay when the node or Stream is full. A single message larger than the Stream allows never fits; do not retry it.
- A FAILED_PRECONDITION Stream call means the operator disabled the Stream Store.
- Stream data is never the record of business completion.

## Recovery error types

A recovery path receives the final failure that selected it: an Execute after exhausted WaitFor retries under the proceed-on-failure policy, a recovery Step chosen by an Execute failure route, or the recovery Step of an exhausted timeout handler.

- A Worker failure keeps the error type the Worker reported, such as an application error type.
- A Dex time limit (method timeout, heartbeat timeout, retry total duration) has an error type each Dex backend may spell differently. Never compare the error type with a fixed string.
- Use the SDK's timeout predicates on the recovery error where offered. A Worker API failure, such as an unreachable Worker, is not a method timeout.
- Otherwise record the detail and error type for operators, usually branch on error types the application or its provider libraries define, and treat unknown types as infrastructure failures.
- Name application error types so they cannot collide with Dex time-limit names.

### Attempt progress

The recovery error reports the furthest progress across all attempts of the failed method:

| Value | Meaning | Recovery may |
| --- | --- | --- |
| NOT_STARTED | No attempt ran the handler. | Repeat the side effect directly. |
| NOT_COMPLETED | Some attempt may have run; none completed. | Confirm the effect from authoritative state, or make the repeat idempotent, first. |
| UNSPECIFIED | Unknown, for example a failure recorded by an older Server. | Treat as NOT_COMPLETED. |

- Only SYNC methods can report NOT_STARTED. An ASYNC method always reports NOT_COMPLETED, because a node crash can roll back an ASYNC start whose handler may already have run, so ASYNC recovery always reconciles first.
- NOT_COMPLETED is conservative: a Worker disconnect after hand-out, or a failure reading the handler input, reports it even when the handler never started.
- A task a gracefully stopping Worker returns unrun reports nothing and consumes no retry.
- Keep a Step whose recovery relies on NOT_STARTED as SYNC.

## Diagnosis

Capture the Flow ID, run ID, run attempt, Flow type, SDK version, Server address, Worker build, and the last user operation. Then:

1. Check application and Worker logs for registration, handler, connection, codec, and blob errors.
2. Inspect the Flow in Dex Web: active Steps, pending reasons, routing, and history. See [web.md](web.md).
3. Use `dexcli flow summary`, `state`, `history`, or `inspect` for a bounded JSON view; add `--no-hydrate` when payloads are not needed or are sensitive.
4. Compare the active Step, Conditions, Attributes, pending Channels, Timers, and recent events with the intended graph.
5. When the cause is in Flow code, usually reproduce it with the smallest real-Server integration test.
6. Fix code or configuration before you decide whether an open run needs recovery.

| Symptom | Check |
| --- | --- |
| Step pending: waiting for a Worker | No Worker of the Flow type took it. Check Worker health, slot use, and scaling. |
| Step pending: waiting for a Worker that supports this Step type | Connected Workers lack that Step type. Deploy one that registers it. |
| Step pending: waiting for locks | Another Step or transactional RPC holds a lock. Find the holder and narrow lock scope. |
| RPC returns UNAVAILABLE | No Worker took it within the dispatch wait. |
| RPC returns FAILED_PRECONDITION naming the RPC | No connected Worker registers that RPC name. |
| Unknown Flow, Step, RPC, or resource | Compare the Worker registry and schema with the run's stable names. |
| Flow does not advance | Inspect WaitFor Conditions and pending Channel, Timer, or SubFlow state. |
| Repeated side effect | Inspect attempts and heartbeat checkpoints. Make Execute idempotent or add compensation. |
| Failure after Worker replacement | In-memory correctness state, incompatible codecs, removed Step types, or changed schemas. |
| Large value or hydration failure | Client and Worker blob cache configuration and matching codecs. |
| Lost progress in a UI | The UI treated a best-effort Stream as durable state. |
| Stale queue mutation | Reload pending messages. A consumed message ID cannot be reused. |

## Operator recovery

During diagnosis, do not stop, time travel, clone fork, publish, invoke, edit, delete, or skip a Timer unless the user asks. Before each mutation the user asked for:

- resolve the exact current run and run attempt;
- explain the expected state change;
- use an application RPC or one explicit dexcli operation, with its confirmation flag;
- re-inspect the Flow afterward.

CLI success fields such as `updated` or `skipped` acknowledge acceptance only; see [client.md](client.md#read-after-write).

Time travel (reset):

- Use it after a code fix, when replaying from a safe Step boundary will not duplicate an unprotected side effect.
- Keep the original Flow ID and operation identity, and reconcile provider objects and accepted writes first; IDs created after the point can change ([IDs across repeats](../../SKILL.md#ids-across-repeats)).
- It cannot add a missing method boundary or rewrite the original start options. Decide whether replaying later writes is safe before you skip them.
- Available points and what it restores: [time travel reference](https://docs.superdurable.io/reference/server/runtime-client#time-travel).

Clone fork:

- It creates a new Flow, with its own Flow ID, from another run's state at a point. It copies the Attributes, pending Channel messages, Steps, and waits of that point, not history. The source keeps running.
- Keep the new Flow ID, Request ID, and options stable across retries.
- Steps running at the point run again in the new Flow. Decide per effect: key it by the new Flow ID when the fork must make its own effect; keep the source's key when the fork must not repeat an effect the source made.

| Need | Use |
| --- | --- |
| Return the same Flow to an earlier point after a fix | Time travel |
| Keep the original Flow running and branch a new one | Clone fork |
| Try another path from a past point and keep the original | Clone fork |
| Start a Flow from fresh input with no source state | StartFlow |

When Workers pick Flows by task queue, such as for an agent session, give the fork its own task queue, and fork an agent session with the agent session fork, not a raw clone fork.

SubFlow reset policy: a restored or copied Step may wait on a SubFlow Condition, and the policy decides whether that wait attaches to the original child, restarts it, fails, or rejects the call. A restart repeats the child's start, so the child's external effects need idempotency keys. Pick the policy explicitly when the default does not fit; see [time travel](https://docs.superdurable.io/reference/server/runtime-client#sub-flows-across-a-time-travel) and [clone fork](https://docs.superdurable.io/reference/server/runtime-client#sub-flows-across-a-clone-fork). Clone fork details: [reference](https://docs.superdurable.io/reference/server/runtime-client#clone-fork).

Validate a fix against the real failed history when safe:

1. Deploy the Worker with the corrected code.
2. Time travel the failed Flow to the last safe point before the failure.
3. Let it replay and continue.
4. Re-inspect the new run attempt and its durable state.

Do not cross an external side effect unless it is idempotent, compensated, or explicitly safe to repeat. If no safe boundary exists, add an explicit recovery or compensation Step. Do not replace the business resource or Flow ID just to escape a failed history.
