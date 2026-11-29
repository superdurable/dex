# Dex SDK for TypeScript

## Flow state I/O

Applications write Flow state through typed RPCs. The Client does not expose
direct Attribute writes, Channel publication, or pending-message mutation. This
keeps each external state transition behind a Flow-owned method.

`Client.getAttributes` reads committed Attribute values without an RPC. Pass one
or more registered Attributes, or AttributeMap instances selected with
`attributeMap.instance(key)`. The call returns a typed tuple in read order, and
each element is `T | undefined`; `undefined` means the value is not set:

```typescript
const [status, note] = await client.getAttributes(
  "order-42",
  orderStatus,
  notes.instance("n1"),
);
```

- One FlowService request reads every key from the same committed state. No
  Worker runs, and writes staged by a running RPC or Step are not visible.
- The call reads the current run, or the latest run when none is open. A closed
  run stays readable until Dex purges it.
- Large values are hydrated through LoadBlobs and the BlobCache. Hard-delete
  Attributes are supported. On any error, the call returns no values.
- Each definition must be the exact object a Flow in the Client's Registry
  returns from `getPersistenceSchema`; otherwise the call throws
  `FlowDefinitionError` before contacting Dex. Duplicate reads and calls with no
  reads are rejected before contacting Dex.

To work with one exact run of a Flow ID, such as a child run whose run ID the
caller recorded, use `getFlowRunAttributes(flowId, runId, ...reads)`, the
optional `runId` of `describeFlow`, `waitForFlow`, and `invokeRPC`, and
`StopFlowOptions.runId`. They address that run even when a newer run exists. A
stop with a run ID never affects a newer run. A closed run rejects a stop with
`FlowNotActiveOrNotFoundError`, and a missing run rejects with the call's
not-found error. Since 1.45.17.

An RPC can stage `channel.delete(context, messageId)`. Set the decorator option
`isTransactional: true` when a missing ID must abort all other RPC writes.
Attribute locks already select transactional execution; Channel deletion requires
the explicit option.

## Declaring RPC methods

A Flow method becomes an RPC handler in one of two equivalent ways. Both store
the same `RPCOptions`, and Registry construction validates them with the same
checks and the same errors.

The `@rpc` decorator is the default when your build transforms stage-3
decorators, for example with `tsc`:

```typescript
class OrderStatusFlow implements Flow<string> {
  // getFlowType, getSteps, and getPersistenceSchema omitted.

  @rpc({ outputCodec: stringCodec })
  getOrderStatus(context: Context): RPCResult<string> {
    return { output: orderStatus.get(context) };
  }
}
```

Use `declareRPCMethod` when the runtime that loads the Flow module cannot
transform decorators. Node.js type stripping is one such runtime: it rejects a
decorator with `SyntaxError: Invalid or unexpected token`. Plain `node main.ts`
strips types by default on Node.js 22.18 and later and on Node.js 24.
`node --experimental-transform-types` also works on Node.js 22 and 24, but
Node.js 26 removes that flag. Declare the method right after the class, at module
top level, before constructing the Registry:

```typescript
class OrderStatusFlow implements Flow<string> {
  // getFlowType, getSteps, and getPersistenceSchema omitted.

  getOrderStatus(context: Context): RPCResult<string> {
    return { output: orderStatus.get(context) };
  }
}

declareRPCMethod(OrderStatusFlow, "getOrderStatus", { outputCodec: stringCodec });
```

- Pass the class and the method name as a string literal. The name must be a
  public class method that takes `Context` first. An instance field, such as an
  arrow function, is not on the prototype and is rejected with `TypeError`.
- Declare a method through the class that defines it. A method declared on a
  base class is an RPC of every subclass that inherits it, as `@rpc` on the base
  method would be. Naming a subclass for a method it only inherits throws
  `TypeError`, because the declaration would also change the base class and
  every sibling. To give one subclass its own RPC, override the method there and
  declare the override.
- Declare methods before constructing the Registry. A declaration made after a
  Registry is built has no effect on that Registry.
- Each method is declared once. Declaring it again, or declaring a method that
  already has `@rpc`, throws `TypeError`. One Flow may mix both forms on
  different methods.
- Client calls are unchanged: `client.invokeRPC(flow.getOrderStatus, flowId)`.

The runnable [decorator-free RPC example](../examples/typescript/decorator-free-rpc)
runs under `node --experimental-transform-types` with no build step.

## Dex Web Actions

Since 1.39.0, an RPC can declare an **Action**, which Dex Web offers to a person
on each run while its condition matches. Set `action` in the RPC options of
`@rpc` or `declareRPCMethod`:

```typescript
import { Action, AttributeMatch, rpc, whenAttributeMatches } from "@superdurable/dex";

// dex:input field-name:reason value-type:string source:user required:true description:"Reason"
@rpc({
  outputCodec: stringCodec,
  lockAttributes: [caseStatus.lock()],
  action: new Action({
    label: "Reject refund",
    requiredPermission: "refund.approve",
    condition: whenAttributeMatches(caseStatus, AttributeMatch.equalTo("awaiting-manager")),
  }),
})
rejectRefund(context: Context, input: RejectRefundInput): RPCResult<string> {
  if (caseStatus.get(context) !== "awaiting-manager") {
    throw new Error("the case is no longer awaiting a decision");
  }
  caseStatus.set(context, "rejected");
  return { output: `rejected: ${input.reason}` };
}
```

Registry construction validates the Action against the Flow's persistence
schema. The Worker then sends the Action permission mappings whenever a handler
writes a condition Attribute, and Client and SubFlow starts write the initial
`DexWorkQueuePermissions`, as Go Workers and Clients do. The condition is
optional; an Action without one is offered on every active run. The handler must
still check current state, because the condition does not authorize the call.
`dexcli visualize --schema-version 2.0` reads the declaration and the
`// dex:input` directives into the Flow Definition Graph. See the `Action` and
`whenAttributeMatches` TSDoc and the Dex Web reference for the rules.

## RPC state loading

RPCs receive ordinary Attributes and all Channel size metadata by default.
AttributeMap entries and pending Channel messages are opt-in:

```typescript
@rpc({
  loadAttributeMapInstances: [items.load("tenant-a")],
  loadChannels: [queued],
  loadChannelMaps: [byTenant],
})
snapshot(context: Context): RPCResult<Snapshot> {
  return { output: { messages: queued.pendingMessages(context) } };
}
```

Put an AttributeMap or ChannelMap directly in its plural load option when every
current instance is needed. Use the singular instance options for the less common
exact-instance case. A selected empty queue returns an empty array; reading an
unselected map entry throws **AttributeMapNotLoadedError**. An unselected pending-message
snapshot throws **ChannelMessagesNotLoadedError**.
Pending messages preserve FIFO order and include the server-assigned message ID.
The snapshot does not change after the handler stages a publish or deletion.

Loading controls which data reaches the Worker. **isTransactional** controls
atomic commit and Channel deletion validation. Attribute locks add isolation
only among cooperating Steps and RPCs using the same lock. Write-only publish
and delete operations do not require loading.

### Invocation-time map instances

Decorator `RPCOptions` remains the registration-time contract for timeout,
transactionality, locks, and fixed state loads. Use `invokeRPCWithOptions` when
the caller chooses an exact map instance at runtime:

```typescript
const result = await client.invokeRPCWithOptions(
  directory.upsertCustomerProfile,
  flowId,
  profile,
  {
    lockAttributeMapInstances: [profiles.lock(partitionName)],
    loadAttributeMapInstances: [profiles.load(partitionName)],
  },
);
```

The separate method avoids ambiguity with the positional `runId`. Selections are
additive, sorted, and deduplicated. Locking and loading are independent;
read-modify-write handlers need both for the same instance.

See the runnable [sequential chunking](../examples/typescript/src/patterns/sequentially-chunked-attribute-map)
and [hash partitioning](../examples/typescript/src/patterns/hash-partitioned-attribute-map)
patterns for complete call sites.

## Step and timeout-handler state loading

`StepOptions` provides the same five selections independently for `waitFor` and
`execute`: all AttributeMap instances, exact AttributeMap instances, Channels,
all ChannelMap instances, and exact ChannelMap instances. The methods receive
independent snapshots. Execute reads after the winning Wait consumes messages;
retries of one logical method call reuse its first snapshot.

`FlowTimeoutHandlerOptions` provides Execute-style timeouts, heartbeat detection,
retry, durability, Attribute locks, and the same state selections. Set it on
`StartFlowOptions` or `SubFlowOptions` only for a positive timeout using `HANDLER`.
Exhausted retries may proceed to a registered `Step<void>` using `voidCodec`;
read the final failure from `Context.recoveryError`.
Its `attemptProgress` is `StepAttemptProgress.NOT_STARTED` when no attempt ran the
handler, `NOT_COMPLETED` when an attempt may have run but none completed, or
`UNSPECIFIED` for an older Server. Treat `UNSPECIFIED` like `NOT_COMPLETED` and
reconcile possible external effects before repeating them.

```typescript
class TimeoutRecoveryStep implements Step<void> {
  public readonly inputCodec = voidCodec;

  public getStepType(): string {
    return "TimeoutRecoveryStep";
  }

  public execute(context: Context, _input: void): StepDecision {
    const failure = context.recoveryError;
    return forceFail(failure?.detail ?? "timeout recovery has no failure");
  }
}
```

This package targets Node.js 22 and 24. It provides strongly typed workflow
contracts and a Promise-based gRPC Client. The Client and Worker runtime use
`@grpc/grpc-js`. Blob caching uses the shared Rust DXBC implementation through
a Node-API addon.

Application values use `Codec<T>`. Flow, Step, RPC, Attribute, Channel, and Stream
definitions retain their input and output types. Client methods return Promise
because Node network I/O is asynchronous.

The Client uses `@grpc/grpc-js` directly. Rust is only the implementation
boundary for the shared BlobCache; TypeScript callbacks and network transport
stay in Node.

Omitted Step input codecs and RPC input/output codecs use JSON
(`JSON.stringify` / `JSON.parse`, no structural validation). Scalar wire kinds
still need `stringCodec`, `booleanCodec`, `int64Codec`, `doubleCodec`, or
`bytesCodec`. A `@rpc()` method with only `Context` and a `void` return stays a
procedure.

```typescript
class ApproveOrder implements Step<{ orderId: string }> {
  getStepType(): string {
    return "ApproveOrder";
  }

  waitFor(_context: Context, _order: { orderId: string }): Wait {
    return Wait.until(Timer.byDuration(1_000));
  }

  execute(_context: Context, order: { orderId: string }): StepDecision {
    return gracefulComplete(order);
  }
}

class Orders implements Flow<{ orderId: string }> {
  readonly approve = new ApproveOrder();

  getFlowType(): string {
    return "Orders";
  }

  getSteps() {
    return StepList.startStep(this.approve);
  }
}

const orders = new Orders();
const registry = new Registry([orders]);
```

Flows return all Steps once. Start with `StepList.startStep(step)` and append
heterogeneous Steps with `.otherSteps(...)`. Use
`StepList.withoutStartStep<void>(...)` for RPC-triggered Steps, or
`StepList.empty()` when the Flow has no Steps.
`Flow<StartInput>` only types the starting Step and `Client.startFlow()` input;
`StepList<StartInput>` enforces that relationship during type checking.
Non-starting Steps may use unrelated input types. `Flow` defaults to `void` for
Flows without a start input.

Steps are registered by `getStepType()`. Multiple instances of one class may
return different Step types in the same Flow; duplicate Step types fail
registration. `goTo`, `StepMovement.of`, `ExecuteFailure.proceedTo`,
`FlowTimeoutHandlerFailure.proceedTo`, and decision or RPC cancellation
selections accept a registered instance, `new StepRef("StepType")`, or a class.
A class must have exactly one registered instance; otherwise select an instance
or use StepRef. Instances match by identity and must belong to the containing
Flow, so a new instance of a registered class is rejected. Each instance retains
its own `inputCodec`, so a generic class can handle different input types in the
same Flow.

Registry validates declared execute-failure targets during construction. It also
rejects an execute-failure target whose built-in scalar input codec, such as
`stringCodec` or `doubleCodec`, differs from the failing Step's. It skips this
check when either Step omits `inputCodec` or uses any other codec. Timeout-handler
failure targets are validated when Flow start options are mapped.
Handler-created movements and cancellation selections, including StepRef
targets, are validated when the Worker applies the returned result; unknown Step
types and ambiguous classes raise `FlowDefinitionError` during registration or
start, and `InvalidStepResultError` for handler results. Errors include the Flow
and target details. StepRef contains only a Step type and cannot execute or
appear in a StepList. Its input is checked by the destination codec at runtime.
See the runnable [generic Step instances test](test/integ/step-instances-flow.ts).

`Worker.start()` synchronizes every registered Indexed Attribute with Dex
Server before opening task streams. Existing indexes
return immediately; failure or the default 120-second deadline aborts startup.
An indexed `AttributeMap` must provide one fixed `indexKey`.

### Migrating from push Workers

This breaking change ships in the next minor SDK release. Remove
`WorkerOptions.bindAddress`, `WorkerOptions.workerTarget`, `ClientOptions.workerTarget`,
and `FlowConfig.workerTarget`, including StartFlow and SubFlow overrides. Remove
uses of `Worker.workerTarget`, `WorkerTarget`, and `PullWorkerTarget`.
Workers always pull tasks and need only an outbound connection to the Dex Server.
Keep `WorkerOptions.pull` when customizing capacity or shutdown.

`Client.updateFlowConfig` preserves an active Flow's existing Worker target,
including when its configuration is empty. For an active Flow created with a
Worker address by an older SDK, keep the old Worker available until the Flow
finishes or migrate its target separately before removing the listener.

### Workers

Workers pull tasks from the Dex Server and need only an outbound connection.
Worker startup, Client Flow starts, and SubFlows use pull routing automatically.
Set `WorkerOptions.pull` to customize task capacity, registration, and shutdown;
omitting it uses the defaults described below.

```typescript
const worker = new Worker(registry, cache, {
  serverAddress: "dex.example:8801",
  pull: {
    maxConcurrentTasks: 8,
    reservedRpcTasks: 1,
    stopDrainTimeoutMs: 30_000,
  },
});
await worker.start();
const client = new Client(registry, cache, {
  serverAddress: "dex.example:8801",
});
try {
  await client.startFlow(flow, flowId, input);
} finally {
  await client.close();
  await worker.close();
}
```

This example uses plaintext gRPC. To reach a server over a network you do not
fully control, also set `flowServiceTls`; see [TLS](#tls).

The example's `cache` comes from `openBlobCache`. Open each cache directory
once, and share that cache between the Worker and the Client of the process.
Only one open cache may use a directory at a time, whether the two caches are
in one process or in two. Separate processes, such as two replicas of a Worker,
need separate directories. A restarted process can reuse its directory. Since
1.45.17, a failed cache write does not fail a Step, RPC, or Client call: the
SDK logs it with `console.warn` and uses the value it loaded from Dex. Since
1.45.17, a cache write that finds the same bytes already on disk keeps that
file.

After `await worker.start()`, call `await worker.waitPullRegistered({ timeoutMs: 10_000 })`
to wait until at least one STEP_AND_RPC stream and, when reserved, one RPC_ONLY stream have registered.
The wait also accepts an `AbortSignal` as `signal`. It is safe before startup and for concurrent
callers. It rejects with `PullRegistrationError` (slot kind in `queue` and original gRPC `cause`) if a permanent
rejection leaves a slot kind without another registered stream before readiness. Startup failures
and shutdown before readiness also reject the wait. Once registration succeeds, later waits
resolve even after shutdown.

Use `worker.pullRegistrationState().isReady` for ongoing probes. Snapshots include `queues`
with `queue`, `hasRegisteredStream`, and `lastPermanentError`. Readiness does not flap during
reconnects or transient errors. A permanent rejection without another registered stream makes
it false; re-registration clears that slot kind's error. Closing does not reset readiness.

Set `pull.stopOnPermanentStreamRejection: true` to drain and stop on such a permanent rejection
before or after readiness. It defaults to false, retaining indefinite retries. `worker.run()`
rejects with `PullRegistrationError` after draining. `start()` waits until one stream of each
slot kind has registered (since 1.45.7; earlier releases waited for the first stream of any kind)
and verifies the reported Server limit. If the Server permanently rejects every stream of a slot
kind before any of that kind registers, `start()` rejects with `PullRegistrationError` whatever this option says.
If the limit check fails, the Worker half-closes its streams so Dex returns any task it already
sent without consuming an attempt. Always call `close()`, which remains safe after `run()` returns.

A fixed Worker, whose `minOpenSlots` equals `maxConcurrentTasks`, keeps exactly
`maxConcurrentTasks` long-lived poll streams, one per execution slot. Each registers an empty
queue, its app Worker ID, every Flow type, and support for reserved-slot dispatch. A slot is ready
while idle and busy while its handler runs. Startup fails if an explicit value exceeds the limit
reported by the Server, naming the configured value and `matching.maxConcurrentTasksCap`.

Since 1.45.17, `maxConcurrentTasks` defaults to 100 (earlier releases used the logical CPU count),
and an unset `minOpenSlots` defaults to `min(maxConcurrentTasks, max(reservedRpcTasks + 1, cpuCount))`
(earlier releases used `maxConcurrentTasks`). A Worker with no options, or with only
`maxConcurrentTasks`, is adaptive when the derived floor is below the ceiling: it holds about the CPU
count of streams while idle and grows up to the ceiling. When the CPU count is at least the ceiling,
the derived floor equals the ceiling, so the Worker stays fixed. An unset `maxConcurrentTasks` is
clamped to the Server cap with a
warning, and the `minOpenSlots` and `reservedRpcTasks` defaults then come from the clamped value.
A Worker whose defaults may drop with that clamp opens one stream first and opens the others after
its acknowledgement. To keep the earlier behavior, set `maxConcurrentTasks` to
`os.availableParallelism()` and `minOpenSlots` to the same value.

`minOpenSlots` (since 1.45.7) below `maxConcurrentTasks` makes the Worker adaptive. It keeps
between `minOpenSlots` and `maxConcurrentTasks` slot streams open; both counts include
`reservedRpcTasks`. It doubles its Step-and-RPC streams, one batch at a time, when a task takes
the last idle one. Every 30 seconds it half-closes half of the idle surplus above the window's
peak busy count plus 25% headroom. An adaptive Worker clamps `maxConcurrentTasks` to the Server
cap with a warning. It treats `RESOURCE_EXHAUSTED` for a growth stream, or for a reconnect after
readiness, as a soft limit with no permanent error. While growth rejections persist, it sends at
most one growth batch per window. A soft-rejected floor or reconnect stream retries when another
registered stream of the Worker ends, or at the next window. It counts
handlers that still run after their stream ended against its capacity, so it never registers a
stream for a busy slot. `worker.pullSlotStreamState()` returns a snapshot of the streams, and
`NODE_DEBUG=dex` logs each grow and shrink. The state machine is specified in
`docs/design/adaptive-worker-slot-streams.md` and lives in `src/pull-slot-streams.ts`; the
real-server tests in `test/integ/pull-worker-adaptive.integration.test.ts` start their own
`dex-server-zd` from `DEX_SERVER_ZD_BINARY`.

`idleStreamsPerQueue` is deprecated, still
accepted, and has no effect. `queues` in readiness snapshots now contains slot kinds:
`STEP_AND_RPC`, followed by `RPC_ONLY` when a reservation is configured.

Each stream runs one task at a time and executes every task it receives.
The SDK never rejects a task for capacity. Flow type names must be unique within
one Dex Server. The SDK sends an upstream Pong every 20 seconds while a task runs
and stops before its final frame. This interval is internal and needs no Worker option.

The Worker rejects an unregistered Step or RPC by name. Dex retries that task
on another pull Worker without consuming a Step attempt, including when the
Flow was sticky to the rejecting Worker. If no connected Worker supports the
Step type, the Step stays queued until a Worker that supports it connects, the
Flow times out, or the Flow is stopped. An RPC caller receives the named error
after the Server's dispatch wait.

The default `appWorkerID` uses the first nonempty value from
`DEX_WORKER_INSTANCE`, `POD_NAME`, `HOSTNAME`, or the system hostname, followed by
eight random base32 characters. An override must identify one Worker process
uniquely and change after each restart. It must contain 1-63 ASCII letters,
digits, dots, underscores, or hyphens, and cannot equal a registered Flow type.

The Worker reconnects after transport failures. A broken connection cancels its
running task; that task's output is never sent on a later connection. A
Server-directed reconnect waits for the current task's final output before
half-closing, then opens a replacement after the Server ends the stream.
Startup reports protocol, index synchronization, and concurrency-limit failures.
An unreachable Server reports the gRPC failure as the startup error's `cause`.
Later poll failures are retried. A lower limit reported after a reconnect only logs a warning.
Any local stream failure, such as an oversized, malformed, or unencodable frame, resets the
stream with an HTTP/2 RST_STREAM instead of half-closing it. grpc-js and Node end a cancelled
stream cleanly before resetting it, so the SDK replaces that close on every registered poll stream.
This relies on @grpc/grpc-js internals, so the SDK depends on ~1.14.4. If it cannot reach a
stream's HTTP/2 stream at registration, it refuses the slot before any handler runs, and startup
fails with an error naming the installed grpc-js version. A task frame may be at most
`DEFAULT_GRPC_MAX_MESSAGE_BYTES` (32 MiB), or `WorkerOptions.grpcMaxMessageBytes` when it is set.
grpc-js always advertises gzip and deflate support, and the Worker accepts a compressed task
frame whose decompressed size is within that limit. Dex does not compress task streams. A
compressed frame that is malformed or decompresses past the limit resets the stream without
running a handler. When the Server itself ends a stream, grpc-js may answer with a clean end
of stream; Dex has already treated that stream's task as disconnected, and the Worker cancels
the running handler.

`Worker.close()` starts no new task. Idle streams immediately half-close their
request side. Busy streams let the handler finish, send its final output, then
half-close. Tasks arriving after stop begins are dropped without calling a handler,
before or after half-close. Streams keep reading until the Server ends them.
The drain timeout defaults to 30 seconds. If it expires while a handler still runs
and has not written its final output, the Worker resets that stream, cancels the
handler, and waits for it to return. A handler whose final output is already written
still half-closes. At the drain deadline the Worker also resets every half-closed
stream that the Server has not ended, such as after a network partition. A stream
whose final output the Server has not yet confirmed, by ending the stream or
assigning the slot's next task, gets a 5-second flush grace after the deadline, so
`close()` can return up to 5 seconds after the drain deadline. A Server-requested
reconnect uses the same timeout and grace. Dex treats a task dropped on a reset
stream as possibly run.
A handler that ignores cancellation can delay shutdown.

`StepOptions.waitForMethodTimeoutMs` and `executeMethodTimeoutMs` bound the two
handler calls. Timer and channel conditions determine how long a Step waits.

#### Reserved RPC capacity

Set `reservedRpcTasks` to the number of slots that accept only RPCs. The Server
sends Steps only to STEP_AND_RPC slots and can send RPCs to either slot kind.
When unset, one slot is reserved if the resolved task limit is at least two,
otherwise zero. Explicit zero opts out. With one slot and no explicit reserve,
Worker start warns once that RPCs may wait behind long-running Steps.
The value must be an integer at least zero and less than `maxConcurrentTasks`;
invalid values fail construction. Steps are never declined for capacity.

```ts
const pull: PullWorkerOptions = { maxConcurrentTasks: 8, reservedRpcTasks: 2 };
```

This configures six shared slots and two RPC-only slots. Reservation protects
capacity but does not guarantee latency when RPCs occupy all slots.
`pullReservedRpcDeclines` is deprecated and always returns zero. It remains
available after shutdown for source compatibility.

#### Named task queues

Set `PullWorkerOptions.taskQueue` to make a Worker pull one named task queue,
and `StartFlowOptions.taskQueue` to start a Flow on it. Only Workers of that
task queue run the Flow's Steps and RPCs, even when Workers of other task queues
register the same Flow type. Omitted means the default task queue. A SubFlow
inherits its parent's task queue unless `SubFlowOptions.taskQueue` names another;
`dex.default` selects the default task queue. One Worker pulls one task queue, so
run one Worker per task queue to serve several. A named task queue requires
Server protocol 5. See the doc comment of `PullWorkerOptions.taskQueue` for the
name rules and failure behavior.

```ts
const blueWorker = new Worker(registry, cache, { pull: { taskQueue: "blue" } });
await blueWorker.start();
await client.startFlow(orderFlow, "order-42", input, { taskQueue: "blue" });
```

### Canceling Step executions

A successful Step can cancel queued or active executions while continuing with
its normal decision:

```typescript
return withCancelingSteps(
  withCancelingSiblingSteps(
    goTo(RecordQuote, quote),
    QuoteCarrierA,
    QuoteCarrierB,
  ),
  GlobalQuoteTimeout,
);
```

`withCancelingSteps` selects every current execution of each registered Step
type. `withCancelingSiblingSteps` selects only executions whose
`Context.fromStepExecutionId` matches the current execution. Both helpers return
a new decision; repeated calls form a union, and Flow-wide selection wins for
the same Step type. Unregistered selectors produce an invalid Step result.

Dex resolves one snapshot after the current execution succeeds. Completed,
already-canceled, and absent targets are no-ops. Next Steps created by that
decision are outside the snapshot. Dex immediately applies the next or close
action; late decisions, writes, retries, and recovery Steps are discarded.

An RPC result may set `cancelingSteps` for Flow-wide selection. RPCs do not
support sibling selection because they have no Step execution lineage.

### Soft Flow timeout

An optional `Flow.handleTimeout` makes a positive timeout use handler policy by
default. It may be synchronous or async and returns a normal `StepDecision`:

```typescript
async handleTimeout(context: Context): Promise<StepDecision> {
  await notifyExpiration(context);
  return forceComplete("expired");
}

await client.startFlow(orders, "order-42", input, {
  timeoutMs: 30 * 60_000,
  timeoutPolicy: FlowTimeoutPolicy.HANDLER,
});
```

`FAIL` produces `FlowErrorType.FLOW_TIMEOUT` and fails the Flow; `CANCEL`
cancels it. The durable timer's deadline is preserved across Flow state
transfers. A zero or omitted timeout disables the
feature.

Opt an Attribute or AttributeMap into Attribute Store synchronization, then
select Server-configured Stores for the Flow:

```typescript
const email = new Attribute("customer-email", stringCodec)
  .syncToAttributeStore();
const config: FlowConfig = { attributeStoreNames: ["profiles", "audit"] };
```

Stores are asynchronous latest-state projections. Every enabled Attribute write
is sent to every selected Store. Deletion writes SQL `NULL`, and projection
failures do not roll back Flow Attributes. Omitting `attributeStoreNames`
preserves current targets; `attributeStoreNames: []` disables future
synchronization while retaining protocol presence.

Use `hardDeleteOnNull()` for short-lived secrets, such as API keys, that Dex
must be able to delete permanently:

```typescript
const apiKey = new Attribute("api-key", stringCodec).hardDeleteOnNull();
const vendorTokens = new AttributeMap("vendor-tokens", jsonCodec<VendorToken>())
  .hardDeleteOnNull();
```

Dex stores these values only in the Dex blob store, never in Flow history.
Deleting the Attribute or setting it to `null` or `undefined` permanently
deletes the stored value, and a deleted value reads as absent. Handlers receive
values inline, and the SDK never stores them in the local blob cache.

- Only string and object values are supported, including JSON values and byte
  arrays. Built-in numeric and Boolean codecs fail at definition time. Custom
  codecs that encode a number or Boolean fail when the value is written.
- A hard-delete definition cannot have an index or use
  `syncToAttributeStore()`. `Client.waitForAttributeMatch` rejects it before
  contacting Dex. Use the registered definition for initial Attributes.
- Writes require a Server with an enabled blob store and Server protocol
  version 3 or later. This SDK requires version 4 and checks the protocol
  before the first Client request of any method. The Worker fails a handler result that writes a
  hard-delete Attribute to an older Server.
- Each Flow keeps one stored copy per Attribute key and overwrites it in
  place. A Step or RPC attempt writes or deletes that copy before Dex commits
  its result. Retries, other Steps and RPCs, and Client reads can observe a
  write or deletion from an attempt that later failed. Concurrent writers to the
  same key may leave a value other than the last committed write.
- A failed `startFlow` or SubFlow start for an already-running Flow ID still
  overwrites the running Flow's value; a null initial value deletes it.
  Executions that reuse a Flow ID share the stored value.
- `timeTravel` does not restore a deleted value. Values remain until deleted
  or until the Flow is removed by retention and blob cleanup. Blob store
  backups or bucket versioning can retain copies.

### Declared lock requirements

Declare the lock that every write of an Attribute, or every publish to a
Channel, must hold. A `waitFor`, `execute`, or RPC handler that writes or
publishes without registering that lock fails with `MissingAttributeLockError`,
and Dex discards its buffered changes:

```typescript
const cartLock = new Attribute("cart-lock", booleanCodec);
const cartTotal = new Attribute("cart-total", doubleCodec).writesRequireLock();
const cartItems = new AttributeMap("cart-items", doubleCodec)
  .writesRequireAttributeLock(cartLock);
const cartEvents = new Channel("cart-events", stringCodec)
  .publishesRequireAttributeLock(cartLock);
```

Only locks in `StepOptions` and `RPCOptions` count; locks chosen for one call
do not. See
[Declared lock requirements](https://docs.superdurable.io/reference/server/runtime-data#declared-lock-requirements).

### Waiting and map inspection

`Wait.until`, `Wait.allOf`, and `Wait.anyOf` use unnamed Conditions by default.
Do not add Condition IDs merely because a Condition is nested in one of these
waits. Every Condition in `Wait.anyCombinationOf` needs a non-empty user ID;
the same Condition object may be reused across combinations.

`Client.waitForAttributeMatch` overloads target the current run and return the
decoded matched value. Build a match with one of the six `AttributeMatch`
factories. String and boolean support equality operators; integer and double
support every operator. JSON, bytes, null, non-finite doubles, and invalid
ordering reject before transport. Every AttributeMap and ChannelMap
instance must be non-empty and must not contain `/`. `AttributeMap.getMapSize`
and `getAllInstanceKeys` include buffered sets and deletes. The matching
`ChannelMap` methods are RPC-only, include buffered publishes, and omit empty
instances. Keys are decoded and sorted. Use
`forceCompleteIfChannelsEmpty(...)` for conditional completion.

Request IDs are optional for both waits. The Server does not read them for these
waits. `requestTimeoutMs` bounds the total SDK call across transport
reattachments; zero waits indefinitely. Request expiry throws
`RequestTimeoutError`. A caller disconnect releases its wait slot.

### Async handlers

`Step.execute`, `Step.waitFor`, and RPC methods may be `async` and return a
`Promise` of their result. Because the Worker runs on Node's single event loop,
an async handler that `await`s `Client` calls (`startFlow`, `waitForFlow`,
`invokeRPC`, ...) yields the loop, so the **same** Worker keeps serving other
tasks — including the child Flow or RPC you just started. One
Worker is enough; no sidecar Worker is needed.

```ts
async execute(context: Context, childId: string): Promise<StepDecision> {
  await client.startFlow(childFlow, childId, input);
  const result = await client.waitForFlow(childId, 5_000);
  const output = result.singleOutput(stringCodec);
  return gracefulComplete(output);
}
```

Synchronous handlers stay valid — returning a plain `StepDecision` / `Wait` /
`RPCResult` needs no change. Two rules keep the loop healthy:

- Never block the event loop from a handler (`Atomics.wait`,
  `child_process.spawnSync`). That freezes the Worker and defeats the point.
- A long `await client.waitForFlow(...)` holds the current task slot
  until it resolves or times out. Prefer a short timeout plus Step retry (or a
  timer-backed re-check) over one unbounded poll. `executeMethodTimeoutMs` /
`waitForMethodTimeoutMs` clock the full async handler duration.

### Step attempt deadline

`Context.deadline` is the absolute deadline supplied by the Dex Server for the
current `waitFor`, `execute`, or Flow timeout handler attempt. It is a `Date`
representing a UTC instant with millisecond precision, not a duration.
After checking for `undefined`, use `context.deadline.getTime() - Date.now()`
for the remaining milliseconds. The method timeout bounds each running attempt.
`RetryPolicy.totalDurationMs` is counted from the first hand-out to a Worker and
is checked only after an attempt fails to decide whether to schedule another retry.
It never ends a running attempt or shortens its deadline.
RPC handlers and tasks without a supplied deadline return `undefined`.

### Step progress and Streams

`AsyncContext.recordHeartbeat` always reports failures through its returned
Promise and never throws synchronously. The Promise rejects with `Error` when
the task is inactive, finished, cancelled, or its stream is closed; with
`TypeError` when the Context cannot record heartbeats; and with
`ValueMappingError` when the value cannot be encoded.

Annotate a Promise-returning Step handler with `AsyncContext` when it needs to
record progress. The heartbeat value argument is required. Passing `undefined`
explicitly sends a heartbeat without a Value and clears previously persisted
heartbeat details. Passing `null` sends a present JSON-null Value.

```typescript
async execute(context: AsyncContext, input: ImportInput): Promise<StepDecision> {
  const restored = context.hasLastHeartbeatValue()
    ? context.getLastHeartbeatValue(importCheckpointCodec)
    : undefined;

  for await (const page of remainingPages(restored)) {
    importedRows.write(context, page.rows);
    await context.recordHeartbeat(page.checkpoint, importCheckpointCodec);
  }
  return gracefulComplete();
}
```

Omitting the heartbeat codec uses JSON. Read a restored value with the same
codec used to record it. `hasLastHeartbeatValue()` distinguishes an absent Value
from a present JSON-null Value; both decode to `undefined`.

`Stream.write(context, value)` is synchronous and fire-and-forget. It validates
and encodes locally, then writes a frame to the current WaitFor or Execute gRPC
response stream. A handler may write any number of messages to the same or
different Streams. Dex attempts each append in call order, but Stream Store
failures are not returned to the handler. RPC and Flow timeout Contexts reject
Step Stream writes.

For text deltas, create one writer and pass its bound `write` method directly
to the producer:

```typescript
const progress = thinking.bufferedText(context, { flushIntervalMs: 500 });
await generateText(input, progress.write);
```

The defaults are one second and a soft 16 KiB UTF-8 threshold. Invocation
completion sends the tail before the final result or error. Chunks are
concatenated exactly. Retry does not restore unsent text or deduplicate emitted
batches.

External writes use `client.writeStream(flowId, stream, source, value)`. Source
must be non-empty, may contain `#`, and may repeat; every write appends a new
message. `Client.readStream` returns it as `StreamMessage.source`. Step writes
use `#<stepExecutionID>` as source metadata.

`Client.readStream` moves forward one message at a time and can long-poll.
`Client.listStreamMessages` returns a non-blocking newest-first retained page.
Pass the registered typed `Stream`, a positive page size, and an empty token for
the first page. Pass `StreamMessagesPage.nextPageToken` unchanged to read older
messages until it is empty. The server caps page size at 1000 by default. A
trimmed anchor returns an empty page, and newer concurrent writes do not enter
an existing older-page chain.

Step durability defaults to the Flow configuration and then sync. Regular
attempts default to two hours, heartbeat timeout defaults to one minute, and
retry total duration defaults to four hours. The SDK accepts non-negative
whole-second heartbeat timeout values, including two seconds, and leaves the
deployment-configured minimum to Dex Server. Async durability gives lower latency
and faster single Flows. Sustained throughput is about the same as sync durability.

Every TypeScript Flow and Step must return an explicit durable name from
`getFlowType()` or `getStepType()`. Class names are never used as fallbacks
because bundlers and minifiers may rename them.

`waitForFlow` hydrates every output-bearing completion before resolving. For a
multi-output Flow, select by Step identity and decode each value with its codec:

```typescript
const result = await client.waitForFlow(flowId);
const receipt = result.completions
  .find((completion) => completion.stepType === "ChargeCard")
  ?.decode(receiptCodec);
```

The completion array is read-only and keeps server collection order. Parallel
branch order is not deterministic. A no-output Flow returns an empty array;
`singleOutput` throws for zero or multiple completions. Every terminal status returns
a `FlowResult`; inspect `status`, `errorType`, and `errorMessage` for unsuccessful
completion.

SubFlows are normal, independently addressable Flows used as durable Conditions:

```typescript
public waitFor(_context: Context, input: ChargeInput): Wait {
  return Wait.until(SubFlow.run(this.chargeFlow, input));
}

public execute(context: Context, _input: ChargeInput): StepDecision {
  const receipt = SubFlow.getConditionResults(context).singleOutput(receiptCodec);
  return gracefulComplete(receipt);
}
```

`SubFlow.getFlowId(context, index)` remains available for a running `anyOf` loser.
`SubFlowOptions` configures timing, timeout policy, retry, initial target Attributes,
Flow config, Condition ID, and reuse. Parent completion does not cancel an unfinished SubFlow.

## Authentication

Set `ClientOptions.credential` and `WorkerOptions.credential` when Dex Server
authentication is enabled. Each FlowService call requests the current token.
Workers also send it during startup index synchronization, blob hydration, and
when opening pull task streams. A reconnect requests the token again. Omitted
credentials send no authorization metadata.

```typescript
import { Client, FileCredential, Worker } from "@superdurable/dex";

const credential = new FileCredential("/var/run/secrets/dex/token");
const worker = new Worker(registry, cache, { credential, pull: {} });
const client = new Client(registry, cache, {
  credential,
});
```

`FileCredential` reads the file at construction and checks its modification
time and size at most once per second. It trims surrounding whitespace and
rereads a changed file. Construction fails if the file is unreadable or empty;
later calls fail if it becomes unreadable or empty, instead of sending a stale
token. A custom credential may return a string or `Promise<string>` from
`token()`. Calls can ask for tokens concurrently. A thrown or rejected error
fails the call before contacting Dex and reports gRPC `UNAUTHENTICATED` with
the original error as its cause. Failed pull streams retry after 60–90 seconds.
File checks use small synchronous stat and read operations.

Use `ApiKeyCredential` when the application holds a long-lived API key and the
token endpoint issues short-lived access tokens for a supplied Dex server ID:

```typescript
import { ApiKeyCredential, Client, Worker } from "@superdurable/dex";

const credential = new ApiKeyCredential({
  tokenUrl: "https://auth.example.com/token",
  serverId: "dex-server-id",
  apiKey: process.env.DEX_API_KEY!,
});
const worker = new Worker(registry, cache, { credential, pull: {} });
const client = new Client(registry, cache, { credential });
try {
  await worker.start();
  await client.searchFlows("", 10);
} finally {
  await client.close();
  await worker.close();
}
```

The token URL must use HTTPS; HTTP is accepted only on localhost, 127.0.0.0/8,
or ::1. Token endpoint redirects are never followed. The constructor validates
settings without making a request. The first call exchanges the key. After 80%
of the token lifetime, the next call starts one shared refresh and immediately
returns the still-valid token. Failed refreshes wait at least five seconds
before another attempt while the cached token remains valid. Calls after expiry
wait for the shared exchange, which defaults to a 10-second timeout covering
connection and response. Set `exchangeTimeoutMs` to change it, or supply `fetch`
for a proxy or a test endpoint. The application owns an injected fetch client.

If Dex rejects a token with `UNAUTHENTICATED`, the credential discards it only
when it is still current. Unary Client and Worker calls then retry once with a
fresh token. Rejected pull streams reconnect immediately once with a fresh token;
a second rejection uses the Worker's 60–90 second backoff. Credential inspection
contains no secrets. Exchange errors redact the API key, cached and two most
recently issued access tokens, the failed response's access token, and JWT-shaped
substrings before truncating each endpoint error field to 200 characters. A
JWT-shaped substring has three or more base64url segments of at least 10 characters
each. The rule also applies to the token URL and can redact other text of that shape,
such as a long dotted host name. Raw transport causes are omitted. A single
credential is safe to share among concurrent Clients and Workers. The application
owns it; closing a Client or Worker does not close the credential. It holds no
persistent HTTP client or idle background task; an active exchange ends within
its timeout.

The bearer token travels as call metadata on the FlowService connection. That
connection is plaintext unless `flowServiceTls` is set, so use TLS whenever the
application reaches Dex over a network you do not fully control.

### TLS

Set `ClientOptions.flowServiceTls` and `WorkerOptions.flowServiceTls` to connect
to a TLS endpoint, such as a server behind a TLS-terminating gateway. Omitting
the option keeps plaintext gRPC, which suits a local `dexcli dev` server. Setting
it, even to `{}`, uses TLS 1.2 or newer, verifies the server certificate, and
offers HTTP/2 with ALPN h2. The Worker applies it to startup, blob hydration,
and its pull task streams. `FileCredential`, `ApiKeyCredential`, and custom
credentials send their tokens on the TLS connection unchanged.

```typescript
import { readFileSync } from "node:fs";
import { Client, FileCredential, Worker, type FlowServiceTlsOptions } from "@superdurable/dex";

const flowServiceTls: FlowServiceTlsOptions = {
  additionalRootCAsPem: readFileSync("/etc/dex/root-ca.pem"),
};
const credential = new FileCredential("/var/run/secrets/dex/token");
const serverAddress = "dex.example.com:443";
const worker = new Worker(registry, cache, { serverAddress, flowServiceTls, credential, pull: {} });
const client = new Client(registry, cache, { serverAddress, flowServiceTls, credential });
try {
  await worker.start();
  await worker.waitPullRegistered({ timeoutMs: 10_000 });
  await client.startFlow(flow, flowId, input);
} finally {
  await client.close();
  await worker.close();
}
```

- `additionalRootCAsPem` adds PEM root CAs, as a string or bytes, to the trust
  store that Node.js currently uses by default. Every default root stays
  trusted. Omit it when a public CA signs the server certificate. Without
  command-line flags, the default store is the bundled Mozilla roots plus
  `NODE_EXTRA_CA_CERTS`; flags such as `--use-system-ca` and `--use-openssl-ca`
  change it, and the SDK keeps their roots. A nonempty bundle must contain at
  least one parsable certificate.
- `serverName` overrides the address host for certificate verification, SNI,
  and HTTP/2 `:authority`. Set it only when the certificate name differs from
  the address host. It must be a DNS name or IP address without a port.
- With TLS, `serverAddress` must be `host:port`, `dns:///host:port`, or
  `dns://authority/host:port`. Other resolver schemes, such as `unix:`, work
  only with plaintext.
- A server that selects only http/1.1 through ALPN is rejected. Unlike the Go
  SDK, a server that negotiates no ALPN protocol is accepted; its certificate
  identity is still verified.
- An invalid address or TLS option makes the constructor throw `TypeError`.
  Connections open on demand, so certificate and handshake failures appear as
  `UNAVAILABLE` on the first Client call or as a `Worker.start` rejection.
- Prefer a DNS name. An IP address needs a matching IP SAN. Node.js 22 and 24
  send it as SNI with a DEP0123 warning, and Node.js 26 rejects IP SNI.
- The option does not affect the `ApiKeyCredential` token endpoint, which
  always uses HTTPS except on loopback.

## Errors

Client calls reject with concrete `DexServiceError` subclasses. Existing-Flow
reads (`describeFlow`, `getAttributes`, `getFlowRunAttributes`, `waitForFlow`,
and `timeTravel`) use
`FlowNotFoundError`; operations that require a running Flow use
`FlowNotActiveOrNotFoundError`. Start conflicts, worker failures, RPC lock contention,
and long-poll timeouts use `FlowAlreadyStartedError`,
`WorkerInvocationError`, `RpcLockConflictError`, and `LongPollTimeoutError`.
An update-class request rejected during Flow close cleanup uses
`FlowClosingError` with sub-status `FLOW_CLOSING`. Re-read the retained terminal
Flow state before deciding whether another action is needed.

RPCs also use this error when the target Flow cannot be found, including query-only
reads. A query-only RPC without locks, transactional execution, durable effects, or
Server-forced Update routing can read a retained terminal execution. At that confirmed
read boundary, this error means no readable target was found; return the application's
missing or unavailable result directly, without a lifecycle probe, a short timeout, a
retry, or historical Step-output decoding. Preserve other service and Worker failures.
For mutations and active-only RPCs, the error can mean either missing or closed and does
not prove that the requested action succeeded. RPC success does not prove that the Flow
is active.
Durable Step and Attribute waits reattach transparently instead of exposing
`LongPollTimeoutError`.

```typescript
try {
  await client.invokeRPC(orders.updateOrder, flowId, update);
} catch (error) {
  if (error instanceof FlowNotActiveOrNotFoundError) {
    // The Flow is missing or already closed.
  } else {
    throw error;
  }
}
```

Every service error retains `code`, `subStatus`, `detail`, `operation`,
`flowId`, and the original gRPC error as `cause`. `WorkerInvocationError` also
retains `workerCode`, `workerErrorType`, and `workerErrorDetail`. Registration,
serialization, and invalid handler returns use `FlowDefinitionError`,
`ValueMappingError`, and `InvalidStepResultError` instead of transport errors.

## Source layout

Public contracts are grouped by domain under `src/`. The root `src/index.ts`
is a barrel that re-exports the supported package API; applications should
continue importing only from `@superdurable/dex`.

- `codec.ts`: wire values and codecs
- `persistence.ts`: attributes, indexes, locks, and schemas
- `wait.ts`: channels, timers, conditions, and waits
- `step.ts`: Steps, movements, options, and decisions
- `rpc.ts`: typed RPC contracts and decorators
- `flow.ts`: Flows, registration, and validation
- `client.ts`: Promise-based FlowService Client
- `worker.ts`: Worker gRPC service and lifecycle
- `worker-dispatcher.ts`: typed callback dispatch and response mapping
- `invocation-context.ts`: invocation-scoped persistence and condition state
- `blob-cache.ts`: DXBC BlobCache contract and Node-API binding loader
- `gen/`: checked-in protobuf and grpc-js bindings

Serialized object values use wire encoding `json` for JSON and `raw` for raw bytes.
Internal Blob references are opaque. Hydration sends the owning Flow ID with
each reference, and the cache is isolated by `(flowId, blobRef)`.

Run `npm run build:native` once to stage the DXBC Node addon for the current
platform, then `npm test` for runtime contracts, `npm run typecheck` for strict
static contracts, and `npm run docs:check` for public API documentation. The
documentation check follows the actual exports of `src/index.ts` and requires
JSDoc for every public class, interface, type, overload, member, object-style
enum value, type parameter, input, and output; generated sources are excluded.
The comments appear in TypeScript language-service and IDE hovers.

Run `./run-integration-tests.sh` for all 58 IWF
compatibility scenarios against an isolated server-zd `dexcli dev` environment.
`DEX_INTEG_ENGINE=zd` remains accepted. Set `DEX_SERVER_ZD_BINARY` to reuse a
built `dex-server-zd`. After
changing `protos/dex.proto`, run `make generated-code` from the repository root
and commit every server and SDK output.

## Integration coverage

Run the complete integration suite with TypeScript source coverage:

```shell
npm run coverage:integration
```

The terminal report lists coverage per SDK source file and every uncovered
line. Open `coverage/index.html` for annotated source, or inspect
`coverage/coverage-summary.json` programmatically. `coverage/lcov.info` is the
report uploaded by CI. Generated protobuf code under `src/gen/` is excluded.

CI uploads the LCOV report to Codecov with GitHub OIDC, so no upload secret is
stored in this repository. The report uses the `sdk-typescript-integration`
flag and contributes to the TypeScript SDK component defined in the root
`codecov.yml`. After the first successful `main` upload, Codecov displays
project and patch coverage in its dashboard, GitHub checks, and PR comments.
The Actions run also publishes the complete HTML report as
`sdk-typescript-integration-coverage`.

`test/integ/flow-service-tls.integration.test.ts` starts its own
token-authenticated `dex-server-zd` behind a TLS-terminating proxy. It reads the
binary from `DEX_SERVER_ZD_BINARY`, which `run-integration-tests.sh` sets, and
creates its test CA with the `openssl` command.

The complete legacy IWF integration inventory lives under
[`test/integ`](test/integ/README.md). Its Flow fixtures retain the Java
suite's workflow behavior and its 58 assertions run against a real Dex server.

## Releases

The npm package is published as [`@superdurable/dex`](https://www.npmjs.com/package/@superdurable/dex).
After the initial bootstrap, publish a GitHub Release tagged
`sdk-typescript/vX.Y.Z`. The tag is the release version source of truth; CI
temporarily writes it to `package.json` and `package-lock.json` without
committing either file. The release workflow then runs type checks and tests,
inspects the tarball, and publishes through npm Trusted Publishing. Prerelease
versions use the `next` npm dist-tag; stable versions use `latest`.

Trusted Publishing can only be configured after the package exists. Bootstrap
the first version from a maintainer workstation with 2FA:

```shell
cd sdk-typescript
npm ci
npm run typecheck
npm test
npm pack --dry-run
npm login
npm publish --access public
```

Then open the package settings on npmjs.com and add a GitHub Actions trusted
publisher with organization `superdurable`, repository `dex`, workflow
`sdk-typescript-publish.yml`, no environment, and `npm publish` permission.
Future releases use short-lived OIDC credentials and require no `NPM_TOKEN`.
After verifying the first OIDC release, configure npm publishing access to
require 2FA and disallow token-based publication.

## Server protocol compatibility

Worker startup calls `GetServerInfo`, negotiates the highest common protocol,
synchronizes Attribute indexes, and then opens outbound task streams. The TypeScript
SDK interval is `[4,4]`. A Server must provide protocol 4. Missing information,
invalid or disjoint intervals, and RPC failures stop startup before polling.
The Client constructor stays lazy and performs no I/O. Every Client method
negotiates before its first request. Concurrent calls share negotiation and cache
the Server's answer; each call against an incompatible Server fails with a new
error. A negotiation transport failure rejects with the usual `DexServiceError`
and is retried on the next call. `waitForStepCompletion` and `waitForAttributeMatch`
bound negotiation by `requestTimeoutMs` and reject with `RequestTimeoutError`.
This SDK requires a Dex Server with protocol version 4
or later (server-zd newer than v0.1.16). Diagnostics include the reported Server
protocol interval and version. Against an older Server, upgrade the Server before
upgrading the SDK. A Server whose minimum protocol is above 4 needs a newer SDK.

The build generates the diagnostic SDK version from `package.json`, so the
runtime value follows the version stamped by the release workflow. The artifact
version does not participate in compatibility decisions.

## Search Flow runs

Searches return runs that match the query. Include `FlowType` when using shared
index slots, and keep the query and page size consistent across pages.
