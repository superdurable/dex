# Go primitives

Read the matching core file first. The running example, an order that waits
for approval and then ships, is reused across the Go pages.

## Flow, Step, and decisions

```go
var (
	OrderStatus = dex.DefineAttribute[string]("order-status",
		dex.Indexed(dex.AttributeIndex{Type: dex.IndexKeyword, IndexKey: "keyword1"}))
	ApprovalDecisions = dex.DefineChannel[ApprovalDecision]("approval-decisions")
	OrderProgress     = dex.DefineStream[string]("order-progress", 1<<20)
)

type Order struct {
	OrderID string `json:"orderId"`
	Amount  int64  `json:"amount"`
}

type ApprovalDecision struct {
	IsApproved bool   `json:"isApproved"`
	Approver   string `json:"approver"`
}

type ShippingService interface {
	Ship(ctx context.Context, orderID string, idempotencyKey string) error
}

type OrderApprovalFlow struct {
	dex.FlowDefaults
	shipping ShippingService
}

func NewOrderApprovalFlow(shipping ShippingService) *OrderApprovalFlow {
	return &OrderApprovalFlow{shipping: shipping}
}

func (flow *OrderApprovalFlow) GetSteps() []dex.StepDef {
	return []dex.StepDef{
		dex.DefineStartStep(recordOrder{}),
		dex.DefineStep(awaitApproval{}),
		dex.DefineStep(shipOrder{shipping: flow.shipping}),
	}
}

func (*OrderApprovalFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{
		Attributes: []dex.AttributeDef{OrderStatus},
		Channels:   []dex.ChannelDef{ApprovalDecisions},
		Streams:    []dex.StreamDef{OrderProgress},
	}
}

func (flow *OrderApprovalFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.SubmitApproval, nil),
		dex.DefineRPC(flow.GetOrderStatus, nil),
	}
}

type recordOrder struct {
	dex.StepDefaultsNoWaitFor[Order]
}

func (recordOrder) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	if err := OrderStatus.Set(ctx, "awaiting-approval"); err != nil {
		return nil, err
	}
	return dex.GoTo(awaitApproval{}, order), nil
}

type awaitApproval struct {
	dex.StepDefaults
}

func (awaitApproval) WaitFor(_ dex.Context, _ Order) (*dex.Wait, error) {
	return dex.AnyOf(
		ApprovalDecisions.ForOne(),
		dex.Timer(72*time.Hour),
	), nil
}

func (awaitApproval) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	if ctx.HasTimerFired() {
		if err := OrderStatus.Set(ctx, "expired"); err != nil {
			return nil, err
		}
		return dex.GracefulComplete("expired"), nil
	}
	decisions, err := ApprovalDecisions.GetConditionResults(ctx)
	if err != nil {
		return nil, err
	}
	if !decisions[0].IsApproved {
		if err := OrderStatus.Set(ctx, "rejected"); err != nil {
			return nil, err
		}
		return dex.GracefulComplete("rejected"), nil
	}
	return dex.GoTo(shipOrder{}, order), nil
}

type shipOrder struct {
	dex.StepDefaultsNoWaitFor[Order]
	shipping ShippingService
}

func (shipOrder) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: 30 * time.Second,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    5,
		},
	}
}

func (step shipOrder) Execute(ctx dex.Context, order Order) (*dex.StepDecision, error) {
	idempotencyKey := ctx.FlowID() + "/" + ctx.StepExecutionID()
	if err := step.shipping.Ship(ctx, order.OrderID, idempotencyKey); err != nil {
		return nil, err
	}
	if err := OrderProgress.Write(ctx, "shipped "+order.OrderID); err != nil {
		return nil, err
	}
	if err := OrderStatus.Set(ctx, "shipped"); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(order.OrderID), nil
}
```

- A Flow embeds `dex.FlowDefaults` and implements `GetSteps` and
  `GetPersistenceSchema`. It overrides `GetRPCs` when it has RPCs.
- `DefineStartStep` marks at most one start Step.
- Register every Step a decision, failure route, or RPC can reach with
  `DefineStep`.

| Step shape | Embed | Implement |
| --- | --- | --- |
| No wait | `dex.StepDefaultsNoWaitFor[IN]` | `Execute` |
| Wait, then execute | `dex.StepDefaults` | `WaitFor` and `Execute` |
| Custom options | either | also `GetStepOptions() *dex.StepOptions` |

| Decision | Go |
| --- | --- |
| Move to one Step | `dex.GoTo(step, input)` |
| Move to several Steps | `dex.GoToMany(dex.MovementOf(a, x), dex.MovementOf(b, y))` |
| End this branch only | `dex.DeadEnd()` |
| Complete after open branches finish | `dex.GracefulComplete(output)` |
| Complete now, canceling other branches | `dex.ForceComplete(output)` |
| Fail the Flow | `dex.ForceFail(reason)` |
| Complete only if Channels are empty, else move | `dex.ForceCompleteIfChannelsEmpty(output, channels, otherwise...)` |
| Cancel Steps after this decision | `.CancelSiblingSteps(steps...)` or `.CancelSteps(steps...)` |
| Override target options for one move | `dex.MovementOf(step, input, dex.WithStepOptions(options))` |

## Wait and Timer

- `WaitFor` returns `dex.Until(condition)`, `dex.AnyOf(...)`, `dex.AllOf(...)`,
  `dex.AnyComboOf(dex.Combo(...), ...)`, or `dex.SkipWaitImmediately()`.
- Conditions: `channel.ForOne()`, `channel.ForN(n)`, `AtLeast`, `AtMost`,
  `AtLeastAtMost`, `dex.Timer(duration)`, and `dex.SubFlow(flow, input)`.
  Leave Conditions unnamed in `Until`, `AnyOf`, and `AllOf`; results are read
  by Channel and Timer index, not by ID. `dex.WithConditionID(id)` is required
  on every Condition inside `dex.AnyComboOf`, and on a Timer that
  `client.SkipTimer` targets by ID.
- In `Execute`, read the outcome with `ctx.HasTimerFired()`,
  `ctx.HasTimerFiredByIndex(i)`, `channel.GetConditionResults(ctx)`, and
  `dex.SubFlowResult(ctx)`.

## Attribute and AttributeMap

- `dex.DefineAttribute[T](name, options...)` and
  `dex.DefineAttributeMap[T](name, options...)` define typed state at package
  scope. List them in `PersistenceSchema.Attributes`.
- Options: `dex.Indexed(dex.AttributeIndex{Type, IndexKey})` for search,
  `dex.SyncToAttributeStore()` for the external store, and
  `dex.HardDeleteOnNull()` for secrets.
- `SyncToAttributeStore()` also needs the Flow's store names:
  `FlowConfig.AttributeStoreNames`, set at start through
  `StartFlowOptions.ConfigOverride`.
- An AttributeMap index needs an explicit `IndexKey`.
- `Get` returns `*dex.AttributeNotFoundError` for an unset value. Match it with
  `errors.As`; the zero value does not mean "unset".
- Reading an unloaded map instance returns `*dex.AttributeMapNotLoadedError`.
- `MapSize(ctx)` and `AllInstanceKeys(ctx)` need a whole-map load
  (`ExecuteLoadAttributeMaps`, `RPCOptions.LoadAttributeMaps`).
- Load on registration with `StepOptions.ExecuteLoadAttributeMapInstances`,
  `WaitForLoadAttributeMapInstances`, or `RPCOptions.LoadAttributeMapInstances`.
  Load a request-chosen instance per call with `RPCInvokeOptions`.
- Lock with `dex.LockAttribute(attribute)` or
  `dex.LockAttributeMap(attributeMap, instance)` in
  `StepOptions.{WaitFor,Execute}LockAttributes`, `RPCOptions.LockAttributes`,
  or `RPCInvokeOptions.LockAttributeMapInstances`.

```go
var (
	CaseNotes    = dex.DefineAttributeMap[Note]("case-notes")
	CaseRevision = dex.DefineAttribute[int64]("case-revision")
)

type CaseFlow struct {
	dex.FlowDefaults
}

func (*CaseFlow) GetSteps() []dex.StepDef { return nil }

func (*CaseFlow) GetPersistenceSchema() dex.PersistenceSchema {
	return dex.PersistenceSchema{Attributes: []dex.AttributeDef{CaseNotes, CaseRevision}}
}

func (flow *CaseFlow) GetRPCs() []dex.RPCDef {
	return []dex.RPCDef{
		dex.DefineRPC(flow.UpdateNote, &dex.RPCOptions{
			LockAttributes: []dex.AttributeLock{dex.LockAttribute(CaseRevision)},
		}),
		dex.DefineRPC(flow.GetNote, nil),
	}
}

func (*CaseFlow) UpdateNote(ctx dex.Context, update NoteUpdate) (*dex.RPCResult[dex.None], error) {
	revision, err := CaseRevision.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if err != nil && !errors.As(err, &notFound) {
		return nil, err
	}
	if err := CaseNotes.Set(ctx, update.NoteID, Note{Text: update.Text}); err != nil {
		return nil, err
	}
	if err := CaseRevision.Set(ctx, revision+1); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func updateNote(ctx context.Context, client *dex.Client, flow *CaseFlow, flowID string, update NoteUpdate) error {
	return client.InvokeRPCWithOptions(ctx, flowID, flow.UpdateNote, update, nil, dex.RPCInvokeOptions{
		LockAttributeMapInstances: []dex.AttributeLock{dex.LockAttributeMap(CaseNotes, update.NoteID)},
		LoadAttributeMapInstances: []dex.AttributeMapLoad{CaseNotes.Load(update.NoteID)},
	})
}
```

### Hard-delete Attributes

```go
var ModelAPIKey = dex.DefineAttribute[string]("model-api-key", dex.HardDeleteOnNull())
```

- Pass it at start with `dex.InitialAttribute(ModelAPIKey, apiKey)` in
  `StartFlowOptions.Attributes`. `InitialAttribute` returns an error; check it.
- `Delete`, or `Set` with nil, removes the value permanently. A deleted value
  reads as `*dex.AttributeNotFoundError`.
- Only string and object value types are allowed.
- A write or delete can become visible before its attempt commits. Keep the
  handler safe to repeat, and never read-modify-write the value.

## Channel and ChannelMap

- `dex.DefineChannel[T](name)` is a durable FIFO queue. `dex.DefineChannelMap[T]`
  gives one queue per instance name. List them in `PersistenceSchema.Channels`.
- Publish from an RPC or a Step with `channel.Publish(ctx, value)`.
  `GetConditionResults(ctx)` returns the consumed values.
- `PendingMessages` and `FindPendingMessage` need the Channel loaded
  through `ExecuteLoadChannels`, `RPCOptions.LoadChannels`, or the map
  variants; otherwise they return `*dex.ChannelMessagesNotLoadedError`.
- Set `RPCOptions.IsTransactional` when an RPC deletes and publishes as one
  unit.
- Runnable: [Channel example](https://github.com/superdurable/dex/blob/main/examples/go/primitives/channel/workflow.go).

## RPC

```go
func (*OrderApprovalFlow) SubmitApproval(
	ctx dex.Context,
	decision ApprovalDecision,
) (*dex.RPCResult[dex.None], error) {
	if err := ApprovalDecisions.Publish(ctx, decision); err != nil {
		return nil, err
	}
	return &dex.RPCResult[dex.None]{}, nil
}

func (*OrderApprovalFlow) GetOrderStatus(
	ctx dex.Context,
	_ dex.None,
) (*dex.RPCResult[string], error) {
	status, err := OrderStatus.Get(ctx)
	var notFound *dex.AttributeNotFoundError
	if errors.As(err, &notFound) {
		return &dex.RPCResult[string]{Output: "new"}, nil
	}
	if err != nil {
		return nil, err
	}
	return &dex.RPCResult[string]{Output: status}, nil
}

type generateReport struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (*ReportFlow) RestartReport(_ dex.Context, query string) (*dex.RPCResult[bool], error) {
	result := &dex.RPCResult[bool]{
		Output:    true,
		NextSteps: []dex.StepMovement{dex.MovementOf(generateReport{}, query)},
	}
	return result.CancelSteps(generateReport{}), nil
}
```

- An RPC is a bound Flow method with the shape
  `func (flow *F) VerbNoun(ctx dex.Context, input IN) (*dex.RPCResult[OUT], error)`.
  Only methods listed in `GetRPCs` through `dex.DefineRPC` are RPCs.
- `dex.RPCOptions` fixes the timeout, locks, `IsTransactional`, and loads at
  registration. `RPCOptions.Name` sets the protocol name every language's
  Client calls; set it, as a stable compile-time string, when another
  language's code names the RPC.
- Callers invoke `client.InvokeRPC(ctx, flowID, flow.Method, input, &output)`.
  Use `InvokeRPCWithOptions` only to add request-chosen map locks and loads.
- `RPCResult.NextSteps` moves Steps. `RPCResult.CancelSteps(...)` cancels a
  Step type Flow-wide; `RestartReport` cancels and restarts `generateReport`
  in one result.

## Stream

- `dex.DefineStream[T](name, capacityBytes)` defines an ordered progress feed.
  List it in `PersistenceSchema.Streams`.
- A Step writes with `stream.Write(ctx, value)`. For text output, wrap the
  Stream with `dex.NewBufferedTextStream(ctx, stream, options...)`; it flushes
  when the invocation ends.
- A reader calls `client.ReadStream(ctx, flowID, stream, resumeToken, &value)`
  and keeps `StreamMessage.ResumeToken` for the next call.
- `client.ListStreamMessages(ctx, flowID, stream, pageSize, beforePageToken, &page)`
  returns newest-first pages. Pass `NextPageToken` back unchanged.

## SubFlow

```go
type awaitReview struct {
	dex.StepDefaults
	child *ChildReviewFlow
}

func (step awaitReview) WaitFor(_ dex.Context, documentID string) (*dex.Wait, error) {
	return dex.Until(dex.SubFlow(step.child, documentID)), nil
}

func (awaitReview) Execute(ctx dex.Context, _ string) (*dex.StepDecision, error) {
	result, err := dex.SubFlowResult(ctx)
	if err != nil {
		return nil, err
	}
	var review string
	if err := result.DecodeSingleOutput(&review); err != nil {
		return nil, err
	}
	return dex.GracefulComplete(review), nil
}
```

- `dex.SubFlow(childFlow, input, dex.SubFlowOptions{...})` is a Wait condition.
  Register parent and child in the same Registry.
- `SubFlowOptions` sets the child's timeout, reuse policy, initial Attributes,
  and condition ID. `dex.SubFlowID(ctx)` returns the child's Flow ID.
- Runnable: [SubFlow example](https://github.com/superdurable/dex/blob/main/examples/go/primitives/subflow/parent_flow.go).

## Client

```go
func startAndWait(ctx context.Context, client *dex.Client, flow *OrderApprovalFlow, order Order) (string, error) {
	flowID := "order-" + order.OrderID
	if _, err := client.StartFlow(ctx, flow, flowID, order, dex.StartFlowOptions{}); err != nil {
		return "", err
	}
	if err := client.InvokeRPC(ctx, flowID, flow.SubmitApproval,
		ApprovalDecision{IsApproved: true, Approver: "ops"}, nil); err != nil {
		return "", err
	}
	result, err := client.WaitForFlow(ctx, flowID, dex.WaitForFlowOptions{NeedsResults: true})
	if err != nil {
		return "", err
	}
	if result.Status != dex.FlowCompleted {
		return "", errors.New("order flow did not complete: " + result.ErrorMessage)
	}
	var status string
	if _, err := client.GetAttributes(ctx, flowID, dex.ReadAttribute(OrderStatus, &status)); err != nil {
		return "", err
	}
	return status, nil
}

func waitForCaseRevision(ctx context.Context, client *dex.Client, flowID string, revision int64) (int64, error) {
	var current int64
	err := client.WaitForAttributeMatch(ctx, flowID, CaseRevision,
		dex.AttributeMatchGreaterThanOrEqual(revision), &current, dex.WaitForAttributeOptions{})
	return current, err
}
```

| Need | Go Client call |
| --- | --- |
| Start a Flow | `StartFlow(ctx, flow, flowID, input, options)` |
| Wait for the terminal result | `WaitForFlow(ctx, flowID, options)` |
| Read committed Attributes | `GetAttributes(ctx, flowID, reads...)` |
| Mutate state or compute a snapshot | `InvokeRPC` / `InvokeRPCWithOptions` |
| Wait for a committed Attribute value | `WaitForAttributeMatch` / `WaitForAttributeMapInstanceMatch` |
| Wait for one Step execution | `WaitForStepCompletion(ctx, flowID, dex.StepExecutionID{StepType: ...}, options)` |
| One-off status of a known Flow | `DescribeFlow(ctx, flowID)` |
| Find Flows by indexed Attributes | `SearchFlows(ctx, query, pageSize, nextPageToken)` |
| Read or list Stream output | `ReadStream` / `ListStreamMessages` |
| Stop a Flow | `StopFlow(ctx, flowID, dex.StopOptions{...})` |

- `StopFlow` returns `*dex.FlowNotActiveOrNotFoundError` when no active run
  exists and `*dex.FlowClosingError` while the Flow closes. Treat both as
  already stopped (`errors.As`). Return any other error.
- `WaitForFlow` may return `*dex.LongPollTimeoutError` when the Server ends one
  long poll. Call it again.
- After the run closes, `WaitForAttributeMatch` returns
  `*dex.FlowNotActiveOrNotFoundError`; read the final value with
  `GetAttributes`. Its output pointer receives the actual matched value.

## Client Attribute reads

- Pass `dex.ReadAttribute(attribute, &value)` or
  `dex.ReadAttributeMapInstance(attributeMap, instance, &value)` for each value
  to `client.GetAttributes(ctx, flowID, reads...)`.
- An unset value leaves its destination unchanged. Use the returned
  `AttributeReadResult.IsSet` or `IsMapInstanceSet` when unset must differ
  from a stored zero value.

## StepOptions, durability, and heartbeat

- `StepOptions` holds per-method timeouts, `HeartbeatTimeout`, `WaitForRetry`
  and `ExecuteRetry` (`*dex.RetryPolicy`), failure routes, durability, locks,
  and loads. Leave a field zero to use the default.
- A Step with a call that can stay silent past `HeartbeatTimeout` sets
  `HeartbeatTimeout` to at least that call's `ExecuteMethodTimeout`, or
  heartbeats from a loop of short calls. It also sets
  `ExecuteRetry: &dex.RetryPolicy{MaximumAttempts: n, TotalDuration: d}` with
  `d` sized as in [step.md](../core/step.md#time-bounds).
- Route an exhausted `Execute` with
  `ExecuteFailure: dex.ProceedToOnExecuteFailure(recoveryStep{}, nil)`. Route an
  exhausted `WaitFor` with `WaitForFailure: dex.ProceedOnWaitForFailure`; the
  following `Execute` sees `ctx.WaitForMethodFailed()`.
- Durability is `StepDurabilitySync` or `StepDurabilityAsync`. Set a Flow
  default with `FlowConfig.StepDurability` through
  `StartFlowOptions.ConfigOverride`, and override `WaitForDurability` or
  `ExecuteDurability` per method.
- `Context` embeds `context.Context`. Pass `ctx` into external calls; its
  deadline is the attempt deadline. Check `ctx.Err()` in long loops.
- Key an effect with `ctx.FlowID()` plus `ctx.StepExecutionID()`, adding
  `ctx.RunID()` when the Flow ID can have later runs; never `ctx.Attempt()`.
- `ctx.FlowStartedAt()` is the run's start time; use it, not `time.Now()`, for
  stable values.

```go
type ImportCheckpoint struct {
	NextBatch int `json:"nextBatch"`
}

type importRecords struct {
	dex.StepDefaultsNoWaitFor[int]
}

func (importRecords) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: time.Hour,
		HeartbeatTimeout:     time.Minute,
	}
}

func (importRecords) Execute(ctx dex.Context, batchCount int) (*dex.StepDecision, error) {
	var checkpoint ImportCheckpoint
	if _, err := ctx.GetLastHeartbeatValue(&checkpoint); err != nil {
		return nil, err
	}
	for batch := checkpoint.NextBatch; batch < batchCount; batch++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		// Import one batch idempotently here.
		if err := ctx.RecordHeartbeat(ImportCheckpoint{NextBatch: batch + 1}); err != nil {
			return nil, err
		}
	}
	return dex.GracefulComplete(batchCount), nil
}
```

- `RecordHeartbeat` keeps a long attempt alive and stores a checkpoint for the
  next attempt.
- `GetLastHeartbeatValue` returns false and leaves the target unchanged when
  no checkpoint exists.
