# Go patterns

| Pattern | Go example | Go notes |
| --- | --- | --- |
| Static parallel Steps | [parallel/static.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/parallel/static.go) | `dex.GoToMany(dex.MovementOf(a, x), dex.MovementOf(b, x))` |
| Dynamic parallel Steps | [parallel/dynamic.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/parallel/dynamic.go) | Build `[]dex.StepMovement` from input |
| Await all | [parallel/await_parallel.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/parallel/await_parallel.go) | `dex.DefineJoin`; skeleton below |
| First win | [parallel/first_win.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/parallel/first_win.go) | Winner returns a decision with `.CancelSiblingSteps(...)` |
| Parallel SubFlows | [parallel-subflows/](https://github.com/superdurable/dex/tree/main/examples/go/patterns/parallel-subflows) | `dex.AllOf` over `dex.SubFlow` conditions |
| Polling with WaitFor Timer | [polling-with-timer/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/polling-with-timer/workflow.go) | `dex.Until(dex.Timer(...))`, then `dex.GoTo` to the same Step with the next round |
| Polling with long-running Step heartbeat | [polling/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/polling/workflow.go) | Skeleton below |
| Cron | [cron/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/cron/workflow.go) | Timer raced with trigger and skip Channels |
| Reminder | [reminders/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/reminders/workflow.go) | Timer raced with an opt-out Channel |
| Idle Timer (Inactivity tracker) | [inactiveness-tracker-timer/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/inactiveness-tracker-timer/workflow.go) | Activity restarts the wait |
| Idle Timer with Resolution (Inbound event loop) | [inbound-event-loop/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/inbound-event-loop/workflow.go) | AnyOf replies, resolutions, and a Timer; closes with `dex.ForceCompleteIfChannelsEmpty` |
| Execute failure recovery | [recovery/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/recovery/workflow.go) | `ProceedToOnExecuteFailure` |
| Fail fast on permanent errors | [fail-fast/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/fail-fast/workflow.go) | Execute routes a confirmed permanent provider error instead of retrying |
| WaitFor failure recovery | [proceed-on-wait-failure/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/primitives/proceed-on-wait-failure/workflow.go) | `ProceedOnWaitForFailure` plus `ctx.WaitForMethodFailed()` |
| Manual recovery | [intervention/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/intervention/workflow.go) | Operator decision Channels behind verb-named RPCs |
| Graceful timeout | [timeout/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/timeout/workflow.go) | Flow implements `HandleTimeout(ctx)` |
| Internal Channel drain | [drain-channels/internal-drain/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/drain-channels/internal-drain/workflow.go) | Finalize after accepted messages drain |
| External publishing drain | [drain-channels/external-publishing/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/drain-channels/external-publishing/workflow.go) | `dex.ForceCompleteIfChannelsEmpty`; the controller starts first with `IDReusePolicy: dex.IDReuseAllowIfNotRunning`, a per-message `RequestID`, and `AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true}`; on `FlowAlreadyStartedError` it publishes with `InvokeRPCWithOptions` and a per-message `RequestID` |
| Control Long-Running Work | [control-long-running-work/record_backfill_flow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/control-long-running-work/record_backfill_flow.go) | RPCs write batch size and stop Attributes; each batch reads them first |
| Responsive Step completion | [wait-for-step-completion/](https://github.com/superdurable/dex/tree/main/examples/go/patterns/wait-for-step-completion) | `client.WaitForStepCompletion` |
| Responsive Attribute match | Skeleton in [core patterns](../core/patterns/channels-and-updates.md#attribute-match) | Revision Attribute under one lock |
| Responsive Stream | [primitives/stream/controller.go](https://github.com/superdurable/dex/blob/main/examples/go/primitives/stream/controller.go) | `ReadStream` with resume tokens |
| Entity Flow with Attribute Sync (Entity store) | [entity-store/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/entity-store/workflow.go) | `SyncToAttributeStore`; RPC-only Flow |
| Entity Flow | [entity-flow/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/entity-flow/workflow.go) | One long-lived Flow per entity; locked RPCs, Client reads |
| Child Flows with business identity | [child-flows-business-identity/order_fulfillment_flow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/child-flows-business-identity/order_fulfillment_flow.go) | Top-level child Flows with stable Flow IDs that report back durably |
| Sequentially chunked AttributeMap | [sequentially-chunked-attribute-map/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/sequentially-chunked-attribute-map/workflow.go) | Load one chunk per call with `RPCInvokeOptions` |
| Hash-partitioned AttributeMap | [hash-partitioned-attribute-map/workflow.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/hash-partitioned-attribute-map/workflow.go) | Same bucket in the lock and the load |

## Await all

```go
var WorkCompletedJoin = dex.DefineJoin[int]("parallel-complete")

type awaitInit struct{ dex.StepDefaultsNoWaitFor[int] }

func (awaitInit) Execute(ctx dex.Context, count int) (*dex.StepDecision, error) {
	branchBuilders := make([]func(dex.JoinRound) dex.StepMovement, 0, count)
	for index := range count {
		branchBuilders = append(branchBuilders, func(round dex.JoinRound) dex.StepMovement {
			return dex.MovementOf(awaitWork{}, WorkItem{Index: index, Round: round})
		})
	}
	movements, err := WorkCompletedJoin.Fork(ctx, branchBuilders, func(round dex.JoinRound) dex.StepMovement {
		return dex.MovementOf(awaitStep{}, round)
	})
	if err != nil {
		return nil, err
	}
	return dex.GoToMany(movements...), nil
}

type WorkItem struct {
	Index int           `json:"index"`
	Round dex.JoinRound `json:"round"`
}

type awaitWork struct {
	dex.StepDefaultsNoWaitFor[WorkItem]
}

func (awaitWork) Execute(ctx dex.Context, input WorkItem) (*dex.StepDecision, error) {
	// Do the work for input.Index here.
	return WorkCompletedJoin.EndBranch(ctx, input.Round, input.Index)
}

type awaitStep struct{ dex.StepDefaults }

func (awaitStep) WaitFor(_ dex.Context, round dex.JoinRound) (*dex.Wait, error) {
	return dex.Until(WorkCompletedJoin.ForAllBranches(round)), nil
}

func (awaitStep) Execute(ctx dex.Context, round dex.JoinRound) (*dex.StepDecision, error) {
	completedIndexes, err := WorkCompletedJoin.BranchResults(ctx, round)
	if err != nil {
		return nil, err
	}
	return dex.GracefulComplete(len(completedIndexes)), nil
}
```

- Register the Join in `PersistenceSchema.Channels`. `Fork` returns the branch
  and join movements for one `dex.GoToMany`; each worker returns
  `EndBranch`, and the join Step reads `BranchResults`.
- A partial join waits `ForBranches(round, n)` or `ForFirstBranch(round)`, and
  the next round's split Step resets with `ForRemainingBranches`; see
  [partial_joins.go](https://github.com/superdurable/dex/blob/main/examples/go/patterns/workflow-patterns/partial_joins.go).
- First-win losers and branches of a cancelling join pass `ctx` to calls that
  accept it, such as `http.NewRequestWithContext(ctx, ...)`. Withdraw with a
  fresh bounded context, not the canceled `ctx`.

## Polling

The long-running Step heartbeat shape; its StepOptions alone bound the wait:

```go
const (
	pollInterval   = 5 * time.Second
	jobCallTimeout = 10 * time.Second
	maxJobWait     = 30 * time.Minute
)

var JobProgress = dex.DefineStream[JobStatus]("job-progress", 1<<20)

type awaitJob struct {
	dex.StepDefaultsNoWaitFor[string]
	jobs JobService
}

type recordJobWaitFailure struct {
	dex.StepDefaultsNoWaitFor[string]
}

func (awaitJob) GetStepOptions() *dex.StepOptions {
	return &dex.StepOptions{
		ExecuteMethodTimeout: maxJobWait,
		HeartbeatTimeout:     time.Minute,
		ExecuteRetry: &dex.RetryPolicy{
			InitialInterval:    time.Second,
			BackoffCoefficient: 2,
			MaximumAttempts:    3,
			TotalDuration:      maxJobWait,
		},
		ExecuteFailure: dex.ProceedToOnExecuteFailure(recordJobWaitFailure{}, nil),
	}
}

func (step awaitJob) Execute(ctx dex.Context, jobID string) (*dex.StepDecision, error) {
	var reportedState JobState
	if _, err := ctx.GetLastHeartbeatValue(&reportedState); err != nil {
		return nil, err
	}
	for {
		callCtx, cancel := context.WithTimeout(ctx, jobCallTimeout)
		status, err := step.jobs.GetJobStatus(callCtx, jobID)
		cancel()
		if err != nil {
			return nil, dex.ErrorWithStack(err)
		}
		switch status.State {
		case JobSucceeded:
			return dex.GracefulComplete(status.Result), nil
		case JobFailed:
			return dex.ForceFail("job " + jobID + " failed"), nil
		}
		if status.State != reportedState {
			if err := JobProgress.Write(ctx, status); err != nil {
				return nil, err
			}
			reportedState = status.State
		} else if err := ctx.RecordHeartbeat(reportedState); err != nil {
			return nil, err
		}
		time.Sleep(pollInterval)
	}
}

func (recordJobWaitFailure) Execute(ctx dex.Context, jobID string) (*dex.StepDecision, error) {
	failure := ctx.RecoveryError()
	if failure == nil {
		return dex.ForceFail("waiting for job " + jobID + " failed"), nil
	}
	return dex.ForceFail("waiting for job " + jobID + " failed: " + failure.Detail), nil
}
```

- Bound each call with `context.WithTimeout(ctx, ...)`. Do not `select` on
  `ctx.Done()` around `time.Sleep`; Dex cancels `ctx` on expiry.
- Keep `pollInterval + jobCallTimeout <= HeartbeatTimeout - 10s`.
