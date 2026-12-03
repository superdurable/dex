# Java error handling and recovery

| Kind | Where | Java form |
| --- | --- | --- |
| Business outcome | Step `execute` | Return a `StepDecision` (`forceFail`, a recovery `goTo`, a result DTO) |
| Retryable handler failure | Step handler or timeout handler | Throw an exception |
| RPC handler failure | RPC handler | Throw an exception; it fails that call |
| Client or service failure | Code that calls `Client` | Catch a concrete exception from `io.superdurable.dex.exceptions` |

## Handler failures

- Throwing from `waitFor` or `execute` fails the attempt; `waitForRetry` or
  `executeRetry` decides the retry.
- The recorded recovery error type is the exception's `getClass().getName()`.
  Throw your own exception classes when recovery must branch on the cause.
- Never catch an exception only to return a success decision; that commits
  partial state and skips the retry.
- To set the delay before the next retry, throw
  `RetryAfterException.after(delay, cause)`. Retry limits still apply.
- Log Flow ID, run ID, Step execution ID, and attempt; never secrets or large
  payloads.

```java
@Override
public StepDecision execute(Context context, String request) {
    try {
        return StepDecision.gracefulComplete(callProvider(request));
    } catch (RateLimitedException limited) {
        throw RetryAfterException.after(Duration.ofSeconds(30), limited);
    }
}
```

## Recovery Steps

`onExecuteFailureProceedTo(Recovery.class)` routes exhausted Execute retries
to a registered recovery Step. It reads the failure with
`context.getRecoveryError()`: `getErrorType()`, `getDetail()`,
`getAttemptProgress()`.

```java
final class RecordChargeFailure implements Step<OrderRequest> {
    @Override
    public Class<OrderRequest> getInputType() {
        return OrderRequest.class;
    }

    @Override
    public StepDecision execute(Context context, OrderRequest order) {
        RecoveryErrorInfo failure = context.getRecoveryError();
        if (failure.getAttemptProgress() != StepAttemptProgress.NOT_STARTED) {
            payments.refundIfCharged(context.getFlowId() + "-charge");
        }
        orderStatus.set(context, "charge failed: " + failure.getErrorType());
        return StepDecision.forceFail("order " + order.orderId() + " not charged");
    }
}
```

### WaitFor failure

Under `waitForFailure(WaitForFailurePolicy.PROCEED)`, `execute` must check
`context.waitForMethodFailed()` first; otherwise a failed preparation looks
like readiness.

## Cancellation

- Dex interrupts a canceled Java handler. On `InterruptedException`, call
  `Thread.currentThread().interrupt()` and return promptly, for example with
  `StepDecision.deadEnd()`.
- Loops check `context.isCancellationRequested()` between bounded units.

## Client exceptions

Every remote failure extends `DexServiceException`. Local failures
(`IllegalArgumentException`, `FlowDefinitionException`,
`ValueMappingException`, `IllegalStateException`) do not; they are code or
data defects and must stay visible.

| Exception | Meaning |
| --- | --- |
| `FlowAlreadyStartedException` | The Flow ID is taken by another request |
| `FlowNotFoundException` | No such Flow (read or wait) |
| `FlowNotActiveOrNotFoundException` | No active target; see [Closed-Flow races](#closed-flow-races) |
| `FlowClosingException` | The Flow is closing |
| `RpcLockConflictException` | The RPC lock wait expired or the queue was full |
| `WorkerInvocationException` | The RPC handler threw; map to its business error |
| `ChannelMessageNotFoundException` | The message is no longer pending |
| `RequestTimeoutException` | The caller's wait budget expired; the Flow keeps running |
| `LongPollTimeoutException` | A bounded `waitForFlow` ended while the Flow runs |
| `DexServiceException` | Any other remote failure; log `getCode()` and `getSubStatus()` |

Catch `DexServiceException` only at a boundary that treats every remote
failure the same, such as a best-effort write. Never catch `RuntimeException`
for that; it hides local defects.

## Idempotent start

```java
public String startOrder(OrderRequest request, String requestId) {
    String flowId = "order-" + request.orderId();
    return client.startFlow(orderFlow, flowId, request, StartFlowOptions.newBuilder()
            .requestId(requestId)
            .ignoreAlreadyStarted(true)
            .timeout(Duration.ofDays(7))
            .build());
}
```

## Query-only reads

A business Get through a query-only RPC maps not-found directly:

```java
public Optional<String> getStatusByRpc(String flowId) {
    OrderFlow stub = client.newRpcStub(OrderFlow.class, flowId);
    try {
        return Optional.of(client.invokeRPC(stub::getOrderStatus));
    } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException missing) {
        return Optional.empty();
    }
}
```

## Closed-Flow races

```java
public CancelOutcome cancelOrder(String flowId) {
    OrderFlow stub = client.newRpcStub(OrderFlow.class, flowId);
    try {
        client.invokeRPC(stub::cancelOrder);
        return CancelOutcome.CANCELED;
    } catch (FlowClosingException closing) {
        return CancelOutcome.UNKNOWN;
    } catch (FlowNotActiveOrNotFoundException notActive) {
        try {
            FlowInfo info = client.describeFlow(flowId);
            return info.getStatus() == FlowStatus.COMPLETED
                    ? CancelOutcome.ALREADY_FINISHED
                    : CancelOutcome.UNKNOWN;
        } catch (FlowNotFoundException missing) {
            return CancelOutcome.UNKNOWN;
        }
    }
}
```

## Best-effort Stream writes

A disabled or full Stream Store also throws `DexServiceException`:

```java
try {
    client.writeStream(flowId, orderFlow.progress, "api", message);
} catch (DexServiceException dropped) {
    System.getLogger("orders").log(
            System.Logger.Level.WARNING,
            "progress write dropped for " + flowId + ": " + dropped.getCode());
}
```
