# Testing Go applications

Read [core testing](../core/testing.md) first. This page gives the Go harness.

## Rules

- Build the test Worker and Client with the application's own
  `StartApplication` and Registry constructor.
- Bound every call with `context.WithTimeout`.
- Wait with Client long polls (`WaitForFlow`, `WaitForAttributeMatch`,
  `WaitForStepCompletion`, `ReadStream`) or `require.Eventually`, never
  `time.Sleep`.
- On failure, report the Flow ID, run ID, status, and error message.

## Harness

```go
var testApplication *Application

func TestMain(m *testing.M) {
	cacheDir, err := os.MkdirTemp("", "order-flow-test-")
	if err != nil {
		panic(err)
	}
	testApplication, err = StartApplication("127.0.0.1:8801", cacheDir, fakeShipping{})
	if err != nil {
		panic(err)
	}
	code := m.Run()
	stopContext, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	stopErr := testApplication.Stop(stopContext)
	cancel()
	if stopErr != nil {
		panic(stopErr)
	}
	if err := os.RemoveAll(cacheDir); err != nil {
		panic(err)
	}
	os.Exit(code)
}

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func newFlowID(t *testing.T, prefix string) string {
	t.Helper()
	return prefix + "-" + t.Name() + "-" + time.Now().UTC().Format("150405.000000000")
}

func TestOrderApprovalShipsApprovedOrder(t *testing.T) {
	ctx := testContext(t)
	flow := &OrderApprovalFlow{}
	flowID := newFlowID(t, "order")
	order := Order{OrderID: flowID, Amount: 100}

	_, err := testApplication.client.StartFlow(ctx, flow, flowID, order, dex.StartFlowOptions{})
	if err != nil {
		t.Fatal(err)
	}
	err = testApplication.client.InvokeRPC(ctx, flowID, flow.SubmitApproval,
		ApprovalDecision{IsApproved: true, Approver: "test"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := testApplication.client.WaitForFlow(ctx, flowID, dex.WaitForFlowOptions{NeedsResults: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != dex.FlowCompleted {
		t.Fatalf("flow %s ended with %s: %s", flowID, result.Status, result.ErrorMessage)
	}
}
```

`StartApplication` is the bootstrap from [go.md](go.md#bootstrap). A Client
call may pass any value of the registered Flow type.

## Failure assertions

A fake decides its behavior from the input, never from which Worker runs it:

```go
type fakeShipping struct{}

func (fakeShipping) Ship(_ context.Context, orderID string, _ string) error {
	if strings.HasPrefix(orderID, "fail-") {
		return errors.New("carrier rejected the shipment")
	}
	return nil
}

func TestOrderApprovalFailsWhenShippingFails(t *testing.T) {
	ctx := testContext(t)
	flow := &OrderApprovalFlow{}
	flowID := newFlowID(t, "fail-order")
	order := Order{OrderID: flowID, Amount: 100}

	if _, err := testApplication.client.StartFlow(ctx, flow, flowID, order, dex.StartFlowOptions{}); err != nil {
		t.Fatal(err)
	}
	_, err := testApplication.client.StartFlow(ctx, flow, flowID, order, dex.StartFlowOptions{})
	var alreadyStarted *dex.FlowAlreadyStartedError
	if !errors.As(err, &alreadyStarted) {
		t.Fatalf("second start returned %v, want *dex.FlowAlreadyStartedError", err)
	}
	err = testApplication.client.InvokeRPC(ctx, flowID, flow.SubmitApproval,
		ApprovalDecision{IsApproved: true, Approver: "test"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	result, err := testApplication.client.WaitForFlow(ctx, flowID, dex.WaitForFlowOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if result.Status != dex.FlowFailed || result.ErrorType != dex.FlowErrorWorkerMethod {
		t.Fatalf("flow %s ended with %s (%v): %s", flowID, result.Status, result.ErrorType, result.ErrorMessage)
	}
}
```

- A failed or canceled Flow is a `FlowResult.Status`, not a Go error from
  `WaitForFlow`. Check `ErrorType` and `ErrorMessage` too.
- Assert a recovery Step's durable outcome with `client.GetAttributes`. To
  wait for it while the Flow stays open, use `WaitForStepCompletion` with
  `dex.StepExecutionID{StepType: dex.GetFinalStepType[Order](recoveryStep{})}`.

## Crash and replacement tests

- `Worker.Stop` drains running handlers, so it cannot simulate a crash during
  `Execute`. Run the Worker as a subprocess and send `SIGKILL`.
- Never stop the shared `testApplication` Worker. A replacement test starts
  the replacement Worker before it stops the old one, or starts its own Worker.
- To act while a Step runs, have the fake close a `started` channel when it is
  called, and wait on it under a `context.WithTimeout`.
- Fakes record every call and never deduplicate, so a test can count
  duplicate effects.
- Prove a type rename by finishing, on the renamed code, a Flow run started
  on the old code.

## Commands

The runnable suite is [examples/go/integ](https://github.com/superdurable/dex/tree/main/examples/go/integ).

```bash
dexcli dev
cd examples/go
make e2eTests
```
