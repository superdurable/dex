# Rust error handling and recovery

| Kind | Where | Rust form |
| --- | --- | --- |
| Business outcome | Step `execute` | `Ok(StepDecision::...)`: `force_fail`, a recovery `go_to`, a result |
| Retryable handler failure | Step handler or timeout handler | `Err(HandlerError)` |
| RPC handler failure | RPC handler | `Err(HandlerError)`; fails that call, not retried |
| Client or service failure | Code that calls `Client` | Match `SdkError` variants |

Handlers return `HandlerResult<T>`; Client calls return `SdkResult<T>`. Do not
turn either into a string before your policy has inspected it.

## Handler failures

- Build errors with a stable error type:
  `HandlerError::new("PaymentDeclined", message)`, or
  `HandlerError::from_error(error)` to keep a library error's type name.
  Recovery Steps see that type.
- Never swallow an error to return success; that commits partial state.
- `HandlerError::retry_after(seconds, error_type, message)` sets the delay
  before the next retry. Retry limits still apply.

## Recovery Steps

`on_execute_failure_proceed_to(&Recovery)` names the recovery Step.

```rust
#[derive(Default)]
struct RecordChargeFailure;

impl Step for RecordChargeFailure {
    type Input = OrderRequest;

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        let failure = context
            .recovery_error()
            .ok_or_else(|| HandlerError::new("MissingRecoveryError", "no recovery error"))?;
        let may_have_charged = !matches!(failure.attempt_progress(), StepAttemptProgress::NotStarted);
        let detail = format!("{}: {}", failure.error_type(), failure.detail());
        if may_have_charged {
            let idempotency_key = format!("{}-charge", context.flow_id());
            refund_if_charged(&idempotency_key).map_err(HandlerError::from_error)?;
        }
        ORDER_STATUS.set(context, format!("charge failed: {detail}"))?;
        Ok(StepDecision::force_fail(format!("order {} not charged", order.order_id)))
    }
}
```

- `context.recovery_error()` returns `Option<&RecoveryErrorInfo>` with
  `error_type()`, `detail()`, and `attempt_progress()`.
- Test for `StepAttemptProgress::NotStarted` and treat every other value as
  "may have run".

### WaitFor failure

With `wait_for_failure(WaitForFailurePolicy::Proceed)`, `execute` must check
`context.wait_for_method_failed()` first; otherwise a failed preparation looks
like readiness.

```rust
fn execute(&self, context: &mut Context, job: Self::Input) -> HandlerResult<StepDecision> {
    if context.wait_for_method_failed() {
        return Ok(StepDecision::force_fail(format!("could not prepare {job}")));
    }
    Ok(StepDecision::graceful_complete(job))
}
```

## Client errors

`SdkError` holds both remote failures and local defects; never treat every
`SdkError` as remote.

| Variant | Meaning | Typical handling |
| --- | --- | --- |
| `FlowAlreadyStarted` | Flow ID taken by another request | Domain conflict, unless the contract redirects to the existing Flow |
| `FlowNotFound` | No such Flow | Not found |
| `FlowNotActiveOrNotFound` | No active target | See [Closed-Flow races](#closed-flow-races) |
| `FlowClosing` | The Flow is closing | Re-read the terminal state, then decide |
| `RpcLockConflict` | Lock wait expired or queue full | Retry with backoff if the RPC is idempotent |
| `WorkerInvocation` | The RPC handler failed; `worker` holds its error type and detail | Map to the handler's business error |
| `ChannelMessageNotFound` | Message no longer pending | Treat as already consumed |
| `RequestTimeout` | The caller's wait budget expired | Outcome unknown; the Flow keeps running |
| `LongPollTimeout` | A bounded long poll ended while the Flow runs | Wait again or report pending |
| `Service` | Any other remote failure | Log `service.code()` and `sub_status()` |
| `FlowDefinition`, `InvalidArgument`, `ValueMapping`, `InvalidStepResult` | Local defect | Surface; do not retry |

```rust
pub fn classify(error: &SdkError) -> &'static str {
    match error {
        SdkError::FlowAlreadyStarted { .. } => "conflict",
        SdkError::RpcLockConflict { .. } => "retry-later",
        SdkError::RequestTimeout { .. } => "still-pending",
        SdkError::FlowDefinition { .. }
        | SdkError::InvalidArgument { .. }
        | SdkError::ValueMapping { .. } => "local-defect",
        other
            if other
                .service_error()
                .is_some_and(|service| service.code() == GrpcCode::Unavailable) =>
        {
            "unavailable"
        }
        _ => "internal",
    }
}
```

- `error.service_error()` returns the `ServiceError` of any remote variant,
  with `code()`, `sub_status()`, `detail()`, and `operation()`. Use it only
  where every remote failure is handled alike.
- Log `source()` chains with the Flow ID, run ID, Step execution ID, and
  attempt; never secrets or large payloads.

## Idempotent start

```rust
pub fn start_order(client: &Client, request: OrderRequest, request_id: &str) -> SdkResult<String> {
    let flow_id = format!("order-{}", request.order_id);
    let options = StartFlowOptions::new()
        .request_id(request_id)
        .ignore_already_started(true)
        .timeout(Duration::from_secs(7 * 24 * 3600));
    client.start_flow_with_options(&OrderFlow::default(), &flow_id, request, options)
}
```

## Query-only reads

For a business Get through an RPC with no locks, no transaction, and no
returned effects:

```rust
pub fn get_status_or_not_found(client: &Client, flow_id: &str) -> SdkResult<Option<String>> {
    match client.invoke_rpc_without_input(flow_id, GET_ORDER_STATUS) {
        Ok(status) => Ok(Some(status)),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}
```

## Closed-Flow races

A mutation that returns `FlowNotActiveOrNotFound`:

```rust
pub fn cancel_order(client: &Client, flow_id: &str) -> Result<CancelOutcome, SdkError> {
    match client.invoke_rpc_without_input(flow_id, CANCEL_ORDER) {
        Ok(()) => Ok(CancelOutcome::Canceled),
        Err(SdkError::FlowNotActiveOrNotFound { .. }) => match client.describe_flow(flow_id) {
            Ok(info) if info.status == FlowStatus::Completed => Ok(CancelOutcome::AlreadyFinished),
            Ok(_) | Err(SdkError::FlowNotFound { .. }) => Ok(CancelOutcome::Unknown),
            Err(error) => Err(error),
        },
        Err(SdkError::FlowClosing { .. }) => Ok(CancelOutcome::Unknown),
        Err(error) => Err(error),
    }
}
```

## Best-effort Stream writes

An external `client.write_stream` that may be lost suppresses only
`SdkError::Service`, which also covers a disabled or full Stream Store, and
logs the Flow ID and code without the payload. Local variants surface.

```rust
match client.write_stream(flow_id, &ORDER_PROGRESS, "api", message) {
    Ok(()) => Ok(()),
    Err(SdkError::Service { service }) => {
        tracing::warn!(flow_id, code = ?service.code(), "progress write dropped");
        Ok(())
    }
    Err(error) => Err(error),
}
```
