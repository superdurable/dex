// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//go:build integration

package command

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"testing"

	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
)

type testFlowService struct {
	dexpb.UnimplementedFlowServiceServer

	mu                  sync.Mutex
	loadCalls           int
	loadRequest         *dexpb.LoadBlobsRequest
	startCalls          int
	stopCalls           int
	streamWriteCalls    int
	skipTimerCalls      int
	waitStepCalls       int
	updateConfigCalls   int
	startRequest        *dexpb.StartFlowRequest
	stopRequest         *dexpb.StopFlowRequest
	streamWriteRequest  *dexpb.WriteStreamRequest
	waitRequest         *dexpb.WaitForFlowRequest
	skipTimerRequest    *dexpb.SkipTimerRequest
	waitStepRequest     *dexpb.WaitForStepCompletionRequest
	updateConfigRequest *dexpb.UpdateFlowConfigRequest
	timeTravelCalls     int
	timeTravelRequest   *dexpb.ResetFlowRequest
	cloneForkCalls      int
	cloneForkRequest    *dexpb.CloneForkFlowRequest
	waitStarted         chan struct{}
	waitOnce            sync.Once
	serverInfo          *dexpb.ServerInfo
	serverInfoFailure   error
}

func (s *testFlowService) GetServerInfo(
	context.Context,
	*emptypb.Empty,
) (*dexpb.ServerInfo, error) {
	if s.serverInfoFailure != nil {
		return nil, s.serverInfoFailure
	}
	if s.serverInfo != nil {
		return s.serverInfo, nil
	}
	_, clientMaximum := dex.SupportedServerProtocolVersionRange()
	return &dexpb.ServerInfo{
		ServerVersion:                   "test-server",
		MinimumSupportedProtocolVersion: 1,
		CurrentProtocolVersion:          clientMaximum,
		ServerEngine:                    dexpb.ServerEngine_SERVER_ENGINE_ZD,
	}, nil
}

func (s *testFlowService) StartFlow(
	_ context.Context,
	request *dexpb.StartFlowRequest,
) (*dexpb.StartFlowResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.startCalls++
	s.startRequest = request
	return &dexpb.StartFlowResponse{RunId: "run-started"}, nil
}

func (s *testFlowService) HealthCheck(context.Context, *emptypb.Empty) (*dexpb.HealthInfo, error) {
	return &dexpb.HealthInfo{Condition: "SERVING", Hostname: "test", Duration: 7}, nil
}

func (s *testFlowService) SearchFlows(
	context.Context,
	*dexpb.SearchFlowsRequest,
) (*dexpb.SearchFlowsResponse, error) {
	return &dexpb.SearchFlowsResponse{FlowRuns: []*dexpb.SearchFlowsResponseEntry{{
		FlowId: "flow-1", RunId: "run-1", FlowType: "OrderFlow",
		FlowStatus: dexpb.FlowStatus_FLOW_STATUS_RUNNING,
		IndexedAttributes: []*dexpb.KV{{
			Key: "LargeValue",
			Value: &dexpb.Value{Kind: &dexpb.Value_InternalBlobIdForStringValue{
				InternalBlobIdForStringValue: "blob-1",
			}},
		}},
	}}}, nil
}

func (s *testFlowService) LoadBlobs(
	_ context.Context,
	request *dexpb.LoadBlobsRequest,
) (*dexpb.LoadBlobsResponse, error) {
	s.mu.Lock()
	s.loadCalls++
	s.loadRequest = request
	s.mu.Unlock()
	return &dexpb.LoadBlobsResponse{Values: map[string]*dexpb.Value{
		"blob-1": {Kind: &dexpb.Value_StringValue{StringValue: "hydrated"}},
	}}, nil
}

func (s *testFlowService) StopFlow(
	_ context.Context,
	request *dexpb.StopFlowRequest,
) (*emptypb.Empty, error) {
	s.mu.Lock()
	s.stopRequest = request
	s.stopCalls++
	s.mu.Unlock()
	return &emptypb.Empty{}, nil
}

func (s *testFlowService) WriteStream(
	_ context.Context,
	request *dexpb.WriteStreamRequest,
) (*emptypb.Empty, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.streamWriteCalls++
	s.streamWriteRequest = request
	return &emptypb.Empty{}, nil
}

func (s *testFlowService) WaitForFlow(
	_ context.Context,
	request *dexpb.WaitForFlowRequest,
) (*dexpb.FlowResult, error) {
	s.mu.Lock()
	s.waitRequest = request
	s.mu.Unlock()
	return &dexpb.FlowResult{
		FlowStatus: dexpb.FlowStatus_FLOW_STATUS_COMPLETED,
		Results: []*dexpb.StepCompletionOutput{{
			CompletedStepType: "ShipOrder", CompletedStepExecutionId: "ShipOrder-1",
			CompletedStepOutput: &dexpb.Value{Kind: &dexpb.Value_InternalBlobIdForStringValue{InternalBlobIdForStringValue: "blob-1"}},
		}},
	}, nil
}

func (s *testFlowService) SkipTimer(
	_ context.Context,
	request *dexpb.SkipTimerRequest,
) (*emptypb.Empty, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.skipTimerCalls++
	s.skipTimerRequest = request
	return &emptypb.Empty{}, nil
}

func (s *testFlowService) WaitForStepCompletion(
	_ context.Context,
	request *dexpb.WaitForStepCompletionRequest,
) (*dexpb.WaitForStepCompletionResponse, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.waitStepCalls++
	s.waitStepRequest = request
	return &dexpb.WaitForStepCompletionResponse{}, nil
}

func (s *testFlowService) UpdateFlowConfig(
	_ context.Context,
	request *dexpb.UpdateFlowConfigRequest,
) (*emptypb.Empty, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updateConfigCalls++
	s.updateConfigRequest = request
	return &emptypb.Empty{}, nil
}

func (s *testFlowService) ResetFlow(
	_ context.Context,
	request *dexpb.ResetFlowRequest,
) (*dexpb.ResetFlowResponse, error) {
	s.mu.Lock()
	s.timeTravelCalls++
	s.timeTravelRequest = request
	s.mu.Unlock()
	return &dexpb.ResetFlowResponse{RunId: "run-2", RunAttempt: 3}, nil
}

func (s *testFlowService) CloneForkFlow(
	_ context.Context,
	request *dexpb.CloneForkFlowRequest,
) (*dexpb.CloneForkFlowResponse, error) {
	s.mu.Lock()
	s.cloneForkCalls++
	s.cloneForkRequest = request
	s.mu.Unlock()
	return &dexpb.CloneForkFlowResponse{
		RunId: "run-forked", SourceRunId: "run-1", SourceRunAttempt: 2, SourceEventId: 17,
	}, nil
}

func (s *testFlowService) GetFlowSummary(
	_ context.Context,
	request *dexpb.GetFlowSummaryRequest,
) (*dexpb.GetFlowSummaryResponse, error) {
	flowStatus := dexpb.FlowStatus_FLOW_STATUS_RUNNING
	if request.GetFlowId() == "terminal-flow" {
		flowStatus = dexpb.FlowStatus_FLOW_STATUS_COMPLETED
	}
	response := &dexpb.GetFlowSummaryResponse{
		FlowRunId:  &dexpb.FlowRunID{FlowId: request.GetFlowId(), RunId: "run-1"},
		FirstRunId: "run-1", FlowType: "OrderFlow", FlowStatus: flowStatus,
		StateBytes: ptr.Any(uint64(30 << 20)), MaxStateBytes: ptr.Any(uint64(64 << 20)),
	}
	switch request.GetFlowId() {
	case "old-server-flow":
		response.StateBytes, response.MaxStateBytes = nil, nil
	case "budget-only-flow":
		response.StateBytes = nil
	}
	return response, nil
}

func (s *testFlowService) GetHistoryEvents(
	context.Context,
	*dexpb.GetHistoryEventsRequest,
) (*dexpb.GetHistoryEventsResponse, error) {
	return &dexpb.GetHistoryEventsResponse{
		Events: []*dexpb.FlowHistoryEvent{{
			EventId: 1,
			Payload: &dexpb.FlowHistoryEvent_ChannelExternalPublish{
				ChannelExternalPublish: &dexpb.ChannelExternalPublishEvent{Messages: []*dexpb.ChannelMessage{{
					ChannelName: "commands",
					Value:       &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: "go"}},
				}}},
			},
		}},
		NextInternalEventId: 2,
	}, nil
}

func (s *testFlowService) GetFlowState(
	context.Context,
	*dexpb.GetFlowStateRequest,
) (*dexpb.GetFlowStateResponse, error) {
	return &dexpb.GetFlowStateResponse{
		FlowConfig: &dexpb.FlowConfig{},
		Attributes: []*dexpb.KV{{
			Key: "status", Value: &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: "ready"}},
		}},
	}, nil
}

func (s *testFlowService) WaitForHistoryEvent(
	ctx context.Context,
	_ *dexpb.WaitForHistoryEventRequest,
) (*dexpb.WaitForHistoryEventResponse, error) {
	s.waitOnce.Do(func() { close(s.waitStarted) })
	<-ctx.Done()
	return nil, ctx.Err()
}

func TestHealthAndGenericAPICallUseFlowService(t *testing.T) {
	service, address := startTestFlowService(t)
	if service == nil {
		t.Fatal("test FlowService is nil")
	}

	health := executeTestCommand(t, nil, "health", "--server", address)
	if health["condition"] != "SERVING" || health["hostname"] != "test" {
		t.Fatalf("unexpected health response: %#v", health)
	}

	raw := executeTestCommand(t, []byte("{}"), "api", "call", "HealthCheck", "--data", "-", "--server", address)
	if raw["condition"] != "SERVING" {
		t.Fatalf("unexpected api response: %#v", raw)
	}
}

func TestSearchHydratesByDefaultAndCanReturnReferences(t *testing.T) {
	service, address := startTestFlowService(t)

	hydrated := executeTestCommand(t, nil, "flow", "search", "--server", address)
	flows := hydrated["flows"].([]any)
	first := flows[0].(map[string]any)
	attributes := first["indexedAttributes"].([]any)
	if attributes[0].(map[string]any)["value"] != "hydrated" {
		t.Fatalf("expected hydrated attribute: %#v", hydrated)
	}

	references := executeTestCommand(t, nil, "flow", "search", "--server", address, "--no-hydrate")
	flows = references["flows"].([]any)
	first = flows[0].(map[string]any)
	attributes = first["indexedAttributes"].([]any)
	reference := attributes[0].(map[string]any)["value"].(map[string]any)["__dexBlobReference"].(map[string]any)
	if reference["id"] != "blob-1" || reference["kind"] != "string" {
		t.Fatalf("unexpected blob reference: %#v", reference)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.loadCalls != 1 {
		t.Fatalf("expected one hydration call, got %d", service.loadCalls)
	}
	if len(service.loadRequest.GetEntries()) != 1 ||
		service.loadRequest.GetEntries()[0].GetFlowId() != "flow-1" {
		t.Fatalf("unexpected hydration request: %#v", service.loadRequest)
	}
}

func TestMutationRequiresYesBeforeSendingRequest(t *testing.T) {
	service, address := startTestFlowService(t)
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), stdout, stderr)
	err := app.Execute(context.Background(), []string{
		"flow", "stop", "flow-1", "--run-id", "run-1", "--type", "cancel", "--server", address,
	})
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("expected confirmation error, got %v", err)
	}
	service.mu.Lock()
	if service.stopCalls != 0 {
		service.mu.Unlock()
		t.Fatalf("stop was called without confirmation")
	}
	service.mu.Unlock()

	result := executeTestCommand(t, nil,
		"flow", "stop", "flow-1", "--run-id", "run-1", "--type", "cancel", "--yes", "--server", address,
	)
	if result["stopped"] != true {
		t.Fatalf("unexpected stop result: %#v", result)
	}
}

func TestFlowStopCompleteTypesSendResult(t *testing.T) {
	service, address := startTestFlowService(t)
	executeTestCommand(t, nil,
		"flow", "stop", "flow-1", "--type", "graceful-complete", "--result", `{"summary":"done"}`, "--yes", "--server", address,
	)
	service.mu.Lock()
	request := service.stopRequest
	service.mu.Unlock()
	if request.GetStopType() != dexpb.StopType_STOP_TYPE_GRACEFUL_COMPLETE ||
		request.GetOutput().GetObjValue().GetEncoding() != "json" ||
		string(request.GetOutput().GetObjValue().GetPayload()) != `{"summary":"done"}` {
		t.Fatalf("unexpected graceful complete request: %#v", request)
	}

	executeTestCommand(t, []byte(`"closed by operator"`),
		"flow", "stop", "flow-1", "--type", "force-complete", "--result", "-", "--yes", "--server", address,
	)
	service.mu.Lock()
	request = service.stopRequest
	service.mu.Unlock()
	if request.GetStopType() != dexpb.StopType_STOP_TYPE_FORCE_COMPLETE ||
		request.GetOutput().GetStringValue() != "closed by operator" {
		t.Fatalf("unexpected force complete request: %#v", request)
	}

	executeTestCommand(t, nil,
		"flow", "stop", "flow-1", "--type", "force-complete", "--yes", "--server", address,
	)
	service.mu.Lock()
	request = service.stopRequest
	service.mu.Unlock()
	if request.GetStopType() != dexpb.StopType_STOP_TYPE_FORCE_COMPLETE || request.GetOutput() != nil {
		t.Fatalf("unexpected force complete request without result: %#v", request)
	}
}

func TestFlowStopRejectsResultForOtherTypes(t *testing.T) {
	service, address := startTestFlowService(t)
	for _, scenario := range []struct {
		name string
		args []string
	}{
		{"result with cancel", []string{"--type", "cancel", "--result", `"done"`}},
		{"invalid result JSON", []string{"--type", "graceful-complete", "--result", "{"}},
		{"unknown type", []string{"--type", "complete"}},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
			args := append([]string{"flow", "stop", "flow-1"}, scenario.args...)
			err := app.Execute(context.Background(), append(args, "--yes", "--server", address))
			if err == nil || ExitCode(err) != 2 {
				t.Fatalf("expected usage error, got %v", err)
			}
		})
	}
	t.Run("result with cancel before confirmation", func(t *testing.T) {
		app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
		err := app.Execute(context.Background(), []string{
			"flow", "stop", "flow-1", "--type", "cancel", "--result", `"done"`, "--server", address,
		})
		if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "result requires type") {
			t.Fatalf("expected result usage error before confirmation, got %v", err)
		}
	})
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stopCalls != 0 {
		t.Fatalf("stop was called after a usage error")
	}
}

func TestGenericAPIStreamWriteRequiresConfirmation(t *testing.T) {
	service, address := startTestFlowService(t)
	requestJSON := `{"flowId":"flow-1","flowType":"OrderFlow","streamName":"progress","streamCapacityBytes":"1024","value":{"stringValue":"working"},"source":"cli#writer"}`
	app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
	err := app.Execute(context.Background(), []string{
		"api", "call", "WriteStream", "--data", requestJSON, "--server", address,
	})
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("expected confirmation error, got %v", err)
	}
	service.mu.Lock()
	if service.streamWriteCalls != 0 {
		service.mu.Unlock()
		t.Fatal("Stream write was called without confirmation")
	}
	service.mu.Unlock()

	executeTestCommand(t, nil,
		"api", "call", "WriteStream", "--data", requestJSON, "--yes", "--server", address,
	)
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.streamWriteCalls != 1 || service.streamWriteRequest.GetSource() != "cli#writer" {
		t.Fatalf("unexpected Stream write request: %#v", service.streamWriteRequest)
	}
}

func TestTimeTravelRequiresConfirmationAndMapsStepMethod(t *testing.T) {
	service, address := startTestFlowService(t)
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), stdout, stderr)
	err := app.Execute(context.Background(), []string{
		"flow", "time-travel", "flow-1", "--run-id", "run-1", "--type", "step-execution-id",
		"--target", "ChargeOrder-2", "--step-method", "execute", "--reason", "retry fixed code", "--server", address,
	})
	if err == nil || ExitCode(err) != 2 {
		t.Fatalf("expected confirmation error, got %v", err)
	}
	service.mu.Lock()
	if service.timeTravelCalls != 0 {
		service.mu.Unlock()
		t.Fatal("time travel was called without confirmation")
	}
	service.mu.Unlock()

	result := executeTestCommand(t, nil,
		"flow", "time-travel", "flow-1", "--run-id", "run-1", "--type", "step-execution-id",
		"--target", "ChargeOrder-2", "--step-method", "execute", "--reason", "retry fixed code", "--yes", "--server", address,
	)
	if result["previousRunId"] != "run-1" || result["runId"] != "run-2" {
		t.Fatalf("unexpected time travel result: %#v", result)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.timeTravelCalls != 1 ||
		service.timeTravelRequest.GetStepExecutionId() != "ChargeOrder-2" ||
		service.timeTravelRequest.GetStepMethod() != dexpb.FlowResetStepMethod_FLOW_RESET_STEP_METHOD_EXECUTE {
		t.Fatalf("unexpected time travel request: %#v", service.timeTravelRequest)
	}
}

func TestTimeTravelByEventIDSendsSubFlowResetPolicy(t *testing.T) {
	service, address := startTestFlowService(t)
	result := executeTestCommand(t, nil,
		"flow", "time-travel", "flow-1", "--type", "event-id", "--target", "42",
		"--run-attempt", "2", "--sub-flow-reset-policy", "always-fail", "--yes", "--server", address,
	)
	if result["runId"] != "run-2" || result["runAttempt"] != float64(3) {
		t.Fatalf("unexpected time travel result: %#v", result)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	request := service.timeTravelRequest
	if request.GetResetType() != dexpb.FlowResetType_FLOW_RESET_TYPE_EVENT_ID || request.GetEventId() != 42 ||
		request.GetRunAttempt() != 2 ||
		request.GetSubFlowResetPolicy() != dexpb.SubFlowResetPolicy_SUB_FLOW_RESET_POLICY_ALWAYS_FAIL {
		t.Fatalf("unexpected time travel request: %#v", request)
	}
}

func TestCloneForkRequiresConfirmationAndMapsRequest(t *testing.T) {
	service, address := startTestFlowService(t)
	args := []string{
		"flow", "clone-fork", "flow-1", "--flow-id", "flow-1-fork", "--source-run-id", "run-1",
		"--type", "event-id", "--target", "17", "--run-attempt", "2", "--task-queue", "fork-queue",
		"--attributes", `[{"key":"Branch","value":"b"}]`, "--flow-timeout", "1m",
		"--sub-flow-reset-policy", "attach-else-reject", "--request-id", "clone-1",
		"--reason", "branch session", "--server", address,
	}
	app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
	if err := app.Execute(context.Background(), args); err == nil || ExitCode(err) != 2 {
		t.Fatalf("expected confirmation error, got %v", err)
	}
	service.mu.Lock()
	if service.cloneForkCalls != 0 {
		service.mu.Unlock()
		t.Fatal("clone fork was called without confirmation")
	}
	service.mu.Unlock()

	result := executeTestCommand(t, nil, append(args, "--yes")...)
	if result["flowId"] != "flow-1-fork" || result["runId"] != "run-forked" ||
		result["sourceFlowId"] != "flow-1" || result["sourceRunId"] != "run-1" ||
		result["sourceRunAttempt"] != float64(2) || result["sourceEventId"] != float64(17) {
		t.Fatalf("unexpected clone fork result: %#v", result)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	request := service.cloneForkRequest
	if service.cloneForkCalls != 1 || request.GetSourceFlowId() != "flow-1" || request.GetSourceRunId() != "run-1" ||
		request.GetFlowId() != "flow-1-fork" || request.GetRequestId() != "clone-1" ||
		request.GetPointType() != dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_EVENT_ID ||
		request.GetEventId() != 17 || request.GetRunAttempt() != 2 ||
		request.GetFlowConfigOverride().GetWorkerTarget().GetTaskQueue() != "fork-queue" ||
		len(request.GetAttributes()) != 1 || request.GetFlowTimeoutSeconds() != 60 ||
		request.GetSubFlowResetPolicy() != dexpb.SubFlowResetPolicy_SUB_FLOW_RESET_POLICY_ATTACH_ELSE_REJECT ||
		request.GetReason() != "branch session" {
		t.Fatalf("unexpected clone fork request: %#v", request)
	}
}

func TestCloneForkDefaultsToCurrentPointOfLatestRun(t *testing.T) {
	service, address := startTestFlowService(t)
	executeTestCommand(t, nil, "flow", "clone-fork", "flow-1", "--flow-id", "flow-2", "--yes", "--server", address)
	service.mu.Lock()
	defer service.mu.Unlock()
	request := service.cloneForkRequest
	if request.GetSourceRunId() != "" || request.GetRequestId() == "" ||
		request.GetPointType() != dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT ||
		request.GetFlowConfigOverride() != nil {
		t.Fatalf("unexpected default clone fork request: %#v", request)
	}
}

func TestCloneForkRejectsTargetForCurrentPoint(t *testing.T) {
	service, address := startTestFlowService(t)
	output := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), output, &bytes.Buffer{})
	err := app.Execute(context.Background(), []string{
		"flow", "clone-fork", "flow-1", "--flow-id", "flow-2", "--type", "current", "--target", "42", "--yes", "--server", address,
	})
	if err == nil || ExitCode(err) != 2 || !strings.Contains(err.Error(), "target is not valid for type current") {
		t.Fatalf("expected current target usage error, got %v", err)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.cloneForkCalls != 0 {
		t.Fatalf("clone fork was called with invalid target: %d calls", service.cloneForkCalls)
	}
}

func TestCloneForkCommandMapsCompleteRequests(t *testing.T) {
	tests := []struct {
		name     string
		flags    []string
		expected *dexpb.CloneForkFlowRequest
	}{
		{
			name:     "history event time",
			flags:    []string{"--type", "history-event-time", "--target", "2026-01-02T03:04:05Z"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_HISTORY_EVENT_TIME, HistoryEventTime: "2026-01-02T03:04:05Z"},
		},
		{
			name:     "step type",
			flags:    []string{"--type", "step-type", "--target", "ChargeOrder"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_STEP_TYPE, StepType: "ChargeOrder"},
		},
		{
			name:     "step execution method",
			flags:    []string{"--type", "step-execution-id", "--target", "ChargeOrder-2", "--step-method", "execute"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_STEP_EXECUTION_ID, StepExecutionId: "ChargeOrder-2", StepMethod: dexpb.FlowResetStepMethod_FLOW_RESET_STEP_METHOD_EXECUTE},
		},
		{
			name:     "beginning",
			flags:    []string{"--type", "beginning"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_BEGINNING},
		},
		{
			name:     "previous failed reuse",
			flags:    []string{"--id-reuse-policy", "previous-failed"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, IdReusePolicy: dexpb.IdReusePolicy_ID_REUSE_POLICY_ALLOW_IF_PREVIOUS_EXISTS_ABNORMALLY},
		},
		{
			name:     "not running reuse",
			flags:    []string{"--id-reuse-policy", "not-running"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, IdReusePolicy: dexpb.IdReusePolicy_ID_REUSE_POLICY_ALLOW_IF_NO_RUNNING},
		},
		{
			name:     "disallow reuse",
			flags:    []string{"--id-reuse-policy", "disallow"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, IdReusePolicy: dexpb.IdReusePolicy_ID_REUSE_POLICY_DISALLOW_REUSE},
		},
		{
			name:     "terminate running reuse",
			flags:    []string{"--id-reuse-policy", "terminate-running"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, IdReusePolicy: dexpb.IdReusePolicy_ID_REUSE_POLICY_ALLOW_TERMINATE_IF_RUNNING},
		},
		{
			name:     "attributes",
			flags:    []string{"--attributes", `[{"key":"status","value":"forked","index":{"type":"keyword"},"sync":true}]`},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, Attributes: []*dexpb.AttributeWrite{{Key: "status", Value: &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: "forked"}}, IndexConfig: &dexpb.IndexConfig{Enable: true, Type: dexpb.IndexType_INDEX_TYPE_KEYWORD}, SyncConfig: &dexpb.AttributeSyncConfig{Enabled: true}}}},
		},
		{
			name:     "config and task queue",
			flags:    []string{"--config", `{"stepDurability":"async","offloadHistory":false}`, "--task-queue", "fork-queue"},
			expected: &dexpb.CloneForkFlowRequest{PointType: dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_CURRENT, FlowConfigOverride: &dexpb.FlowConfig{StepDurability: ptr.Any(dexpb.StepDurability_STEP_DURABILITY_ASYNC), OffloadHistory: proto.Bool(false), WorkerTarget: &dexpb.WorkerTarget{IsPullMode: true, TaskQueue: "fork-queue"}}},
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			service, address := startTestFlowService(t)
			args := []string{"flow", "clone-fork", "flow-1", "--flow-id", "flow-2", "--request-id", "request-1", "--yes", "--server", address}
			executeTestCommand(t, nil, append(args, test.flags...)...)
			test.expected.SourceFlowId = "flow-1"
			test.expected.FlowId = "flow-2"
			test.expected.RequestId = "request-1"
			service.mu.Lock()
			defer service.mu.Unlock()
			if service.cloneForkCalls != 1 || !proto.Equal(test.expected, service.cloneForkRequest) {
				t.Fatalf("unexpected clone fork request: got %v, want %v", service.cloneForkRequest, test.expected)
			}
		})
	}
}

func TestFlowClientOperationsMapSDKEquivalentRequests(t *testing.T) {
	service, address := startTestFlowService(t)
	startResult := executeTestCommand(t, nil,
		"flow", "start", "flow-1", "--flow-type", "OrderFlow", "--start-step-type", "StartOrder",
		"--input", `{"order":42}`, "--attributes", `[{"key":"status","value":"new","index":{"type":"keyword"},"sync":true}]`,
		"--config", `{"activeStepSearchMode":"all","stepDurability":"sync","offloadHistory":false}`,
		"--task-queue", "order-queue",
		"--retry-policy", `{"initialInterval":"1500ms","backoffCoefficient":2,"maximumInterval":"5s","maximumAttempts":3}`,
		"--step-options", `{"skipWaitFor":true}`, "--timeout-handler-options", `{"methodTimeoutSeconds":20,"loadChannelNames":["commands"]}`,
		"--flow-timeout", "90s", "--flow-timeout-policy", "handler",
		"--id-reuse-policy", "not-running", "--start-delay", "1500ms", "--ignore-already-started", "--request-id", "request-1", "--yes", "--server", address,
	)
	if startResult["runId"] != "run-started" {
		t.Fatalf("unexpected start result: %#v", startResult)
	}

	waitResult := executeTestCommand(t, nil, "flow", "wait", "flow-1", "--needs-results", "--wait-time", "3500ms", "--server", address)
	if waitResult["flowStatus"] != "FLOW_STATUS_COMPLETED" {
		t.Fatalf("unexpected wait result: %#v", waitResult)
	}
	results := waitResult["results"].([]any)
	if results[0].(map[string]any)["completedStepOutput"] != "hydrated" {
		t.Fatalf("wait did not hydrate result values: %#v", waitResult)
	}

	executeTestCommand(t, nil, "flow", "skip-timer", "flow-1", "--step-type", "WaitForPayment", "--execution", "2", "--condition-index", "3", "--yes", "--server", address)
	executeTestCommand(t, nil, "flow", "wait-step", "flow-1", "--step-type", "ShipOrder", "--execution", "2", "--request-timeout", "1500ms", "--server", address)
	executeTestCommand(t, nil, "flow", "update-config", "flow-1", "--config", `{"attributeStoreNames":[],"historyWindowEvents":5000,"deleteExpiredHistoryObjects":false}`, "--yes", "--server", address)

	service.mu.Lock()
	defer service.mu.Unlock()
	startRequest := service.startRequest
	if service.startCalls != 1 || startRequest.GetFlowType() != "OrderFlow" || startRequest.GetFlowTimeoutSeconds() != 90 || startRequest.GetFlowTimeoutPolicy() != dexpb.FlowTimeoutPolicy_FLOW_TIMEOUT_POLICY_HANDLER || startRequest.GetRequestId() != "request-1" {
		t.Fatalf("unexpected start request: %#v", startRequest)
	}
	if string(startRequest.GetStepInput().GetObjValue().GetPayload()) != `{"order":42}` || !startRequest.GetStepOptions().GetSkipWaitFor() {
		t.Fatalf("unexpected start input: %#v", startRequest)
	}
	if startRequest.GetFlowStartOptions().GetFlowStartDelaySeconds() != 2 || startRequest.GetFlowStartOptions().GetIdReusePolicy() != dexpb.IdReusePolicy_ID_REUSE_POLICY_ALLOW_IF_NO_RUNNING || !startRequest.GetFlowStartOptions().GetFlowAlreadyStartedOptions().GetIgnoreAlreadyStartedError() {
		t.Fatalf("unexpected start options: %#v", startRequest.GetFlowStartOptions())
	}
	timeoutHandlerOptions := startRequest.GetFlowStartOptions().GetTimeoutHandlerOptions()
	if timeoutHandlerOptions.GetMethodTimeoutSeconds() != 20 || len(timeoutHandlerOptions.GetLoadChannelNames()) != 1 || timeoutHandlerOptions.GetLoadChannelNames()[0] != "commands" {
		t.Fatalf("unexpected timeout handler options: %#v", timeoutHandlerOptions)
	}
	attribute := startRequest.GetFlowStartOptions().GetAttributes()[0]
	if attribute.GetKey() != "status" || attribute.GetValue().GetStringValue() != "new" || attribute.GetIndexConfig().GetType() != dexpb.IndexType_INDEX_TYPE_KEYWORD || !attribute.GetSyncConfig().GetEnabled() {
		t.Fatalf("unexpected start attributes: %#v", attribute)
	}
	flowConfig := startRequest.GetFlowStartOptions().GetFlowConfigOverride()
	if flowConfig.GetActiveStepSearchMode() != dexpb.ActiveStepSearchMode_ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_ALL || flowConfig.OffloadHistory == nil || flowConfig.GetOffloadHistory() {
		t.Fatalf("unexpected start config: %#v", flowConfig)
	}
	workerTarget := flowConfig.GetWorkerTarget()
	if !workerTarget.GetIsPullMode() || workerTarget.GetTaskQueue() != "order-queue" {
		t.Fatalf("unexpected start Worker target: %v", workerTarget)
	}
	if service.waitRequest.GetWaitTimeSeconds() != 4 || !service.waitRequest.GetNeedsResults() {
		t.Fatalf("unexpected wait request: %#v", service.waitRequest)
	}
	if service.skipTimerRequest.GetStepExecutionId() != "WaitForPayment-2" || service.skipTimerRequest.GetTimerConditionIndex() != 3 {
		t.Fatalf("unexpected skip timer request: %#v", service.skipTimerRequest)
	}
	if service.waitStepRequest.GetStepExecutionNumber() != "2" || service.waitStepRequest.GetRequestTimeoutSeconds() != 2 || service.waitStepRequest.GetRequestId() == "" {
		t.Fatalf("unexpected wait-step request: %#v", service.waitStepRequest)
	}
	if service.updateConfigRequest.GetFlowConfig().AttributeStoreNames == nil || len(service.updateConfigRequest.GetFlowConfig().GetAttributeStoreNames().GetNames()) != 0 || service.updateConfigRequest.GetFlowConfig().GetHistoryWindowEvents() != 5000 || service.updateConfigRequest.GetFlowConfig().DeleteExpiredHistoryObjects != nil || service.updateConfigRequest.GetFlowConfig().OffloadHistory != nil {
		t.Fatalf("unexpected update-config request: %#v", service.updateConfigRequest)
	}

}

func TestFlowConfigRejectsWorkerTarget(t *testing.T) {
	_, address := startTestFlowService(t)
	for _, operationArgs := range [][]string{
		{"flow", "start", "flow-1", "--flow-type", "OrderFlow", "--task-queue", "order-queue"},
		{"flow", "update-config", "flow-1"},
	} {
		app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
		args := append(operationArgs, "--config", `{"workerTarget":{"isPullMode":true}}`, "--yes", "--server", address)
		if err := app.Execute(t.Context(), args); err == nil || !strings.Contains(err.Error(), "workerTarget is not supported") {
			t.Fatalf("expected workerTarget rejection for %v, got %v", operationArgs, err)
		}
	}
}

func TestFlowConfigAcceptsNullWorkerTarget(t *testing.T) {
	service, address := startTestFlowService(t)
	app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
	err := app.Execute(context.Background(), []string{
		"flow", "update-config", "flow-1", "--config", `{"workerTarget":null,"stepDurability":"sync"}`, "--yes", "--server", address,
	})
	if err != nil {
		t.Fatalf("expected null workerTarget to be accepted, got %v", err)
	}
	flowConfig := service.updateConfigRequest.GetFlowConfig()
	if flowConfig.GetStepDurability() != dexpb.StepDurability_STEP_DURABILITY_SYNC || flowConfig.WorkerTarget != nil {
		t.Fatalf("unexpected update-config request: %#v", service.updateConfigRequest)
	}
}

func TestFlowMutationsRequireConfirmation(t *testing.T) {
	service, address := startTestFlowService(t)
	for _, args := range [][]string{
		{"flow", "start", "flow-1", "--flow-type", "OrderFlow", "--server", address},
		{"flow", "skip-timer", "flow-1", "--step-type", "Wait", "--condition-id", "timer", "--server", address},
		{"flow", "update-config", "flow-1", "--config", `{}`, "--server", address},
	} {
		app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
		if err := app.Execute(context.Background(), args); err == nil || ExitCode(err) != 2 {
			t.Fatalf("expected confirmation error for %v, got %v", args, err)
		}
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.startCalls != 0 || service.skipTimerCalls != 0 || service.updateConfigCalls != 0 {
		t.Fatalf("mutation reached service without confirmation: %#v", service)
	}
}

func TestFlowClientOperationValidation(t *testing.T) {
	_, address := startTestFlowService(t)
	for _, args := range [][]string{
		{"flow", "start", "flow-1", "--flow-type", "OrderFlow", "--input", "not-json", "--yes", "--server", address},
		{"flow", "start", "flow-1", "--flow-type", "OrderFlow", "--config", `{"activeStepSearchMode":"unknown"}`, "--yes", "--server", address},
		{"flow", "wait", "flow-1", "--wait-time", "not-a-duration", "--server", address},
		{"flow", "skip-timer", "flow-1", "--step-type", "Wait", "--condition-id", "timer", "--condition-index", "0", "--yes", "--server", address},
		{"flow", "wait-step", "flow-1", "--step-type", "Ship", "--execution", "0", "--server", address},
	} {
		app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
		if err := app.Execute(context.Background(), args); err == nil || ExitCode(err) != 2 {
			t.Fatalf("expected usage error for %v, got %v", args, err)
		}
	}
}

func TestStopAndTimeTravelDefaultToCurrentRun(t *testing.T) {
	service, address := startTestFlowService(t)
	executeTestCommand(t, nil, "flow", "stop", "flow-1", "--yes", "--server", address)
	result := executeTestCommand(t, nil, "flow", "time-travel", "flow-1", "--type", "beginning", "--yes", "--server", address)
	if result["previousRunId"] != "" {
		t.Fatalf("unexpected time-travel result: %#v", result)
	}
	service.mu.Lock()
	defer service.mu.Unlock()
	if service.stopRequest.GetRunId() != "" || service.stopRequest.GetStopType() != dexpb.StopType_STOP_TYPE_CANCEL || service.timeTravelRequest.GetRunId() != "" || service.timeTravelRequest.GetReason() != "" {
		t.Fatalf("operations did not target current run: stop=%#v reset=%#v", service.stopRequest, service.timeTravelRequest)
	}
}

func TestHistoryUsesCurrentRunAndReturnsSemanticEvents(t *testing.T) {
	_, address := startTestFlowService(t)
	result := executeTestCommand(t, nil, "flow", "history", "flow-1", "--server", address)
	if result["runId"] != "run-1" || result["nextInternalEventId"] != float64(2) {
		t.Fatalf("unexpected history cursor: %#v", result)
	}
	events := result["events"].([]any)
	event := events[0].(map[string]any)
	if event["type"] != "ChannelExternalPublish" {
		t.Fatalf("unexpected event: %#v", event)
	}
	payload := event["payload"].(map[string]any)
	messages := payload["messages"].([]any)
	if messages[0].(map[string]any)["value"] != "go" {
		t.Fatalf("unexpected natural value: %#v", payload)
	}
}

func TestInspectReportsRunStateSizeOfRunningFlow(t *testing.T) {
	_, address := startTestFlowService(t)
	result := executeTestCommand(t, nil, "flow", "inspect", "flow-1", "--server", address)
	if result["state"] == nil {
		t.Fatalf("running inspect returned no state: %#v", result)
	}
	summary := result["summary"].(map[string]any)
	if summary["stateBytes"] != float64(30<<20) || summary["maxStateBytes"] != float64(64<<20) {
		t.Fatalf("unexpected run state size: %#v", summary)
	}
}

func TestSummaryOmitsEachUnreportedRunStateSizeField(t *testing.T) {
	_, address := startTestFlowService(t)
	oldServer := executeTestCommand(t, nil, "flow", "summary", "old-server-flow", "--server", address)
	if _, hasStateBytes := oldServer["stateBytes"]; hasStateBytes {
		t.Fatalf("old server summary has stateBytes: %#v", oldServer)
	}
	if _, hasMaxStateBytes := oldServer["maxStateBytes"]; hasMaxStateBytes {
		t.Fatalf("old server summary has maxStateBytes: %#v", oldServer)
	}
	budgetOnly := executeTestCommand(t, nil, "flow", "summary", "budget-only-flow", "--server", address)
	if _, hasStateBytes := budgetOnly["stateBytes"]; hasStateBytes || budgetOnly["maxStateBytes"] != float64(64<<20) {
		t.Fatalf("budget-only summary: %#v", budgetOnly)
	}
}

func TestInspectOmitsStateForTerminalFlow(t *testing.T) {
	_, address := startTestFlowService(t)
	result := executeTestCommand(t, nil, "flow", "inspect", "terminal-flow", "--server", address)
	if result["state"] != nil {
		t.Fatalf("terminal inspect returned state: %#v", result)
	}
	summary := result["summary"].(map[string]any)
	if summary["flowStatusCode"] != float64(dexpb.FlowStatus_FLOW_STATUS_COMPLETED) {
		t.Fatalf("unexpected terminal summary: %#v", summary)
	}
}

func TestWatchEmitsHistoryAndCurrentStateBeforeLongPoll(t *testing.T) {
	service, address := startTestFlowService(t)
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), stdout, stderr)
	ctx, cancel := context.WithCancel(context.Background())
	finished := make(chan error, 1)
	go func() {
		finished <- app.Execute(ctx, []string{
			"flow", "watch", "flow-1", "--run-id", "run-1", "--server", address,
		})
	}()
	<-service.waitStarted
	cancel()
	err := <-finished
	if err == nil || status.Code(err) != codes.Canceled {
		t.Fatalf("expected canceled watch, got %v stderr=%s", err, stderr.String())
	}
	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 2 {
		t.Fatalf("expected history and state lines, got %q", stdout.String())
	}
	var event map[string]any
	if err := json.Unmarshal([]byte(lines[0]), &event); err != nil {
		t.Fatal(err)
	}
	if event["type"] != "ChannelExternalPublish" {
		t.Fatalf("unexpected watch event: %#v", event)
	}
	var snapshot map[string]any
	if err := json.Unmarshal([]byte(lines[1]), &snapshot); err != nil {
		t.Fatal(err)
	}
	if snapshot["type"] != "FlowStateSnapshot" {
		t.Fatalf("unexpected watch snapshot: %#v", snapshot)
	}
}

func TestAPIDescriptorIncludesEveryFlowServiceMethod(t *testing.T) {
	result := executeTestCommand(t, nil, "api", "list")
	methods := result["methods"].([]any)
	if len(methods) != dexpb.File_dex_proto.Services().ByName("FlowService").Methods().Len() {
		t.Fatalf("unexpected method count: %d", len(methods))
	}
	described := executeTestCommand(t, nil, "api", "describe", "ResetFlow")
	if described["requestType"] != "dex.ResetFlowRequest" || described["mutating"] != true {
		t.Fatalf("unexpected descriptor: %#v", described)
	}
	streamDescription := executeTestCommand(t, nil, "api", "describe", "WriteStream")
	if streamDescription["requestType"] != "dex.WriteStreamRequest" || streamDescription["mutating"] != true {
		t.Fatalf("unexpected Stream descriptor: %#v", streamDescription)
	}
}

func TestVersionCheckReportsNegotiatedProtocol(t *testing.T) {
	_, address := startTestFlowService(t)
	result := executeTestCommand(t, nil, "version", "check", "--server", address)
	clientMinimum, clientMaximum := dex.SupportedServerProtocolVersionRange()
	if result["compatible"] != true || result["negotiatedProtocol"] != float64(clientMaximum) {
		t.Fatalf("unexpected version check result: %#v", result)
	}
	clientProtocol := result["clientProtocol"].(map[string]any)
	if clientProtocol["minimum"] != float64(clientMinimum) || clientProtocol["maximum"] != float64(clientMaximum) {
		t.Fatalf("clientProtocol must equal the Go SDK range: %#v", clientProtocol)
	}
	serverProtocol := result["serverProtocol"].(map[string]any)
	if serverProtocol["minimum"] != float64(1) || serverProtocol["maximum"] != float64(clientMaximum) {
		t.Fatalf("unexpected serverProtocol: %#v", serverProtocol)
	}
	if result["clientVersion"] != "dev" || result["serverVersion"] != "test-server" || result["serverEngine"] != "zd" {
		t.Fatalf("unexpected artifact versions: %#v", result)
	}
}

func TestVersionCheckTablePrintsTheServerVersion(t *testing.T) {
	_, address := startTestFlowService(t)
	stdout := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), stdout, &bytes.Buffer{}, "test-cli")
	if err := app.Execute(context.Background(), []string{"version", "check", "--server", address, "--output", "table"}); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"serverVersion", "test-server", "serverEngine", "zd"} {
		if !strings.Contains(stdout.String(), want) {
			t.Fatalf("table output lacks %q:\n%s", want, stdout.String())
		}
	}
}

func TestVersionCheckRejectsNonoverlappingProtocols(t *testing.T) {
	clientMinimum, clientMaximum := dex.SupportedServerProtocolVersionRange()
	testCases := []struct {
		name          string
		serverMinimum uint32
		serverCurrent uint32
		reason        string
	}{
		{
			name:          "Server too old",
			serverMinimum: 1,
			serverCurrent: clientMinimum - 1,
			reason: fmt.Sprintf(
				"protocol intervals do not overlap: this dexcli requires Server protocol version %d or later, "+
					"but the Server supports 1-%d; upgrade the Server or use an older dexcli",
				clientMinimum,
				clientMinimum-1,
			),
		},
		{
			name:          "dexcli too old",
			serverMinimum: clientMaximum + 1,
			serverCurrent: clientMaximum + 2,
			reason: fmt.Sprintf(
				"protocol intervals do not overlap: the Server requires protocol version %d or later, "+
					"but this dexcli supports %d-%d; upgrade dexcli",
				clientMaximum+1,
				clientMinimum,
				clientMaximum,
			),
		},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			service, address := startTestFlowService(t)
			service.serverInfo = &dexpb.ServerInfo{
				ServerVersion:                   "other-server",
				MinimumSupportedProtocolVersion: testCase.serverMinimum,
				CurrentProtocolVersion:          testCase.serverCurrent,
			}
			stdout := &bytes.Buffer{}
			app := NewApp(bytes.NewReader(nil), stdout, &bytes.Buffer{}, "test-cli")
			err := app.Execute(context.Background(), []string{"version", "check", "--server", address})
			if err == nil || ExitCode(err) != 1 {
				t.Fatalf("expected compatibility failure, got %v", err)
			}
			if stdout.Len() != 0 {
				t.Fatalf("expected no success output, got %s", stdout.String())
			}
			errorOutput := &bytes.Buffer{}
			WriteError(errorOutput, err)
			var payload map[string]any
			if decodeErr := json.Unmarshal(errorOutput.Bytes(), &payload); decodeErr != nil {
				t.Fatal(decodeErr)
			}
			errorPayload := payload["error"].(map[string]any)
			if errorPayload["kind"] != "compatibility" || errorPayload["compatible"] != false {
				t.Fatalf("unexpected structured error: %#v", errorPayload)
			}
			if errorPayload["reason"] != testCase.reason {
				t.Fatalf("unexpected reason: %#v", errorPayload["reason"])
			}
			clientProtocol := errorPayload["clientProtocol"].(map[string]any)
			if clientProtocol["minimum"] != float64(clientMinimum) || clientProtocol["maximum"] != float64(clientMaximum) {
				t.Fatalf("clientProtocol must equal the Go SDK range: %#v", clientProtocol)
			}
		})
	}
}

func TestVersionCheckRejectsInvalidAndUnimplementedServerInfo(t *testing.T) {
	testCases := []struct {
		name       string
		serverInfo *dexpb.ServerInfo
		failure    error
		reason     string
	}{
		{
			name:       "zero interval",
			serverInfo: &dexpb.ServerInfo{ServerVersion: "invalid"},
			reason:     "Server protocol interval is invalid",
		},
		{
			name: "reversed interval",
			serverInfo: &dexpb.ServerInfo{
				ServerVersion:                   "invalid",
				MinimumSupportedProtocolVersion: 2,
				CurrentProtocolVersion:          1,
			},
			reason: "Server protocol interval is invalid",
		},
		{
			name:    "unimplemented",
			failure: status.Error(codes.Unimplemented, "old Server"),
			reason:  "GetServerInfo failed",
		},
	}
	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			service, address := startTestFlowService(t)
			service.serverInfo = testCase.serverInfo
			service.serverInfoFailure = testCase.failure
			app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{}, "test-cli")
			err := app.Execute(
				context.Background(),
				[]string{"version", "check", "--server", address},
			)
			if err == nil || ExitCode(err) != 1 {
				t.Fatalf("expected compatibility failure, got %v", err)
			}
			errorOutput := &bytes.Buffer{}
			WriteError(errorOutput, err)
			var payload map[string]any
			if decodeErr := json.Unmarshal(errorOutput.Bytes(), &payload); decodeErr != nil {
				t.Fatal(decodeErr)
			}
			errorPayload := payload["error"].(map[string]any)
			if errorPayload["reason"] != testCase.reason {
				t.Fatalf("unexpected structured error: %#v", errorPayload)
			}
		})
	}
}

func TestVersionCheckReportsConnectionFailure(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{}, "test-cli")
	err = app.Execute(context.Background(), []string{
		"version", "check", "--server", address, "--timeout", "100ms",
	})
	if err == nil || ExitCode(err) != 1 {
		t.Fatalf("expected connection failure, got %v", err)
	}
	errorOutput := &bytes.Buffer{}
	WriteError(errorOutput, err)
	if !strings.Contains(errorOutput.String(), `"reason":"GetServerInfo failed"`) {
		t.Fatalf("unexpected structured error: %s", errorOutput.String())
	}
}

func startTestFlowService(t *testing.T) (*testFlowService, string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	service := &testFlowService{waitStarted: make(chan struct{})}
	server := grpc.NewServer()
	dexpb.RegisterFlowServiceServer(server, service)
	serveFinished := make(chan error, 1)
	go func() {
		serveFinished <- server.Serve(listener)
	}()
	t.Cleanup(func() {
		server.GracefulStop()
		if err := <-serveFinished; err != nil && !errors.Is(err, grpc.ErrServerStopped) {
			t.Errorf("serve FlowService: %v", err)
		}
	})
	return service, listener.Addr().String()
}

func executeTestCommand(t *testing.T, input []byte, args ...string) map[string]any {
	t.Helper()
	stdout := &bytes.Buffer{}
	stderr := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(input), stdout, stderr)
	if err := app.Execute(context.Background(), args); err != nil {
		t.Fatalf("execute %v: %v stderr=%s", args, err, stderr.String())
	}
	result := make(map[string]any)
	if err := json.Unmarshal(stdout.Bytes(), &result); err != nil {
		t.Fatalf("decode %v output %q: %v", args, stdout.String(), err)
	}
	return result
}
