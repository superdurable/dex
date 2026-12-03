# TypeScript error handling

TypeScript errors, retries, and recovery. Read
[core error handling](../core/error-handling.md) first. `Shipment`,
`ShipmentFlow`, `ProviderRateLimitedError`, `sendInvoiceEmail`, and
`invoiceEmailWasSent` below are application declarations.

## Matching errors

- A thrown error or rejected Promise from `waitFor`, `execute`, or
  `handleTimeout` fails that attempt, and StepOptions decide retry and
  recovery. One from an RPC handler fails that call; Dex does not retry it.
- In `catch`, keep the value `unknown` and narrow with `instanceof` on the
  exported classes. Never compare `error.message`. Keep `cause` when you wrap.

## Client errors

| Class | Meaning | Typical handling |
| --- | --- | --- |
| `FlowAlreadyStartedError` | The Flow ID is taken and the start did not attach | Domain conflict, unless the contract lets the existing Flow serve the request |
| `FlowNotFoundError` | No Flow with that ID is retained | Not-found result |
| `FlowNotActiveOrNotFoundError` | No active target; missing or closed | Mutation: reconcile. Query-only Get: not-found result |
| `FlowClosingError` | Rejected during Flow close cleanup | Read the terminal state, then decide |
| `RpcLockConflictError` | RPC lock wait expired or queue full | Bounded retry of an idempotent call |
| `WorkerInvocationError` | The Worker handler failed; see `workerErrorType`, `workerErrorDetail` | Surface or map; do not parse detail |
| `LongPollTimeoutError` | `waitForFlow` ended while the Flow is still open | Call again |
| `RequestTimeoutError` | A `requestTimeoutMs` budget expired | The wait ended; the Flow did not fail |
| `DexServiceError` | Base of every remote error; has `code`, `subStatus`, `detail`, `operation`, `flowId` | Catch only where every remote outcome is handled the same |
| `FlowDefinitionError` | A Flow, RPC, or definition object is not registered or is invalid | Local defect |
| `ValueMappingError` | A codec cannot encode or decode a value | Local defect or bad data |
| `TypeError`, `RangeError` | Invalid arguments, thrown before any request | Local defect |
| `PullRegistrationError` | A Worker slot kind was rejected permanently | Startup or supervision failure |

`client.getAttributes` rejects with `FlowNotFoundError` for a missing Flow,
never `FlowNotActiveOrNotFoundError`, and with a plain `Error` for an invalid
response or a BlobCache failure.

## StartFlow

```typescript
export async function startShipment(client: Client, flow: ShipmentFlow, request: Shipment): Promise<"accepted" | "conflict"> {
  try {
    await client.startFlow(flow, `shipment-${request.shipmentId}`, request, {
      requestId: `start-shipment-${request.shipmentId}`,
      ignoreAlreadyStarted: true,
      idReusePolicy: IdReusePolicy.DISALLOW,
    });
    return "accepted";
  } catch (error: unknown) {
    if (error instanceof FlowAlreadyStartedError) {
      return "conflict";
    }
    throw error;
  }
}
```

- A retry keeps the same `flowId`, `requestId`, and
  `ignoreAlreadyStarted: true`. An omitted `requestId` is a fresh UUID per call.
- For a promised milestone, follow the start with `waitForAttributeMatch` or
  `waitForStepCompletion` and a `requestTimeoutMs`.

## Query-only Get

```typescript
export async function getShipmentStatus(client: Client, flow: ShipmentFlow, flowId: string): Promise<string | undefined> {
  try {
    return await client.invokeRPC(flow.getShipmentStatus, flowId);
  } catch (error: unknown) {
    if (error instanceof FlowNotActiveOrNotFoundError || error instanceof FlowNotFoundError) {
      return undefined;
    }
    throw error;
  }
}
```

Use this only when the RPC has no `lockAttributes`, no `isTransactional`, and
returns no `nextSteps` or `cancelingSteps`.

## Closed-Flow races

```typescript
export async function cancelShipment(client: Client, flow: ShipmentFlow, flowId: string): Promise<"canceled" | "already-done" | "unknown"> {
  try {
    const isCanceled = await client.invokeRPC(flow.cancelShipment, flowId, "customer request");
    return isCanceled ? "canceled" : "already-done";
  } catch (error: unknown) {
    if (!(error instanceof FlowNotActiveOrNotFoundError)) {
      throw error;
    }
    try {
      const info = await client.describeFlow(flowId);
      return info.status === "completed" ? "already-done" : "unknown";
    } catch (describeError: unknown) {
      if (describeError instanceof FlowNotFoundError) {
        return "unknown";
      }
      throw describeError;
    }
  }
}
```

Error details of a closed Flow come from `waitForFlow` (`errorType`,
`errorMessage`), not `describeFlow`.

## Best-effort Stream writes

For a best-effort `client.writeStream`, catch only `DexServiceError`, log the
Flow ID and `error.code`, and continue; rethrow everything else.

## Handler retries

```typescript
class SendInvoice implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "SendInvoice";
  }

  public async execute(context: Context, invoiceId: string): Promise<StepDecision> {
    try {
      await sendInvoiceEmail(invoiceId, `${context.flowId}:${invoiceId}`);
    } catch (error: unknown) {
      if (error instanceof ProviderRateLimitedError) {
        throw retryAfter(error.retryAfterSeconds, error);
      }
      throw error;
    }
    return gracefulComplete(invoiceId);
  }
}
```

- Throw to let `executeRetry` own the retry.
- `throw retryAfter(seconds, cause)` only for a known delay, such as a
  rate-limit hint. `seconds` is a positive whole number; `cause` is an `Error`.

## Recovery

```typescript
class RecoverInvoice implements Step<string> {
  public readonly inputCodec = stringCodec;

  public getStepType(): string {
    return "RecoverInvoice";
  }

  public async execute(context: Context, invoiceId: string): Promise<StepDecision> {
    const failure = context.recoveryError;
    const progress = failure?.attemptProgress ?? StepAttemptProgress.UNSPECIFIED;
    if (progress === StepAttemptProgress.NOT_STARTED) {
      await sendInvoiceEmail(invoiceId, `${context.flowId}:${invoiceId}`);
      return gracefulComplete(invoiceId);
    }
    const wasSent = await invoiceEmailWasSent(`${context.flowId}:${invoiceId}`);
    return gracefulComplete(wasSent ? invoiceId : `failed: ${failure?.detail ?? "unknown"}`);
  }
}
```

- A Step reached through `ExecuteFailure.proceedTo`,
  `FlowTimeoutHandlerFailure.proceedTo`, or `waitForFailure: "proceed"` reads
  `context.recoveryError` (`detail`, `errorType`, `attemptProgress`). Register
  it in `getSteps()`.
- Compare `attemptProgress` with `StepAttemptProgress` constants. Treat an
  omitted value like `UNSPECIFIED`: possibly run.

## Async discipline

Bound every Client wait: `timeoutMs` on `waitForFlow` and `readStream`,
`requestTimeoutMs` on the match waits.
