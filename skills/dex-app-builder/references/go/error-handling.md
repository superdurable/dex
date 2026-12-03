# Go error handling

Read [core error handling](../core/error-handling.md) first. This page gives
the Go error types and idioms.

## Error types

| Layer | Where it comes from | What to do |
| --- | --- | --- |
| Handler error | Your `WaitFor`, `Execute`, `HandleTimeout`, or RPC handler returns an error | A Step method or timeout handler follows its retry policy, then the failure route. An RPC error goes to its caller unretried |
| Typed Client error | A Dex outcome, such as "already started" or "not found" | Match the concrete type with `errors.As` |
| Context or transport error | Caller cancellation, deadline, connectivity | Retry or report at the caller; it says nothing about the Flow |

- Every remote Client error unwraps to `*dex.ServiceError` (`Code`,
  `SubStatus`). Catch it only at a boundary that treats every remote outcome
  the same.
- Local definition, value-mapping, and argument errors are not service errors.

| Go type | Meaning |
| --- | --- |
| `*dex.FlowAlreadyStartedError` | Flow already started |
| `*dex.FlowNotFoundError` | No readable run |
| `*dex.FlowNotActiveOrNotFoundError` | No open run accepted the call |
| `*dex.FlowClosingError` | The run is closing |
| `*dex.RPCLockConflictError` | RPC lock wait expired or queue full |
| `*dex.LongPollTimeoutError` | One server long poll ended; call again |
| `*dex.RequestTimeoutError` | The caller's request timeout expired |
| `*dex.WorkerInvocationError` | The RPC handler returned an error |
| `*dex.FlowDefinitionError` | A definition is not registered in this Registry |
| `*dex.ValueMappingError` | A value cannot be encoded or decoded |
| `*dex.AttributeNotFoundError` | Inside a handler: the Attribute is unset |
| `*dex.AttributeMapNotLoadedError`, `*dex.ChannelMessagesNotLoadedError` | Inside a handler: the instance or Channel was not loaded |

## Idempotent start

```go
var ErrOrderConflict = errors.New("order already exists with a different request")

func StartOrder(ctx context.Context, client *dex.Client, flow *OrderApprovalFlow, requestID string, order Order) error {
	_, err := client.StartFlow(ctx, flow, "order-"+order.OrderID, order, dex.StartFlowOptions{
		RequestID:      &requestID,
		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
		IDReusePolicy:  dex.IDReuseDisallow,
	})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if errors.As(err, &alreadyStarted) {
		return ErrOrderConflict
	}
	return err
}
```

- `StartFlowOptions.RequestID` is a `*string`. Nil makes the SDK generate a
  new one for each call; a pointer to an empty string is invalid.
- A Step starts a dependent top-level Flow through a late-bound Client, with
  a request ID derived from its own Flow ID:

```go
type ClientProvider func() *dex.Client

type startShipment struct {
	dex.StepDefaultsNoWaitFor[Order]
	clientProvider ClientProvider
}

func (step startShipment) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	requestID := ctx.FlowID() + "/start-shipment"
	_, err := step.clientProvider().StartFlow(ctx, &ShipmentFlow{}, "shipment-"+order.OrderID, order,
		dex.StartFlowOptions{
			RequestID:      &requestID,
			AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
			IDReusePolicy:  dex.IDReuseDisallow,
		})
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(order.OrderID), nil
}
```

## Query-only Get and closed Flows

```go
func GetOrder(ctx context.Context, client *dex.Client, flow *OrderApprovalFlow, orderID string) (OrderView, error) {
	var status string
	err := client.InvokeRPC(ctx, "order-"+orderID, flow.GetOrderStatus, nil, &status)
	var notActive *dex.FlowNotActiveOrNotFoundError
	var notFound *dex.FlowNotFoundError
	if errors.As(err, &notActive) || errors.As(err, &notFound) {
		return OrderView{IsMissing: true}, nil
	}
	if err != nil {
		return OrderView{}, err
	}
	return OrderView{Status: status}, nil
}
```

- Translate only for a query RPC: no `RPCOptions.LockAttributes`, no
  `RPCInvokeOptions` locks, no `IsTransactional`, and no `NextSteps` or
  cancellation in the result.
- `GetAttributes` returns only `*dex.FlowNotFoundError` for a missing Flow.
- When the terminal status changes the answer, call
  `client.DescribeFlow(ctx, flowID)` and read `FlowInfo.Status`
  (`dex.FlowCompleted`, `dex.FlowFailed`, `dex.FlowCanceled`, ...).

## Retry ownership

```go
type chargeCard struct {
	dex.StepDefaultsNoWaitFor[Order]
	provider ProviderClient
}

func (chargeCard) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordChargeFailure{}, nil),
	}
}

func (step chargeCard) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	err := step.provider.Charge(ctx, chargeIdempotencyKey(ctx.FlowID()), order.Amount)
	var rateLimited *rateLimitedError
	if errors.As(err, &rateLimited) {
		return nil, dex.RetryAfter(rateLimited.retryAfter, err)
	}
	if err != nil {
		return nil, dex.ErrorWithStack(err)
	}
	return dex.GracefulComplete(order.OrderID), nil
}
```

- Return the error; the Step retry policy retries. Never loop in memory.
- `dex.RetryAfter(delay, cause)` sets the next retry delay. Use it only with a
  provider's delay hint, never as a polling loop.
- `dex.ErrorWithStack(err)` records the origin stack for diagnostics.

## Recovery Step

```go
type recordChargeFailure struct {
	dex.StepDefaultsNoWaitFor[Order]
}

func (recordChargeFailure) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	failure := ctx.RecoveryError()
	if failure == nil {
		return dex.ForceFail("charge recovery started without a failure"), nil
	}
	if failure.AttemptProgress != dex.StepAttemptProgressNotStarted {
		// An attempt may have charged the card: reconcile before deciding.
		return dex.GoTo(reconcileCharge{}, order), nil
	}
	reason := "charge failed"
	if failure.IsMethodTimeout() || failure.IsHeartbeatTimeout() {
		reason = "charge timed out"
	}
	if err := OrderStatus.Set(ctx, "charge-failed"); err != nil {
		return nil, err
	}
	return dex.ForceFail(fmt.Sprintf("%s: %s", reason, failure.Detail)), nil
}
```

- `ctx.RecoveryError()` returns the final failure, or nil outside a recovery
  path. It has `ErrorType`, `Detail`, and `AttemptProgress`
  (`dex.StepAttemptProgressNotStarted`, `StepAttemptProgressNotCompleted`,
  `StepAttemptProgressUnspecified`).
- Tell Dex time limits apart with the nil-safe `IsMethodTimeout()`,
  `IsHeartbeatTimeout()`, and `IsRetryTotalDurationExceeded()`. Never compare
  `ErrorType` with a string.
- A Flow-level soft timeout: implement `HandleTimeout(ctx dex.Context)
  (*dex.StepDecision, error)` on the Flow and set a positive
  `StartFlowOptions.Timeout`.
- `StartFlowOptions.TimeoutHandlerOptions` sets the handler's timeouts,
  retry, loads, and locks. Its `Failure:
  dex.ProceedToOnFlowTimeoutHandlerFailure(step, nil)` routes an exhausted
  handler to a recovery Step: a `dex.Step[dex.None]` registered in the same
  Flow.
