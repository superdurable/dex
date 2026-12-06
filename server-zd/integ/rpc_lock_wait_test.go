// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package integ

import (
	"context"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"github.com/superdurable/dex/server-zd/integ/workflow/request_id_dedup"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type rpcLockWaitWorker struct {
	*request_id_dedup.Handler
	mu          sync.Mutex
	order       []string
	stepEntered chan struct{}
	releaseStep chan struct{}
}

type rpcLockWaitRun struct {
	client  dexpb.FlowServiceClient
	ctx     context.Context
	flowID  string
	worker  *rpcLockWaitWorker
	process *binaryDexProcess
}

func TestRPCLockWaitPriorityAndFIFO(t *testing.T) {
	run := startRPCLockWaitRun(t, []string{"balance"})
	holder := run.holdRPC(t, "balance")
	run.startExecute(t)
	require.Eventually(t, func() bool {
		state, err := run.client.GetFlowState(run.ctx, &dexpb.GetFlowStateRequest{FlowId: run.flowID})
		if err != nil {
			return false
		}
		for _, step := range state.GetActiveStepExecutions() {
			if step.GetExecuteInvocation().GetPendingReason() == dexpb.StepMethodPendingReason_STEP_METHOD_PENDING_REASON_WAITING_FOR_LOCKS {
				return true
			}
		}
		return false
	}, 5*time.Second, 10*time.Millisecond)
	var calls []<-chan error
	for _, name := range []string{"first", "second", "third"} {
		calls = append(calls, run.queueRPC(t, name))
	}
	duplicate := run.callAsync(run.request("second", "balance", "second"))
	run.worker.ReleaseGatedRPCs()
	require.NoError(t, <-holder)
	for _, call := range calls {
		require.NoError(t, <-call)
	}
	require.NoError(t, <-duplicate)
	run.awaitStep(t)
	run.worker.mu.Lock()
	defer run.worker.mu.Unlock()
	require.Equal(t, []string{"first", "second", "third", "Step"}, run.worker.order)
}

func TestRPCLockWaitBoundWhileStepHoldsLock(t *testing.T) {
	run := startRPCLockWaitRun(t, []string{"balance"})
	run.startExecute(t)
	run.awaitStep(t)
	for _, testCase := range []struct {
		name           string
		wait           *uint32
		minimum        time.Duration
		handlerSeconds int32
	}{
		{"explicit", ptr.Any(uint32(120)), 120 * time.Millisecond, 60},
		{"half-timeout", nil, 500 * time.Millisecond, 1},
		{"immediate", ptr.Any(uint32(0)), 0, 60},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			request := run.request(testCase.name, "balance", testCase.name)
			request.TimeoutSeconds = testCase.handlerSeconds
			request.LockWaitMillis = testCase.wait
			ctx, cancel := context.WithTimeout(run.ctx, 5*time.Second)
			defer cancel()
			started := time.Now()
			_, err := run.client.InvokeRPC(ctx, request)
			require.Equal(t, codes.Aborted, status.Code(err), "%v", err)
			require.Equal(t, dexpb.ErrorSubStatus_ERROR_SUB_STATUS_WORKER_API_ERROR, grpcServiceErrorResponse(t, err).GetSubStatus())
			require.GreaterOrEqual(t, time.Since(started), testCase.minimum)
			probe := run.request("probe", testCase.name)
			probe.RequestId = newRequestID()
			probe.LockWaitMillis = ptr.Any(uint32(0))
			_, err = run.client.InvokeRPC(ctx, probe)
			require.NoError(t, err, "the expired waiter released its place on every key")
		})
	}
}

func TestRPCLockWaitEndsBeforeTheCallerDeadline(t *testing.T) {
	run := startRPCLockWaitRun(t, []string{"balance"})
	run.startExecute(t)
	run.awaitStep(t)
	run.requireLockConflictBeforeCallerDeadline(t, "abandoned")
	probe := run.request("probe", "abandoned")
	probe.RequestId = newRequestID()
	probe.LockWaitMillis = ptr.Any(uint32(0))
	_, err := run.client.InvokeRPC(run.ctx, probe)
	require.NoError(t, err, "the waiter left its place on every key")
	run.worker.mu.Lock()
	defer run.worker.mu.Unlock()
	require.Equal(t, []string{"Step"}, run.worker.order)
}

func TestRPCLockWaitPastTheCallerDeadlineNeverRunsLater(t *testing.T) {
	run := startRPCLockWaitRun(t, nil)
	holder := run.holdRPC(t, "balance")
	run.requireLockConflictBeforeCallerDeadline(t, "abandoned")
	run.worker.ReleaseGatedRPCs()
	require.NoError(t, <-holder)
	next := run.request("next", "balance")
	next.LockWaitMillis = ptr.Any(uint32(0))
	_, err := run.client.InvokeRPC(run.ctx, next)
	require.NoError(t, err)
	run.worker.mu.Lock()
	defer run.worker.mu.Unlock()
	require.Equal(t, []string{"next"}, run.worker.order)
}

// A free lock is granted past the lock wait's answer time. Hand-out still ends at the transport cutoff.
func TestRPCLockWaitShortCallerDeadlineRunsOnAFreeLock(t *testing.T) {
	run := startRPCLockWaitRun(t, nil)
	for _, testCase := range []struct {
		name     string
		deadline time.Duration
		isRun    bool
	}{
		// Past the 200 ms answer margin, before the 100 ms transport margin.
		{"free-190ms", 190 * time.Millisecond, true},
		// Inside the transport margin: as without locks, no Worker gets it.
		{"free-80ms", 80 * time.Millisecond, false},
	} {
		ctx, cancel := context.WithTimeout(run.ctx, testCase.deadline)
		_, err := run.client.InvokeRPC(ctx, run.request(testCase.name, "balance"))
		cancel()
		if !testCase.isRun {
			require.Equal(t, codes.DeadlineExceeded, status.Code(err), "%v", err)
			continue
		}
		// The reply may miss so short a deadline; the RPC runs either way.
		require.Contains(t, []codes.Code{codes.OK, codes.DeadlineExceeded}, status.Code(err), "%v", err)
		require.Eventually(t, func() bool { return run.worker.hasRecorded(testCase.name) }, 5*time.Second, 10*time.Millisecond)
	}
	_, err := run.client.InvokeRPC(run.ctx, run.request("next", "balance"))
	require.NoError(t, err)
	run.worker.mu.Lock()
	defer run.worker.mu.Unlock()
	require.Equal(t, []string{"free-190ms", "next"}, run.worker.order)
}

func TestRPCLockWaitShortCallerDeadlineUnderContentionNeverRuns(t *testing.T) {
	run := startRPCLockWaitRun(t, nil)
	holder := run.holdRPC(t, "balance")
	for _, testCase := range []struct {
		name     string
		deadline time.Duration
	}{
		{"contended-150ms", 150 * time.Millisecond},
		{"contended-80ms", 80 * time.Millisecond},
	} {
		ctx, cancel := context.WithTimeout(run.ctx, testCase.deadline)
		_, err := run.client.InvokeRPC(ctx, run.request(testCase.name, "balance", testCase.name))
		cancel()
		require.Contains(t, []codes.Code{codes.Aborted, codes.DeadlineExceeded}, status.Code(err), "%v", err)
	}
	run.worker.ReleaseGatedRPCs()
	require.NoError(t, <-holder)
	next := run.request("next", "balance", "contended-150ms", "contended-80ms")
	next.LockWaitMillis = ptr.Any(uint32(0))
	_, err := run.client.InvokeRPC(run.ctx, next)
	require.NoError(t, err, "the short-deadline calls left every queue")
	run.worker.mu.Lock()
	defer run.worker.mu.Unlock()
	require.Equal(t, []string{"next"}, run.worker.order)
}

func TestRPCLockWaitQueueLimits(t *testing.T) {
	for _, testCase := range []struct {
		name  string
		keys  []string
		limit int
	}{
		{"key", []string{"balance"}, 64},
		{"run", []string{"a", "b", "c", "d", "e"}, 256},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			run := startRPCLockWaitRun(t, nil)
			holder := run.holdRPC(t, testCase.keys...)
			results := make(chan error, testCase.limit+1)
			for index := 0; index <= testCase.limit; index++ {
				request := run.request(fmt.Sprint(index), testCase.keys[index%len(testCase.keys)])
				go run.invoke(request, results)
			}
			select {
			case err := <-results:
				require.Equal(t, codes.Aborted, status.Code(err), "%v", err)
			case <-time.After(5 * time.Second):
				t.Fatal("the full queue did not reject the extra RPC")
			}
			run.worker.ReleaseGatedRPCs()
			require.NoError(t, <-holder)
			for range testCase.limit {
				require.NoError(t, <-results)
			}
		})
	}
}

func TestRPCLockWaitEndsOnPendingClose(t *testing.T) {
	run := startRPCLockWaitRun(t, nil)
	holder := run.holdRPC(t, "balance")
	waiter := run.queueRPC(t, "waiting")
	run.startExecute(t)
	run.awaitStep(t)
	run.worker.releaseStep <- struct{}{}
	err := <-waiter
	require.Equal(t, codes.FailedPrecondition, status.Code(err), "%v", err)
	require.Equal(t, dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_CLOSING, grpcServiceErrorResponse(t, err).GetSubStatus())
	run.worker.ReleaseGatedRPCs()
	require.NoError(t, <-holder)
}

func TestRPCLockWaitEndsOnCoordinatorStop(t *testing.T) {
	run := startRPCLockWaitRun(t, nil)
	holder := run.holdRPC(t, "balance")
	waiter := run.queueRPC(t, "waiting")
	stopped := make(chan struct{})
	go func() {
		run.process.stop(t)
		close(stopped)
	}()
	err := <-waiter
	require.Equal(t, codes.Unavailable, status.Code(err), "%v", err)
	run.worker.ReleaseGatedRPCs()
	holderErr := <-holder
	require.Contains(t, []codes.Code{codes.OK, codes.Unavailable}, status.Code(holderErr), "%v", holderErr)
	<-stopped
}

func startRPCLockWaitRun(t *testing.T, executeKeys []string) *rpcLockWaitRun {
	t.Helper()
	worker := &rpcLockWaitWorker{
		Handler:     request_id_dedup.NewHandler(),
		stepEntered: make(chan struct{}),
		releaseStep: make(chan struct{}, 1),
	}
	target := startWorker(t, worker)
	runtime, process := startBinaryDexServiceInDirectory(t, serverZDTestConfig{}, t.TempDir())
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	t.Cleanup(cancel)
	t.Cleanup(worker.ReleaseGatedRPCs)
	t.Cleanup(func() { close(worker.releaseStep) })
	run := &rpcLockWaitRun{client: runtime.FlowClient, process: process, flowID: newRequestID(), ctx: ctx, worker: worker}
	_, err := run.client.StartFlow(ctx, &dexpb.StartFlowRequest{
		RequestId:        newRequestID(),
		FlowId:           run.flowID,
		FlowType:         request_id_dedup.WorkflowType,
		StartStepType:    request_id_dedup.HoldStep,
		StepOptions:      &dexpb.StepOptions{ExecuteLockAttributeKeys: executeKeys},
		FlowStartOptions: withWorkerTarget(nil, target),
	})
	require.NoError(t, err)
	return run
}

func (run *rpcLockWaitRun) startExecute(t *testing.T) {
	t.Helper()
	_, err := run.client.PublishToChannel(run.ctx, &dexpb.PublishToChannelRequest{
		FlowId:   run.flowID,
		Messages: []*dexpb.ChannelMessage{{ChannelName: request_id_dedup.HoldChannelName}},
	})
	require.NoError(t, err)
}

func (run *rpcLockWaitRun) awaitStep(t *testing.T) {
	t.Helper()
	select {
	case <-run.worker.stepEntered:
	case <-run.ctx.Done():
		t.Fatal(run.ctx.Err())
	}
}

func (run *rpcLockWaitRun) holdRPC(t *testing.T, keys ...string) <-chan error {
	t.Helper()
	holder := run.callAsync(run.request("gated-holder", keys...))
	select {
	case <-run.worker.RPCEntered():
	case err := <-holder:
		t.Fatalf("holder ended before acquiring locks: %v", err)
	case <-run.ctx.Done():
		t.Fatal(run.ctx.Err())
	}
	return holder
}

func (run *rpcLockWaitRun) queueRPC(t *testing.T, name string) <-chan error {
	t.Helper()
	waiter := run.callAsync(run.request(name, "balance", name))
	// A fail-fast probe on the second key observes registration while the holder owns only balance.
	require.Eventually(t, func() bool {
		probe := run.request("probe", name)
		probe.RequestId = newRequestID()
		probe.LockWaitMillis = ptr.Any(uint32(0))
		_, err := run.client.InvokeRPC(run.ctx, probe)
		return status.Code(err) == codes.Aborted
	}, 5*time.Second, 10*time.Millisecond)
	return waiter
}

// requireLockConflictBeforeCallerDeadline invokes a waiting RPC whose 30-second default lock wait
// outlasts its caller's 2-second deadline, and requires a lock conflict before that deadline.
func (run *rpcLockWaitRun) requireLockConflictBeforeCallerDeadline(t *testing.T, name string) {
	t.Helper()
	request := run.request(name, "balance", name)
	ctx, cancel := context.WithTimeout(run.ctx, 2*time.Second)
	defer cancel()
	started := time.Now()
	_, err := run.client.InvokeRPC(ctx, request)
	require.Less(t, time.Since(started), 2*time.Second)
	require.Equal(t, codes.Aborted, status.Code(err), "%v", err)
	require.Equal(t, dexpb.ErrorSubStatus_ERROR_SUB_STATUS_WORKER_API_ERROR, grpcServiceErrorResponse(t, err).GetSubStatus())
}

func (run *rpcLockWaitRun) request(name string, keys ...string) *dexpb.InvokeRPCRequest {
	request := recordInputRequest(run.flowID, name, name)
	request.TimeoutSeconds = 60
	request.LockAttributeKeys = keys
	return request
}

func (run *rpcLockWaitRun) callAsync(request *dexpb.InvokeRPCRequest) <-chan error {
	result := make(chan error, 1)
	go run.invoke(request, result)
	return result
}

func (run *rpcLockWaitRun) invoke(request *dexpb.InvokeRPCRequest, result chan<- error) {
	_, err := run.client.InvokeRPC(run.ctx, request)
	result <- err
}

func (worker *rpcLockWaitWorker) InvokeWorkerRPC(ctx context.Context, request *dexpb.InvokeWorkerRPCRequest) (*dexpb.InvokeWorkerRPCResponse, error) {
	name := request.GetInput().GetStringValue()
	if name == "gated-holder" {
		return worker.Handler.InvokeWorkerRPC(ctx, request)
	}
	if name != "probe" {
		worker.record(name)
	}
	return &dexpb.InvokeWorkerRPCResponse{Output: request.Input}, nil
}

func (worker *rpcLockWaitWorker) InvokeExecuteMethod(ctx context.Context, request *dexpb.InvokeExecuteMethodRequest) (*dexpb.InvokeExecuteMethodResponse, error) {
	worker.record("Step")
	close(worker.stepEntered)
	select {
	case <-worker.releaseStep:
		return worker.Handler.InvokeExecuteMethod(ctx, request)
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (worker *rpcLockWaitWorker) record(name string) {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	worker.order = append(worker.order, name)
}

func (worker *rpcLockWaitWorker) hasRecorded(name string) bool {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	return slices.Contains(worker.order, name)
}
