# TypeScript primitives

TypeScript shapes for each Primitive. Read the matching core file first.
Every name comes from `@superdurable/dex` except `chargeCard`, an application
function.

## Flow and Step

```typescript
interface Order {
  readonly orderId: string;
  readonly amountCents: number;
}

const orderCodec = jsonCodec<Order>({
  typeName: "Order",
  decode: (value) => {
    const candidate = value as Partial<Order>;
    if (typeof candidate.orderId !== "string" || typeof candidate.amountCents !== "number") {
      throw new TypeError("invalid Order");
    }
    return { orderId: candidate.orderId, amountCents: candidate.amountCents };
  },
});

const orderStatus = new Attribute("order-status", stringCodec, {
  type: IndexType.KEYWORD,
  indexKey: "keyword1",
});
const approvals = new Channel("approvals", stringCodec);

class ValidateOrder implements Step<Order> {
  public readonly inputCodec = orderCodec;

  public getStepType(): string {
    return "ValidateOrder";
  }

  public execute(context: Context, order: Order): StepDecision {
    orderStatus.set(context, "validated");
    return goTo(AwaitApproval, order);
  }
}

export class OrderFlow implements Flow<Order> {
  private readonly validateOrder = new ValidateOrder();
  private readonly awaitApproval = new AwaitApproval();
  private readonly chargeOrder = new ChargeOrder();
  private readonly recordChargeFailure = new RecordChargeFailure();

  public getFlowType(): string {
    return "OrderFlow";
  }

  public getSteps(): StepList<Order> {
    return StepList.startStep(this.validateOrder).otherSteps(
      this.awaitApproval,
      this.chargeOrder,
      this.recordChargeFailure,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [orderStatus], channels: [approvals] };
  }

  @rpc({ inputCodec: stringCodec })
  public submitApproval(context: Context, decision: string): void {
    approvals.publish(context, decision);
  }

  @rpc({ outputCodec: stringCodec })
  public getOrderStatus(context: Context): RPCResult<string> {
    return { output: orderStatus.get(context) };
  }

  @rpc({ inputCodec: stringCodec, outputCodec: booleanCodec, lockAttributes: [orderStatus.lock()] })
  public cancelOrder(context: Context, reason: string): RPCResult<boolean> {
    if (orderStatus.get(context) === "charged") {
      return { output: false };
    }
    orderStatus.set(context, `canceled: ${reason}`);
    return { output: true, cancelingSteps: [AwaitApproval] };
  }
}
```

- `StepList.startStep(step).otherSteps(...)` registers the start Step and every
  other reachable Step. A Flow driven only by RPCs uses
  `StepList.withoutStartStep(...)` or `StepList.empty()`. The start Step input
  type equals the Flow's `I`.
- A movement target (`goTo`, `StepMovement.of`, failure routes, cancellation)
  is the Step class, the registered instance, or `new StepRef("StepType")`. A
  class target needs exactly one registered instance of that class; target
  several instances of one class by instance or `StepRef`. Use `StepRef` for a
  Step defined later or in another module; only the destination codec checks
  its input, at run time.
- `forceCompleteIfChannelsEmpty(output, fallbackMovement, ...channels)`
  completes only when the named Channels are empty, otherwise it schedules the
  fallback.
- `context.deadline` is the current attempt's absolute deadline, `undefined`
  in RPC handlers. Size a call's own timeout from
  `context.deadline.getTime() - Date.now()`.
- `context.attempt` is the retry attempt. `context.recoveryError` is set on a
  recovery path ([error handling](error-handling.md#recovery)).

## Wait and Timer

```typescript
class AwaitApproval implements Step<Order> {
  public readonly inputCodec = orderCodec;

  public getStepType(): string {
    return "AwaitApproval";
  }

  public waitFor(_context: Context, _order: Order): Wait {
    return Wait.anyOf(approvals.forOne(), Timer.byDuration(24 * 60 * 60_000, "approval-deadline"));
  }

  public execute(context: Context, order: Order): StepDecision {
    if (context.hasTimerFired()) {
      orderStatus.set(context, "expired");
      return gracefulComplete("expired");
    }
    const [decision] = approvals.results(context);
    orderStatus.set(context, decision ?? "unknown");
    return goTo(new StepRef("ChargeOrder"), order);
  }
}
```

- `waitFor` returns a `Wait` or a `Promise<Wait>`. For business time return a
  Timer Condition; `setTimeout` or `node:timers/promises` is not a durable
  Timer.
- In `execute`, find the `anyOf` winner with `context.hasTimerFired(index?)`,
  `channel.results(context)`, or `SubFlow.getConditionResults(context, i)`.
- `Wait.anyCombinationOf(ConditionCombination.of(...))` requires a non-empty,
  unique `conditionId` on every condition.
- A Timer `conditionId` lets `client.skipTimer` select it.

## StepOptions, retry, and durability

```typescript
class ChargeOrder implements Step<Order> {
  public readonly inputCodec = orderCodec;

  public getStepType(): string {
    return "ChargeOrder";
  }

  public getStepOptions(): StepOptions {
    return {
      executeMethodTimeoutMs: 60_000,
      executeRetry: { maximumAttempts: 5 },
      executeDurability: "sync",
      executeFailure: ExecuteFailure.proceedTo(RecordChargeFailure),
    };
  }

  public async execute(context: AsyncContext, order: Order): Promise<StepDecision> {
    await chargeCard(order, `${context.flowId}:charge`, context.cancellationSignal);
    orderStatus.set(context, "charged");
    return gracefulComplete(order.orderId);
  }
}

class RecordChargeFailure implements Step<Order> {
  public readonly inputCodec = orderCodec;

  public getStepType(): string {
    return "RecordChargeFailure";
  }

  public execute(context: Context, _order: Order): StepDecision {
    orderStatus.set(context, `charge-failed: ${context.recoveryError?.detail ?? ""}`);
    return gracefulComplete("charge-failed");
  }
}
```

- `getStepOptions()` holds method timeouts, `heartbeatTimeoutMs`,
  `waitForRetry`/`executeRetry` (`RetryPolicy`), durability, locks, selective
  loads, `waitForFailure: "proceed"`, and `executeFailure`.
- `ExecuteFailure.proceedTo(Target)` routes exhausted retries to a registered
  recovery Step.
- Durability is `"sync"` or `"async"`: Flow-wide with
  `StartFlowOptions.configOverride.stepDurability`, per method with
  `waitForDurability` or `executeDurability`.
- A Step with a call that can stay silent past the heartbeat timeout sizes
  `heartbeatTimeoutMs`, `executeMethodTimeoutMs`, and
  `executeRetry: { maximumAttempts, totalDurationMs }` by
  [time bounds](../core/step.md#time-bounds). Defaults:
  [StepOptions reference](https://docs.superdurable.io/reference/typescript/step-options#defaults).

## Heartbeat and cancellation

- Take `AsyncContext` and `await context.recordHeartbeat(value, codec?)`.
  Read the last checkpoint with `context.getLastHeartbeatValue(codec?)`, with
  the same codec. `context.hasLastHeartbeatValue()` tells absent from `null`.
- Check `context.cancellationSignal.aborted` between work units and pass the
  signal to `fetch` and other abort-aware calls.
- `context.recordEvent(name, value, codec)` adds a business milestone to Flow
  history.
- `context.setStepExecutionLocal(key, value, codec)` in `waitFor` and
  `getStepExecutionLocal(key, codec)` in `execute` pass a value within one
  Step execution; absence returns `undefined`
  ([rules](../core/step.md#step-execution-local-values)).

## Attribute and AttributeMap

```typescript
interface Note {
  readonly text: string;
}

const notes = new AttributeMap("notes", jsonCodec<Note>());
const tenantCommands = new ChannelMap("tenant-commands", stringCodec);
const apiKey = new Attribute("api-key", stringCodec).hardDeleteOnNull();
const customerEmail = new Attribute("customer-email", stringCodec).syncToAttributeStore();
```

- Define each Attribute, AttributeMap, Channel, ChannelMap, and Stream object
  once, at module scope or as a Flow field, register it in one Flow's
  `getPersistenceSchema()`, and reuse that object in handlers and Client calls.
- Handler access: `attribute.get/set/delete(context)`;
  `attributeMap.get/set/delete(context, instance)`,
  `getAllInstanceKeys(context)`, `getMapSize(context)`. Setting `null` or
  `undefined` deletes.
- Load selection: StepOptions use `waitForLoadAttributeMaps`,
  `waitForLoadAttributeMapInstances`, `executeLoadAttributeMaps`,
  `executeLoadAttributeMapInstances`, and the same `waitForLoad*` /
  `executeLoad*` forms for Channels and ChannelMaps. `RPCOptions` use
  `loadAttributeMaps`, `loadAttributeMapInstances: [map.load(instance)]`,
  `loadChannels`, and `loadChannelMapInstances`. Reading an unselected
  instance throws `AttributeMapNotLoadedError`.
- Locks: `attribute.lock()` or `attributeMap.lock(instance)` in
  `waitForLockAttributes`, `executeLockAttributes`, or RPC `lockAttributes`.
  Read-modify-write of a map instance selects both `lock(instance)` and
  `load(instance)`.
- Index: `{ type: IndexType.KEYWORD, indexKey: "keyword1" }` as the third
  constructor argument. An indexed AttributeMap needs an explicit `indexKey`.
- `syncToAttributeStore()` projects to the stores in
  `FlowConfig.attributeStoreNames`.
- `hardDeleteOnNull()` accepts only string and object codecs, cannot combine
  with an index or `syncToAttributeStore()`, and is rejected by
  `waitForAttributeMatch`. Pass its value at start with
  `InitialAttribute.of(apiKey, value)` in `StartFlowOptions.attributes`, or
  `InitialAttribute.mapValue(map, instance, value)` for a map instance.

## Channel and ChannelMap

- Publish with `channel.publish(context, value)` or
  `channelMap.publish(context, instance, value)`.
- Wait with `forOne()`, `forN(n)`, `atLeast`, `atMost`, or `range`. Read the
  consumed messages with `channel.results(context)`.
- Pending messages load only when selected: `loadChannels`, or
  `loadChannelMapInstances: [map.loadMessages(instance)]` on an RPC, and the
  `waitForLoad*` / `executeLoad*` forms in StepOptions. An RPC reads
  `pendingMessages` and `findPendingMessage` and calls
  `delete(context, messageId)`. ChannelMap forms take the instance too.
- `isTransactional: true` selects the transactional RPC mode.

## RPC

`OrderFlow` above shows `@rpc`. The decorator-free form:

```typescript
export class NotebookFlow implements Flow<void> {
  public getFlowType(): string {
    return "NotebookFlow";
  }

  public getSteps(): StepList<void> {
    return StepList.empty();
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [notes, apiKey, customerEmail], channels: [tenantCommands] };
  }

  public updateNote(context: Context, input: { readonly noteId: string; readonly text: string }): RPCResult<boolean> {
    const existed = notes.get(context, input.noteId) !== undefined;
    notes.set(context, input.noteId, { text: input.text });
    return { output: existed };
  }
}

declareRPCMethod(NotebookFlow, "updateNote", { outputCodec: booleanCodec });

export async function updateOneNote(client: Client, notebookFlow: NotebookFlow, flowId: string): Promise<boolean> {
  return client.invokeRPCWithOptions(
    notebookFlow.updateNote,
    flowId,
    { noteId: "n1", text: "hello" },
    {
      lockAttributeMapInstances: [notes.lock("n1")],
      loadAttributeMapInstances: [notes.load("n1")],
    },
  );
}
```

- An RPC is a public Flow method whose first parameter is `Context`. It
  returns `RPCResult<T>`, a Promise of it, or `void` for a procedure.
- The method name is the RPC name; start it with a verb. `RPCOptions.name`
  overrides it, for example to serve an RPC another language's Flow defines.
- `declareRPCMethod(FlowClass, "method", options)` takes the `@rpc` options.
  Call it at module top level after the class and before building the
  Registry, once per method, on the class that defines it. Arrow function
  fields cannot be RPCs. One Flow may mix both forms.
- Registration fixes codecs, `timeoutMs`, `lockAttributes`,
  `isTransactional`, and loads. `client.invokeRPCWithOptions` adds only
  `lockAttributeMapInstances`, `loadAttributeMapInstances`, and
  `loadChannelMapInstances` for one call.
- A Step decision cancels Steps Flow-wide with
  `withCancelingSteps(decision, StepA, ...)`, or only siblings of the same
  parent with `withCancelingSiblingSteps(decision, ...)`.
- `RPCResult.nextSteps` schedules Steps. `RPCResult.cancelingSteps` cancels
  every current execution of the named Step types.

## Stream

```typescript
const progress = new Stream("progress", stringCodec, 1 << 20);

class RenderReport implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RenderReport";
  }

  public async execute(context: AsyncContext, reportId: string): Promise<StepDecision> {
    progress.write(context, `started ${reportId}`);
    const writer = progress.bufferedText(context);
    writer.write("chunk-1");
    writer.write("chunk-2");
    return gracefulComplete(reportId);
  }
}

export async function readProgress(client: Client, flowId: string, resumeToken: string) {
  const message = await client.readStream(flowId, progress, resumeToken, 30_000);
  const newestPage = await client.listStreamMessages(flowId, progress, 50, "");
  return { value: message.value, nextResumeToken: message.resumeToken, newestPage };
}
```

- Register the Stream in `getPersistenceSchema().streams`.
- `stream.write` sends immediately. `bufferedText` (string Streams only, in a
  Step) batches chunks and flushes before the result.
- `client.readStream` reads forward one message. Persist its `resumeToken`.
  `client.listStreamMessages` returns newest-first pages; pass `nextPageToken`
  back unchanged.
- `client.writeStream(flowId, stream, source, value)` writes from outside a
  Flow ([error handling](error-handling.md#best-effort-stream-writes)).

## SubFlow

```typescript
class RunChildren implements Step<number> {
  public readonly inputCodec = doubleCodec;

  public constructor(private readonly childFlow: Flow<number>) {}

  public getStepType(): string {
    return "RunChildren";
  }

  public waitFor(_context: Context, count: number): Wait {
    return Wait.allOf(
      ...Array.from({ length: count }, (_, index) => SubFlow.run(this.childFlow, index)),
    );
  }

  public execute(context: Context, count: number): StepDecision {
    let total = 0;
    for (let index = 0; index < count; index++) {
      const result = SubFlow.getConditionResults(context, index);
      if (result.status !== "completed") {
        return gracefulComplete(`child ${SubFlow.getFlowId(context, index)} ended ${result.status}`);
      }
      total += result.singleOutput(doubleCodec);
    }
    return gracefulComplete(total);
  }
}
```

- Register parent and child Flow instances in the same Registry. Pass the
  registered child instance to `SubFlow.run`.
- A failed child is a `FlowResult`, not an exception. Check `result.status`
  before `singleOutput(codec)`.

## Client

```typescript
export async function approveOrder(client: Client, orderFlow: OrderFlow): Promise<string> {
  await client.startFlow(orderFlow, "order-42", { orderId: "42", amountCents: 100 }, {
    requestId: "start-order-42",
    ignoreAlreadyStarted: true,
  });
  try {
    await client.invokeRPC(orderFlow.submitApproval, "order-42", "approved");
  } catch (error: unknown) {
    // A replay can find the Flow already closed; its terminal result decides.
    if (!(error instanceof FlowNotActiveOrNotFoundError) && !(error instanceof FlowClosingError)) {
      throw error;
    }
  }
  const result = await client.waitForFlow("order-42", 60_000);
  if (result.status !== "completed") {
    throw new Error(`order-42 ended ${result.status}`);
  }
  return result.singleOutput(stringCodec);
}
```

- `waitForAttributeMatch` and `waitForStepCompletion` throw once the Flow has
  closed. Use them only for a milestone of a Flow that stays open; this Flow
  closes right after `orderStatus` changes, so `approveOrder` waits with
  `waitForFlow`.
- `startFlow(flow, flowId, input, options)` resolves to the run ID once Dex
  accepts the start.
- `invokeRPC(flow.method, flowId, input?)` takes the bound method of the
  registered Flow instance. For an RPC without input, the third positional
  argument is the optional `runId`; never pass a payload there.
- `waitForFlow(flowId, timeoutMs?)` resolves to a `FlowResult` for a closed
  Flow and throws `LongPollTimeoutError` while it is open.
- `waitForAttributeMatch` (singleton, or map plus instance) and
  `waitForStepCompletion` take `requestTimeoutMs`, which bounds the whole
  call. `AttributeMatch` has `equalTo`, `notEqualTo`, `greaterThan`,
  `greaterThanOrEqual`, `lessThan`, and `lessThanOrEqual`.
- `describeFlow(flowId)` resolves to `FlowInfo` (`flowId`, `runId`,
  `flowType`, `status`, `startedAt`).
- `searchFlows(query, pageSize, nextPageToken)` searches indexed Attributes.
- Operator actions: `stopFlow`, `timeTravel`, `skipTimer`, `updateFlowConfig`.
  The Client writes Attributes and Channels only through RPCs.

## Client Attribute reads

```typescript
export async function readOrderAndNote(client: Client, flowId: string) {
  const [status, note] = await client.getAttributes(flowId, orderStatus, notes.instance("n1"));
  return { status: status ?? "new", noteText: note?.text };
}
```

- Pass singleton Attributes, or map instances selected with
  `map.instance(key)` (not `map.load(key)`); at least one read.
- The result is a typed tuple in read order. `undefined` means not set;
  `""`, `0n`, and `false` are set values.
- Each read must be the exact object a registered Flow returns from
  `getPersistenceSchema()`; another object with the same name fails with
  `FlowDefinitionError`.
- Errors: [error handling](error-handling.md#client-errors).

Runnable primitives:
[examples/typescript/src/primitives](https://github.com/superdurable/dex/tree/main/examples/typescript/src/primitives),
[decorator-free RPC](https://github.com/superdurable/dex/tree/main/examples/typescript/decorator-free-rpc).
