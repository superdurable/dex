# Java primitives

Skeletons omit imports. Option lists and defaults are in the
[Java Developer reference](https://docs.superdurable.io/reference/java/).

## Flow and Steps

```java
public class OrderFlow implements Flow<OrderRequest> {
    public final Attribute<String> orderStatus = Attribute.define(
            "order-status",
            String.class,
            new AttributeIndex(AttributeIndex.Type.KEYWORD, "keyword1"));
    public final Attribute<Long> orderRevision = Attribute.define("order-revision", Long.class);
    public final AttributeMap<String> orderNotes = AttributeMap.define("order-notes", String.class);
    public final Channel<String> approvals = Channel.define("order-approvals", String.class);
    public final Stream<String> progress = Stream.define("order-progress", String.class, 1L << 20);

    private final PaymentService payments;
    private final AwaitApproval awaitApproval = new AwaitApproval();
    private final ChargePayment chargePayment = new ChargePayment();
    private final RecordChargeFailure recordChargeFailure = new RecordChargeFailure();

    public OrderFlow(PaymentService payments) {
        this.payments = payments;
    }

    @Override
    public StepList<OrderRequest> getSteps() {
        return StepList.startStep(awaitApproval).otherSteps(chargePayment, recordChargeFailure);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(orderStatus, orderRevision, orderNotes, approvals, progress);
    }

    final class AwaitApproval implements Step<OrderRequest> {
        @Override
        public Class<OrderRequest> getInputType() {
            return OrderRequest.class;
        }

        @Override
        public Wait waitFor(Context context, OrderRequest order) {
            return Wait.anyOf(
                    approvals.forOne(),
                    Timer.byDuration(Duration.ofHours(24), "approval-deadline"));
        }

        @Override
        public StepDecision execute(Context context, OrderRequest order) {
            if (context.hasTimerFired()) {
                return StepDecision.forceFail("approval deadline expired");
            }
            List<String> approvers = approvals.getConditionResults(context);
            orderStatus.set(context, "approved by " + approvers.get(0));
            return StepDecision.goTo(ChargePayment.class, order);
        }
    }
    // ChargePayment and RecordChargeFailure: see "StepOptions" and error-handling.md
}
```

- A Flow whose Steps only RPCs start uses `StepList.withoutStartStep(...)`.
- Omit `waitFor` when the Step needs no wait; `Wait.skipImmediately()` is the
  explicit form.

## Waits and Conditions

| Need | Java |
| --- | --- |
| One Condition | `Wait.until(condition)` |
| First ready of several | `Wait.anyOf(c1, c2, ...)` |
| All of several | `Wait.allOf(c1, c2, ...)` |
| First complete group | `Wait.anyCombinationOf(ConditionCombination.of(c1, c2), ConditionCombination.of(c3))` |
| No wait | `Wait.skipImmediately()` or omit `waitFor` |

- Condition factories: `channel.forOne()`, `forN(n)`, `atLeast(n)`, `atMost(n)`,
  `range(min, max)`; `channelMap.forOne(instance)` and friends;
  `Timer.byDuration(duration)`; `SubFlow.run(ChildFlow.class, input[, options])`.
- Channel, ChannelMap, and Timer factories have an overload taking a
  condition ID; a SubFlow takes it from
  `SubFlowOptions.newBuilder().conditionId(...)`. Give an ID to every
  Condition inside `anyCombinationOf`, and to a Timer that `skipTimer`
  targets by ID. Leave others unnamed; `execute` never reads results by ID.
- Read results in `execute` from the same invocation's `Context`:
  `channel.getConditionResults(context)`, `context.hasTimerFired()` (or the
  index overload), `SubFlow.getConditionResults(context)`.

## Step decisions

| Decision | Java |
| --- | --- |
| Next Step | `StepDecision.goTo(StepClass.class, input)` |
| Fan out | `StepDecision.goToMany(StepMovement.of(A.class, a), StepMovement.of(B.class, b))` |
| End branch, Flow stays open | `StepDecision.deadEnd()` |
| Complete when siblings finish | `StepDecision.gracefulComplete(output)` |
| Complete now | `StepDecision.forceComplete(output)` |
| Complete if queues empty | `StepDecision.forceCompleteIfChannelsEmpty(output, fallbackMovement, channels...)` |
| Fail | `StepDecision.forceFail(reason)` |

- `StepMovement.of(StepClass.class, input, stepOptions)` overrides options for
  that one execution.
- `.withCancelingSiblingSteps(X.class)` cancels executions of `X` started by
  the same predecessor; `.withCancelingSteps(X.class)` cancels every execution
  of `X`. These varargs methods raise an unchecked-generics warning; suppress
  it locally.

## StepOptions

Override `getStepOptions()` on the Step. WaitFor and Execute have separate
timeouts, retries, durability, locks, and loads.

```java
@Override
public StepOptions getStepOptions() {
    return StepOptions.newBuilder()
            .executeMethodTimeout(Duration.ofSeconds(30))
            .executeRetry(RetryPolicy.newBuilder().maximumAttempts(5).build())
            .executeDurability(StepDurability.SYNC)
            .addExecuteLock(AttributeLock.of(orderStatus))
            .onExecuteFailureProceedTo(RecordChargeFailure.class)
            .build();
}
```

- Timeouts: `waitForMethodTimeout`, `executeMethodTimeout`, `heartbeatTimeout`
  ([defaults](https://docs.superdurable.io/reference/java/step-options#defaults)).
  The Server enforces a minimum heartbeat timeout.
- Retries: `waitForRetry`, `executeRetry` with `RetryPolicy.newBuilder()`
  (`initialInterval`, `backoffCoefficient`, `maximumInterval`,
  `maximumAttempts`, `totalDuration`).
- Failure routes: `onExecuteFailureProceedTo(Recovery.class)` and
  `waitForFailure(WaitForFailurePolicy.PROCEED)`; see
  [error-handling.md](error-handling.md).
- Durability: `waitForDurability` and `executeDurability` take
  `StepDurability.DEFAULT`, `SYNC`, or `ASYNC`. A Flow-wide default goes in
  `StartFlowOptions.newBuilder().configOverride(FlowConfig.newBuilder().stepDurability(...).build())`.
- Locks: `addWaitForLock` / `addExecuteLock` with `AttributeLock.of(attribute)`
  or `AttributeLock.of(attributeMap, instance)`.
- Loads: `addWaitForLoad*` / `addExecuteLoad*` for AttributeMaps, AttributeMap
  instances, Channels, ChannelMaps, and ChannelMap instances.

## Attributes

```java
public final Attribute<String> email = Attribute.define("email", String.class).syncToAttributeStore();
public final Attribute<String> apiKey = Attribute.define("api-key", String.class).hardDeleteOnNull();
```

- Handler access: `attribute.get(context)`, `set(context, value)`,
  `delete(context)`. Maps add the instance key:
  `orderNotes.get(context, "n1")`, `set(context, "n1", value)`,
  `getMapSize(context)`, `getAllInstanceKeys(context)`.
- Index with `new AttributeIndex(type, genericKey)`, such as
  `AttributeIndex.Type.KEYWORD` and `keyword1`.
- `syncToAttributeStore()` projects to the stores named in
  `FlowConfig.newBuilder().attributeStoreNames(...)`. Jackson property names
  of an AttributeMap DTO become the store's columns.
- Pass a `hardDeleteOnNull()` value at start with
  `StartFlowOptions.newBuilder().addAttribute(flow.apiKey, value)`. It allows
  only string and object values; `waitForAttributeMatch` rejects it.
- Map instance keys are non-blank and contain no `/`.

## Channels

```java
public final ChannelMap<String> tenantCommands = ChannelMap.define("tenant-commands", String.class);
```

- Publish from a handler: `approvals.publish(context, value)`,
  `tenantCommands.publish(context, instance, value)`. The Client has no direct
  publish; use an RPC.
- With a load (`addExecuteLoadChannel`, or `@RPC(loadChannels = ...)`):
  `pendingMessages(context)`, `findPendingMessage(context, id)`,
  `delete(context, messageId)`, `size(context)`.

## RPCs

```java
@RPC
public void approveOrder(Context context, String approver) {
    approvals.publish(context, approver);
}

@RPC
public RPCResult<String> getOrderStatus(Context context) {
    String status = orderStatus.get(context);
    return RPCResult.of(status == null ? "new" : status);
}

@RPC(lockAttributes = {"order-revision"})
public RPCResult<Long> addOrderNote(Context context, OrderNote note) {
    orderNotes.set(context, note.noteId(), note.text());
    Long current = orderRevision.get(context);
    long revision = (current == null ? 0L : current) + 1L;
    orderRevision.set(context, revision);
    return RPCResult.of(revision);
}

@RPC
public RPCResult<String> requestReport(Context context, Integer pages) {
    return RPCResult.of("accepted", StepMovement.of(RenderReport.class, pages));
}
```

Calling an RPC:

```java
OrderFlow stub = client.newRpcStub(OrderFlow.class, flowId);
client.invokeRPC(stub::approveOrder, "alice");
String status = client.invokeRPC(stub::getOrderStatus);
```

- `@RPC` options: `name`, `timeoutSeconds`, `lockAttributes` (Attribute names),
  `lockAttributeMaps` (`@RPCAttributeMapLock(attribute = ..., instance = ...)`),
  `isTransactional`, and loads (`loadAttributeMaps`,
  `loadAttributeMapInstances` as `"MapName/instance"`, `loadChannels`,
  `loadChannelMaps`, `loadChannelMapInstances`).
- Locks and loads chosen at call time go in `RPCInvokeOptions` and the
  matching `invokeRPC` overload. For read-modify-write of one map instance,
  lock and load the same instance:

```java
client.invokeRPC(stub::appendSummary, line, RPCInvokeOptions.newBuilder()
        .addLockAttributeMapInstance(orderFlow.orderNotes, bucket)
        .addLoadAttributeMapInstance(orderFlow.orderNotes, bucket)
        .build());
```

- `RPCResult.of(output, movement)` starts a Step. An RPC has no siblings, so
  cancel with `.withCancelingSteps(X.class)` (Flow-wide).
- Keep RPC handlers short and free of external calls; put external work in a
  Step the RPC's movement starts.

## Streams

```java
// inside execute
BufferedTextStream writer = BufferedTextStream.create(context, progress);
writer.write("page " + page + " rendered\n");
```

- `stream.write(context, value)` sends one message at once. Use
  `BufferedTextStream` for text deltas such as model tokens: one writer per
  invocation; it flushes when the handler finishes.
- Readers: `client.readStream(flowId, stream, resumeToken, timeout)` for
  forward long-polling, `client.listStreamMessages(flowId, stream, pageSize,
  beforePageToken)` for newest-first pages. Pass tokens back unchanged.
- External writers: `client.writeStream(flowId, stream, source, value)`.

## Timers

`Timer.byDuration(duration[, conditionId])` returns a durable Condition. Never
use `Thread.sleep` for business time. `client.skipTimer` fires a pending Timer
early.

## SubFlows

```java
static final class StartShipment implements Step<String> {
    private static final SubFlowOptions OPTIONS = SubFlowOptions.newBuilder()
            .timeout(Duration.ofHours(1))
            .build();

    @Override
    public Class<String> getInputType() {
        return String.class;
    }

    @Override
    public Wait waitFor(Context context, String orderId) {
        return Wait.until(SubFlow.run(ShipmentFlow.class, orderId, OPTIONS));
    }

    @Override
    public StepDecision execute(Context context, String orderId) {
        FlowResult shipment = SubFlow.getConditionResults(context);
        if (shipment.getStatus() != FlowStatus.COMPLETED) {
            return StepDecision.forceFail("shipment ended " + shipment.getStatus());
        }
        return StepDecision.gracefulComplete(shipment.getSingleOutput(String.class));
    }
}
```

- `SubFlow.getConditionResults(context[, index])` returns a `FlowResult`;
  check `getStatus()` before decoding output. `SubFlow.getFlowId(context[, index])`
  returns the child Flow ID.
- Set the child timeout, timeout policy, and reuse policy in `SubFlowOptions`.

## Flow timeout handler

Override `handleTimeout(Context)` and set the timeout in
`StartFlowOptions.timeout`. Configure the handler's retries, locks, loads, and
failure route with `FlowTimeoutHandlerOptions`.

```java
@Override
public StepDecision handleTimeout(Context context) {
    orderStatus.set(context, "timed-out");
    return StepDecision.forceFail("order deadline expired");
}
```

## Heartbeats, cancellation, and invocation data

```java
@Override
public StepDecision execute(Context context, Integer pages) {
    BufferedTextStream writer = BufferedTextStream.create(context, progress);
    int firstPage = context.hasLastHeartbeatValue()
            ? context.getLastHeartbeatValue(Integer.class)
            : 0;
    for (int page = firstPage; page < pages; page++) {
        if (context.isCancellationRequested()) {
            return StepDecision.deadEnd();
        }
        try {
            Thread.sleep(100);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return StepDecision.deadEnd();
        }
        writer.write("page " + page + " rendered\n");
        context.recordHeartbeat(page + 1);
    }
    return StepDecision.gracefulComplete(pages);
}
```

- `context.recordHeartbeat(checkpoint)`; the next attempt reads it with
  `getLastHeartbeatValue(type)`. Record a checkpoint only after the work it
  describes is complete or safe to repeat.
- `Context` also has `getFlowId()`, `getRunId()`, `getStepExecutionId()`,
  `getAttempt()`, and `getFirstAttemptAt()`.
- `context.recordEvent(name, value, Type.class)` adds a business milestone to
  Flow history.
- `setStepExecutionLocal` passes a value from `waitFor` to `execute` of the
  same Step execution. For an absent key, `getStepExecutionLocal` returns
  `false` for `Boolean`, zero for numeric types (boxed or primitive), and
  `null` otherwise, so a null check is no presence test for those types.

## Client

Every Client call blocks.

| Need | Java |
| --- | --- |
| Start | `client.startFlow(flow, flowId, input[, StartFlowOptions])` returns the run ID |
| Idempotent start | `StartFlowOptions.newBuilder().requestId(stableId).ignoreAlreadyStarted(true)` |
| Call an RPC | `client.invokeRPC(client.newRpcStub(Flow.class, flowId)::method, input)` |
| Read committed Attributes | `client.getAttributes(flowId, reads...)` |
| Wait for a value | `client.waitForAttributeMatch(flowId, attribute, AttributeMatch.greaterThan(0L), options)` |
| Wait for a Step | `client.waitForStepCompletion(flowId, StepExecutionId.of("ChargePayment"), options)` |
| Wait for the end | `client.waitForFlow(flowId[, timeout])` |
| Current status | `client.describeFlow(flowId)` |
| Search | `client.searchFlows(query, pageSize)` |
| Stop | `client.stopFlow(flowId[, StopFlowOptions])` |

- `stopFlow` throws `FlowNotActiveOrNotFoundException` when no run is active
  and `FlowClosingException` while the Flow closes; catch both as already
  stopped, and read the terminal state when the outcome matters.
- Start options also set the timeout, ID reuse policy, initial Attributes,
  and config override.
- Never set a positive `startDelay`; the Server rejects it. To delay the first
  work, the start Step waits on a Timer.

## Client Attribute reads

```java
AttributeValues values = client.getAttributes(
        flowId,
        orderFlow.orderStatus,
        orderFlow.orderNotes.instance("summary"));
Optional<String> status = values.get(orderFlow.orderStatus);
Optional<String> summary = values.get(orderFlow.orderNotes.instance("summary"));
```

- Pass varargs or a `List<AttributeRead<?>>`. `attributeMap.instance(key)`
  selects a map instance.
- `AttributeValues.get` returns the decoded object without copying it; copy a
  mutable value before you change it.
- `get(read)` returns `Optional`: unset and stored `null` are empty; `""`,
  `0`, and `false` are present. A read not in the call throws.
- A missing Flow throws `FlowNotFoundException`; a closed Flow stays
  readable until purge.

## Patterns in Java

| Pattern | Java shape | Example package |
| --- | --- | --- |
| Static parallel Steps | `goToMany(StepMovement.of(A.class, x), StepMovement.of(B.class, x))` | `patterns/parallel` |
| Dynamic parallel Steps | build `StepMovement<?>[]` from input | `patterns/parallel` |
| Await all Steps | `goToMany(join.fork(context, workers, round -> StepMovement.of(Await.class, round)))`; each worker returns `join.endBranch(context, round, result)`; the join Step waits `join.forAllBranches(round)` | `patterns/parallel` |
| First win | winner returns `.withCancelingSiblingSteps(Same.class)` | `patterns/parallel` |
| Parallel SubFlows | `Wait.allOf(SubFlow.run(...), ...)` | `patterns/parallelsubflows` |
| Polling with WaitFor Timer | `waitFor` returns a Timer; `execute` checks once and returns `goTo` to the same Step with the next round | `patterns/pollingwithtimer` |
| Polling with long-running Step heartbeat | see [below](#polling-an-external-job) | `patterns/polling` |
| Cron, reminder, Idle Timer (Inactivity tracker) | Timer raced with Channels in `Wait.anyOf` | `patterns/cron`, `patterns/reminders`, `patterns/inactivenesstracker` |
| Idle Timer with Resolution (Inbound event loop) | RPCs publish; one Step waits on `Wait.anyOf(replies.atLeast(1), resolutions.forOne(), Timer)`, appends to the transcript, and loops back; the closing Steps return `StepDecision.forceCompleteIfChannelsEmpty` on `replies` with a fallback to the waiting Step ([rules](../core/patterns/polling-and-timers.md#idle-timer-with-resolution)) | `patterns/inboundeventloop` |
| Execute recovery | `onExecuteFailureProceedTo(Recovery.class)` | `patterns/recovery` |
| Fail fast on permanent errors | `execute` routes a confirmed permanent provider error instead of throwing into retry | `patterns/failfast` |
| WaitFor recovery | `waitForFailure(WaitForFailurePolicy.PROCEED)` plus `context.waitForMethodFailed()` | `primitives/proceedonwaitfailure` |
| Manual recovery | recovery Step waits on retry and skip Channels | `patterns/intervention` |
| Graceful timeout | `handleTimeout` plus `StartFlowOptions.timeout` | `patterns/timeout` |
| Drain internal Channel | side Step loops until a final marker | `patterns/drainchannels` |
| Drain external publishing | [below](#drain-an-externally-published-queue); the controller starts with `.idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)`, a per-message `.requestId(...)`, and `.ignoreAlreadyStarted(true)`; on `FlowAlreadyStartedException`, publish through an RPC with `RPCInvokeOptions` and a per-message request ID where the installed SDK has it | `patterns/drainchannels` |
| Control Long-Running Work | RPCs write batch size and stop Attributes; each batch reads them first | `patterns/controllongrunningwork` |
| Wait for Step completion | `client.waitForStepCompletion` after start | `patterns/waitforstepcompletion` |
| Wait for Attribute match | locked revision Attribute plus `waitForAttributeMatch` | `products/jobpost` |
| Stream progress | `BufferedTextStream` plus `client.readStream` | `primitives/stream` |
| Entity Flow with Attribute Sync (Entity store) | long-lived RPC-driven Flow per entity | `patterns/entitystore` |
| Entity Flow | one long-lived Flow per entity, locked RPCs, Client reads | `patterns/entityflow` |
| Child Flows with business identity | a Step starts top-level child Flows with stable Flow IDs; children report back durably | `patterns/childflowsbusinessidentity` |
| Chunked AttributeMap | bounded `current` instance plus immutable archives | `patterns/sequentiallychunkedattributemap` |
| Hash-partitioned AttributeMap | stable hash picks a bucket; invocation lock and load | `patterns/hashpartitionedattributemap` |

Packages are under [examples/java/src/main/java/io/superdurable/dex](https://github.com/superdurable/dex/tree/main/examples/java/src/main/java/io/superdurable/dex). Copy the shape, not the business types.

### Drain an externally published queue

```java
@Override
public Wait waitFor(Context context, Void input) {
    return Wait.until(externalQueue.forOne());
}

@Override
public StepDecision execute(Context context, Void input) {
    for (String item : externalQueue.getConditionResults(context)) {
        context.recordEvent("drained", item, String.class);
    }
    return StepDecision.forceCompleteIfChannelsEmpty(
            "drained",
            StepMovement.of(DrainQueue.class, null),
            externalQueue);
}
```

### Polling an external job

Follow [Polling](../core/patterns/polling-and-timers.md#polling). In Java, one
`execute` loops: call the provider with a client that honors thread
interrupts, or give the call its own timeout when the client ignores them;
write a Stream message or `recordHeartbeat` each round; then
`Thread.sleep(interval)`, restoring the interrupt flag on
`InterruptedException`. Copy
[PollingFlow](https://github.com/superdurable/dex/blob/main/examples/java/src/main/java/io/superdurable/dex/patterns/polling/PollingFlow.java).
