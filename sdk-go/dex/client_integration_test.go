// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications after the Legacy Cutoff are licensed under the
// Sustainable Use License 1.0.
// Legacy Materials remain under their original licenses.
// See LICENSE and LEGACY_NOTICES.md.

package dex

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

var (
	clientTestStatus = DefineAttribute[string](
		"status",
		Indexed(AttributeIndex{Type: IndexKeyword}),
		SyncToAttributeStore(),
	)
	clientTestItems    = DefineAttributeMap[int]("items")
	clientTestCommands = DefineChannel[string]("commands")
	clientTestByOrder  = DefineChannelMap[string]("commands-by-order")
	clientTestThinking = DefineStream[clientTestRPCOutput]("thinking", 1<<20)
)

type clientTestStep struct {
	StepDefaultsNoWaitFor[clientTestInput]
}

type clientTestInput struct {
	OrderID string
}

type clientTestRPCInput struct {
	Status string
}

type clientTestRPCOutput struct {
	Status string
}

func (clientTestStep) Execute(Context, clientTestInput) (*StepDecision, error) {
	return DeadEnd(), nil
}

type clientTestFlow struct {
	FlowDefaults
}

type clientNoStartFlow struct {
	FlowDefaults
}

func (clientTestFlow) GetSteps() []StepDef {
	return []StepDef{DefineStartStep(clientTestStep{})}
}

func (flow clientTestFlow) GetRPCs() []RPCDef {
	return []RPCDef{
		DefineRPC(flow.NoOutput, nil),
		DefineRPC(flow.RenameStatus, &RPCOptions{Name: "rename_status"}),
		DefineRPC(flow.Update, &RPCOptions{
			LockWait: ptr.Any(125 * time.Millisecond),
			Timeout:  30 * time.Second,
			LockAttributes: []AttributeLock{
				LockAttribute(clientTestStatus),
				LockAttributeMap(clientTestItems, "tenant-a"),
			},
			IsTransactional:           true,
			LoadAttributeMaps:         []AttributeDef{clientTestItems},
			LoadAttributeMapInstances: []AttributeMapLoad{clientTestItems.Load("tenant-a")},
			LoadChannels:              []ChannelDef{clientTestCommands},
			LoadChannelMaps:           []ChannelDef{clientTestByOrder},
			LoadChannelMapInstances: []ChannelMapLoad{
				clientTestByOrder.LoadMessages("tenant-a"),
			},
		}),
	}
}

func (clientTestFlow) GetPersistenceSchema() PersistenceSchema {
	return PersistenceSchema{
		Attributes: []AttributeDef{clientTestStatus, clientTestItems},
		Channels:   []ChannelDef{clientTestCommands, clientTestByOrder},
		Streams:    []StreamDef{clientTestThinking},
	}
}

func (clientTestFlow) Update(
	Context,
	clientTestRPCInput,
) (*RPCResult[clientTestRPCOutput], error) {
	return &RPCResult[clientTestRPCOutput]{Output: clientTestRPCOutput{}}, nil
}

func (clientTestFlow) RenameStatus(
	Context,
	clientTestRPCInput,
) (*RPCResult[clientTestRPCOutput], error) {
	return &RPCResult[clientTestRPCOutput]{Output: clientTestRPCOutput{}}, nil
}

func (clientTestFlow) NoOutput(
	Context,
	None,
) (*RPCResult[None], error) {
	return &RPCResult[None]{}, nil
}

func (clientNoStartFlow) GetSteps() []StepDef {
	return nil
}

func (clientNoStartFlow) GetPersistenceSchema() PersistenceSchema {
	return PersistenceSchema{}
}

type clientTestFlowService struct {
	dexpb.UnimplementedFlowServiceServer
	startRequest          *dexpb.StartFlowRequest
	invokeRequest         *dexpb.InvokeRPCRequest
	waitAttributeRequest  *dexpb.WaitForAttributeRequest
	waitAttributeRequests []*dexpb.WaitForAttributeRequest
	stopRequest           *dexpb.StopFlowRequest
	waitFlowRequest       *dexpb.WaitForFlowRequest
	flowSummaryRequest    *dexpb.GetFlowSummaryRequest
	searchRequest         *dexpb.SearchFlowsRequest
	resetRequest          *dexpb.ResetFlowRequest
	skipTimerRequest      *dexpb.SkipTimerRequest
	updateConfigRequest   *dexpb.UpdateFlowConfigRequest
	waitStepRequest       *dexpb.WaitForStepCompletionRequest
	waitStepRequests      []*dexpb.WaitForStepCompletionRequest
	writeStreamRequests   []*dexpb.WriteStreamRequest
	readStreamRequest     *dexpb.ReadStreamRequest
	listStreamRequest     *dexpb.ListStreamMessagesRequest
	getAttributesRequest  *dexpb.GetAttributesRequest
	loadBlobsRequestCount int
	nearDeadlineWaitCount int
}

func (service *clientTestFlowService) WriteStream(
	_ context.Context,
	request *dexpb.WriteStreamRequest,
) (*emptypb.Empty, error) {
	service.writeStreamRequests = append(service.writeStreamRequests, request)
	return &emptypb.Empty{}, nil
}

func (service *clientTestFlowService) ReadStream(
	ctx context.Context,
	request *dexpb.ReadStreamRequest,
) (*dexpb.ReadStreamResponse, error) {
	service.readStreamRequest = request
	if request.FlowId == "timeout" {
		return nil, clientTestLongPollTimeoutError()
	}
	if request.FlowId == clientTestAnswerNearDeadlineFlowID {
		return nil, service.answerLongPollTimeoutNearDeadline(ctx)
	}
	value, err := encodeValue(clientTestRPCOutput{Status: "working"})
	if err != nil {
		return nil, err
	}
	return &dexpb.ReadStreamResponse{Message: &dexpb.StreamMessage{
		Value:       value,
		ResumeToken: "resume-1",
		CreatedTime: timestamppb.New(time.Unix(123, 456)),
		Source:      "client-1",
	}}, nil
}

func (service *clientTestFlowService) ListStreamMessages(
	_ context.Context,
	request *dexpb.ListStreamMessagesRequest,
) (*dexpb.ListStreamMessagesResponse, error) {
	service.listStreamRequest = request
	newest, err := encodeValue(clientTestRPCOutput{Status: "newest"})
	if err != nil {
		return nil, err
	}
	older, err := encodeValue(clientTestRPCOutput{Status: "older"})
	if err != nil {
		return nil, err
	}
	return &dexpb.ListStreamMessagesResponse{
		Messages: []*dexpb.StreamMessage{
			{
				Value:       newest,
				ResumeToken: "resume-2",
				CreatedTime: timestamppb.New(time.Unix(124, 0)),
				Source:      "client-2",
			},
			{
				Value:       older,
				ResumeToken: "resume-1",
				CreatedTime: timestamppb.New(time.Unix(123, 0)),
				Source:      "client-1",
			},
		},
		NextPageToken: "next-page",
	}, nil
}

func (service *clientTestFlowService) StartFlow(
	_ context.Context,
	request *dexpb.StartFlowRequest,
) (*dexpb.StartFlowResponse, error) {
	service.startRequest = request
	if request.FlowId == "duplicate" {
		return nil, clientTestServiceError(
			codes.AlreadyExists,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_ALREADY_STARTED,
			"Flow already started",
			nil,
		)
	}
	return &dexpb.StartFlowResponse{RunId: "run-1"}, nil
}

func (service *clientTestFlowService) LoadBlobs(
	_ context.Context,
	request *dexpb.LoadBlobsRequest,
) (*dexpb.LoadBlobsResponse, error) {
	service.loadBlobsRequestCount++
	values := make(map[string]*dexpb.Value, len(request.Entries))
	for _, entry := range request.Entries {
		value := entry.GetBlobValue()
		blobID, found, err := getBlobID(value)
		if err != nil {
			return nil, err
		}
		if found && blobID.value == clientTestUnavailableBlobID {
			return nil, status.Error(codes.Unavailable, "blob store unavailable")
		}
		if found {
			if blobID.isObjectOrString {
				values[blobID.value] = &dexpb.Value{Kind: &dexpb.Value_ObjValue{
					ObjValue: &dexpb.EncodedObject{Encoding: rawBytesEncoding, Payload: []byte("done")},
				}}
			} else {
				values[blobID.value] = &dexpb.Value{
					Kind: &dexpb.Value_StringValue{StringValue: "hydrated"},
				}
			}
		}
	}
	return &dexpb.LoadBlobsResponse{Values: values}, nil
}

func (service *clientTestFlowService) InvokeRPC(
	_ context.Context,
	request *dexpb.InvokeRPCRequest,
) (*dexpb.InvokeRPCResponse, error) {
	service.invokeRequest = request
	if request.FlowId == "worker" {
		return nil, clientTestServiceError(
			codes.FailedPrecondition,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_WORKER_API_ERROR,
			"Worker invocation failed",
			&WorkerError{
				Code:   codes.InvalidArgument,
				Type:   "ValidationError",
				Detail: "invalid input",
			},
		)
	}
	if request.FlowId == "lock" {
		return nil, clientTestServiceError(
			codes.Aborted,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_WORKER_API_ERROR,
			"RPC lock conflict",
			nil,
		)
	}
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	outputValue := any(clientTestRPCOutput{Status: "updated"})
	if request.RpcName == "NoOutput" {
		outputValue = nil
	}
	output, err := encodeValue(outputValue)
	if err != nil {
		return nil, err
	}
	return &dexpb.InvokeRPCResponse{Output: output}, nil
}

func (service *clientTestFlowService) WaitForAttribute(
	ctx context.Context,
	request *dexpb.WaitForAttributeRequest,
) (*dexpb.WaitForAttributeResponse, error) {
	service.waitAttributeRequest = request
	service.waitAttributeRequests = append(service.waitAttributeRequests, request)
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	if request.FlowId == clientTestAnswerNearDeadlineFlowID {
		return nil, service.answerLongPollTimeoutNearDeadline(ctx)
	}
	if request.FlowId == "reattach-attribute" && len(service.waitAttributeRequests) == 1 {
		return nil, clientTestServiceError(
			codes.DeadlineExceeded,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_LONG_POLL_TIME_OUT,
			"long poll timed out",
			nil,
		)
	}
	return &dexpb.WaitForAttributeResponse{
		MatchedValue: request.GetMatch().GetOperand(),
	}, nil
}

func (service *clientTestFlowService) StopFlow(
	_ context.Context,
	request *dexpb.StopFlowRequest,
) (*emptypb.Empty, error) {
	service.stopRequest = request
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	return &emptypb.Empty{}, nil
}

func (service *clientTestFlowService) WaitForFlow(
	ctx context.Context,
	request *dexpb.WaitForFlowRequest,
) (*dexpb.FlowResult, error) {
	service.waitFlowRequest = request
	if request.FlowId == clientTestAnswerNearDeadlineFlowID {
		return nil, service.answerLongPollTimeoutNearDeadline(ctx)
	}
	if request.FlowId == "timeout" {
		return nil, clientTestServiceError(
			codes.DeadlineExceeded,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_LONG_POLL_TIME_OUT,
			"long poll timed out",
			nil,
		)
	}
	if request.FlowId == "missing-read" {
		return nil, clientTestMissingFlowError()
	}
	if request.FlowId == "uncompleted" {
		return &dexpb.FlowResult{
			FlowStatus:   dexpb.FlowStatus_FLOW_STATUS_FAILED,
			ErrorType:    dexpb.FlowErrorType_FLOW_ERROR_TYPE_WORKER_API_FAIL,
			ErrorMessage: "worker failed",
			Results: []*dexpb.StepCompletionOutput{{
				CompletedStepType:        "clientTestStep",
				CompletedStepExecutionId: "clientTestStep-1",
				CompletedStepOutput: &dexpb.Value{
					Kind: &dexpb.Value_StringValue{StringValue: "partial"},
				},
			}},
		}, nil
	}
	if request.FlowId == "multi" {
		return &dexpb.FlowResult{
			FlowStatus: dexpb.FlowStatus_FLOW_STATUS_COMPLETED,
			Results: []*dexpb.StepCompletionOutput{
				{
					CompletedStepType:        "First",
					CompletedStepExecutionId: "First-1",
					CompletedStepOutput: &dexpb.Value{
						Kind: &dexpb.Value_InternalBlobIdForStringValue{
							InternalBlobIdForStringValue: "first-completion-blob",
						},
					},
				},
				{
					CompletedStepType:        "Second",
					CompletedStepExecutionId: "Second-2",
					CompletedStepOutput: &dexpb.Value{
						Kind: &dexpb.Value_InternalBlobIdForObjValue{
							InternalBlobIdForObjValue: "second-completion-blob",
						},
					},
				},
			},
		}, nil
	}
	return &dexpb.FlowResult{
		FlowStatus: dexpb.FlowStatus_FLOW_STATUS_COMPLETED,
		Results: []*dexpb.StepCompletionOutput{{
			CompletedStepType:        "clientTestStep",
			CompletedStepExecutionId: "clientTestStep-1",
			CompletedStepOutput: &dexpb.Value{
				Kind: &dexpb.Value_InternalBlobIdForStringValue{
					InternalBlobIdForStringValue: "completion-blob",
				},
			},
		}},
	}, nil
}

func (service *clientTestFlowService) GetFlowSummary(
	_ context.Context,
	request *dexpb.GetFlowSummaryRequest,
) (*dexpb.GetFlowSummaryResponse, error) {
	service.flowSummaryRequest = request
	return &dexpb.GetFlowSummaryResponse{
		FlowRunId: &dexpb.FlowRunID{
			FlowId: request.FlowId,
			RunId:  "run-uncompleted",
		},
	}, nil
}

func (service *clientTestFlowService) SearchFlows(
	_ context.Context,
	request *dexpb.SearchFlowsRequest,
) (*dexpb.SearchFlowsResponse, error) {
	service.searchRequest = request
	return &dexpb.SearchFlowsResponse{
		FlowRuns: []*dexpb.SearchFlowsResponseEntry{{
			FlowId:     "order-1",
			RunId:      "run-1",
			FlowType:   "clientTestFlow",
			FlowStatus: dexpb.FlowStatus_FLOW_STATUS_RUNNING,
			StartTime:  timestamppb.New(time.Unix(100, 0)),
			IndexedAttributes: []*dexpb.KV{{
				Key: "status",
				Value: &dexpb.Value{Kind: &dexpb.Value_InternalBlobIdForStringValue{
					InternalBlobIdForStringValue: "search-blob",
				}},
			}},
		}},
		NextPageToken: "next",
	}, nil
}

func (service *clientTestFlowService) ResetFlow(
	_ context.Context,
	request *dexpb.ResetFlowRequest,
) (*dexpb.ResetFlowResponse, error) {
	service.resetRequest = request
	if request.FlowId == "missing-read" {
		return nil, clientTestMissingFlowError()
	}
	return &dexpb.ResetFlowResponse{RunId: "run-2"}, nil
}

func (service *clientTestFlowService) SkipTimer(
	_ context.Context,
	request *dexpb.SkipTimerRequest,
) (*emptypb.Empty, error) {
	service.skipTimerRequest = request
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	return &emptypb.Empty{}, nil
}

func (service *clientTestFlowService) UpdateFlowConfig(
	_ context.Context,
	request *dexpb.UpdateFlowConfigRequest,
) (*emptypb.Empty, error) {
	service.updateConfigRequest = request
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	return &emptypb.Empty{}, nil
}

func (service *clientTestFlowService) WaitForStepCompletion(
	ctx context.Context,
	request *dexpb.WaitForStepCompletionRequest,
) (*dexpb.WaitForStepCompletionResponse, error) {
	service.waitStepRequest = request
	service.waitStepRequests = append(service.waitStepRequests, request)
	if request.FlowId == "inactive" {
		return nil, clientTestMissingFlowError()
	}
	if request.FlowId == clientTestAnswerNearDeadlineFlowID {
		return nil, service.answerLongPollTimeoutNearDeadline(ctx)
	}
	if request.FlowId == "cancelled-step" {
		return nil, status.Error(codes.Canceled, "Stream removed (RST_STREAM (Received RST_STREAM with error code 8))")
	}
	if request.FlowId == "reattach-step" && len(service.waitStepRequests) == 1 {
		return nil, clientTestServiceError(
			codes.DeadlineExceeded,
			dexpb.ErrorSubStatus_ERROR_SUB_STATUS_LONG_POLL_TIME_OUT,
			"long poll timed out",
			nil,
		)
	}
	return &dexpb.WaitForStepCompletionResponse{}, nil
}

func (service *clientTestFlowService) HealthCheck(
	context.Context,
	*emptypb.Empty,
) (*dexpb.HealthInfo, error) {
	return &dexpb.HealthInfo{Condition: "SERVING", Hostname: "test", Duration: 1}, nil
}

func clientTestServiceError(
	code codes.Code,
	subStatus dexpb.ErrorSubStatus,
	detail string,
	worker *WorkerError,
) error {
	response := &dexpb.ServiceErrorResponse{SubStatus: subStatus, Detail: detail}
	if worker != nil {
		response.OriginalWorkerErrorStatus = int32(worker.Code)
		response.OriginalWorkerErrorType = worker.Type
		response.OriginalWorkerErrorDetail = worker.Detail
	}
	withDetails, err := status.New(code, detail).WithDetails(response)
	if err != nil {
		panic(err)
	}
	return withDetails.Err()
}

func clientTestMissingFlowError() error {
	return clientTestServiceError(
		codes.NotFound,
		dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_NOT_EXISTS,
		"Flow does not exist",
		nil,
	)
}

// clientTestAnswerNearDeadlineFlowID makes a fake wait answer shortly before the caller's deadline.
const clientTestAnswerNearDeadlineFlowID = "answer-near-deadline"

// clientTestDeadlineAnswerLead exceeds the Server's 200 ms lead but stays inside the SDK margin.
const clientTestDeadlineAnswerLead = 500 * time.Millisecond

func clientTestLongPollTimeoutError() error {
	return clientTestServiceError(
		codes.DeadlineExceeded,
		dexpb.ErrorSubStatus_ERROR_SUB_STATUS_LONG_POLL_TIME_OUT,
		"long poll timed out",
		nil,
	)
}

// answerLongPollTimeoutNearDeadline answers before the caller's deadline, as a Dex Server does.
func (service *clientTestFlowService) answerLongPollTimeoutNearDeadline(ctx context.Context) error {
	service.nearDeadlineWaitCount++
	deadline, hasDeadline := ctx.Deadline()
	if !hasDeadline {
		return status.Error(codes.InvalidArgument, "the near-deadline test call needs a deadline")
	}
	answer := time.NewTimer(time.Until(deadline) - clientTestDeadlineAnswerLead)
	defer answer.Stop()
	select {
	case <-answer.C:
		return clientTestLongPollTimeoutError()
	case <-ctx.Done():
		return status.FromContextError(ctx.Err()).Err()
	}
}

func TestClientRunIDTargetingSendsRunID(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()
	const runID = "8f14e45f-ceea-467a-9575-6d0e2f1c3b11"

	// The fake summary omits FlowType, so mapping fails after the request is captured.
	_, err := client.DescribeFlowRun(ctx, "order-1", runID)
	require.ErrorContains(t, err, "missing FlowType")
	require.Equal(t, runID, service.flowSummaryRequest.RunId)
	_, err = client.DescribeFlow(ctx, "order-1")
	require.ErrorContains(t, err, "missing FlowType")
	require.Empty(t, service.flowSummaryRequest.RunId)

	var status string
	var item int
	_, err = client.GetFlowRunAttributes(ctx, "order-1", runID,
		ReadAttribute(clientTestStatus, &status),
		ReadAttributeMapInstance(clientTestItems, "line-1", &item))
	require.NoError(t, err)
	require.Equal(t, runID, service.getAttributesRequest.RunId)
	_, err = client.GetAttributes(ctx, "order-1",
		ReadAttribute(clientTestStatus, &status),
		ReadAttributeMapInstance(clientTestItems, "line-1", &item))
	require.NoError(t, err)
	require.Empty(t, service.getAttributesRequest.RunId)

	_, err = client.WaitForFlow(ctx, "order-1", WaitForFlowOptions{RunID: runID})
	require.NoError(t, err)
	require.Equal(t, runID, service.waitFlowRequest.RunId)

	require.NoError(t, client.StopFlow(ctx, "order-1", StopOptions{RunID: runID}))
	require.Equal(t, runID, service.stopRequest.RunId)

	require.NoError(t, client.InvokeRPCWithOptions(
		ctx,
		"none-output",
		clientTestFlow{}.NoOutput,
		nil,
		nil,
		RPCInvokeOptions{RunID: runID},
	))
	require.Equal(t, runID, service.invokeRequest.RunId)

	_, err = client.DescribeFlowRun(ctx, "order-1", "")
	require.ErrorContains(t, err, "requires a run ID")
	_, err = client.GetFlowRunAttributes(ctx, "order-1", "", ReadAttribute(clientTestStatus, &status))
	require.ErrorContains(t, err, "requires a run ID")
}

func TestClientUpdateFlowConfigPreservesWorkerTarget(t *testing.T) {
	client, service := newClientIntegration(t)
	for _, config := range []FlowConfig{
		{},
		{HistoryWindowEvents: ptr.Any(int32(100))},
		{AttributeStoreNames: []string{"reporting"}},
	} {
		require.NoError(t, client.UpdateFlowConfig(context.Background(), "existing-flow", config))
		require.NotNil(t, service.updateConfigRequest.FlowConfig)
		require.Nil(t, service.updateConfigRequest.FlowConfig.WorkerTarget)
	}
}

func TestClientFlowAndPersistenceTransport(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()
	initial, err := InitialAttribute(clientTestStatus, "created")
	require.NoError(t, err)
	runID, err := client.StartFlow(
		ctx,
		clientTestFlow{},
		"order-1",
		clientTestInput{OrderID: "order-1"},
		StartFlowOptions{
			Attributes: []InitialAttributeDef{initial},
			RequestID:  ptr.Any("business-order-1"),
		},
	)
	require.NoError(t, err)
	require.Equal(t, "run-1", runID)
	require.Equal(t, "business-order-1", service.startRequest.RequestId)
	require.Equal(t, int32(0), service.startRequest.FlowTimeoutSeconds)
	require.Equal(t, "clientTestFlow", service.startRequest.FlowType)
	require.Equal(t, "clientTestStep", service.startRequest.StartStepType)
	require.True(t, service.startRequest.FlowStartOptions.FlowConfigOverride.WorkerTarget.IsPullMode)
	require.True(t, service.startRequest.FlowStartOptions.Attributes[0].GetSyncConfig().GetEnabled())

	var matchedStatus string
	require.NoError(t, client.WaitForAttributeMatch(
		ctx,
		"order-1",
		clientTestStatus,
		AttributeMatchEqual("done"),
		&matchedStatus,
		WaitForAttributeOptions{
			RequestID:      "wait-order-status",
			RequestTimeout: 10 * time.Second,
		},
	))
	require.Equal(t, "done", matchedStatus)
	require.Equal(
		t,
		dexpb.AttributeMatchOperator_ATTRIBUTE_MATCH_OPERATOR_EQUAL,
		service.waitAttributeRequest.GetMatch().GetOperator(),
	)
	require.Equal(t, "wait-order-status", service.waitAttributeRequest.RequestId)
	require.Equal(t, int32(10), service.waitAttributeRequest.RequestTimeoutSeconds)
}

func TestClientStreamTransportAndMetadata(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()
	require.NoError(t, client.WriteStream(
		ctx,
		"order-1",
		clientTestThinking,
		"client-1",
		clientTestRPCOutput{Status: "starting"},
	))
	require.NoError(t, client.WriteStream(
		ctx,
		"order-1",
		clientTestThinking,
		"client-1",
		clientTestRPCOutput{},
	))
	require.NoError(t, client.WriteStream(
		ctx,
		"order-1",
		clientTestThinking,
		"reserved#key",
		clientTestRPCOutput{},
	))
	require.Len(t, service.writeStreamRequests, 3)
	require.Equal(t, "order-1", service.writeStreamRequests[0].FlowId)
	require.Equal(t, "clientTestFlow", service.writeStreamRequests[0].FlowType)
	require.Equal(t, "thinking", service.writeStreamRequests[0].StreamName)
	require.Equal(t, int64(1<<20), service.writeStreamRequests[0].StreamCapacityBytes)
	require.Equal(t, "client-1", service.writeStreamRequests[0].Source)
	require.Equal(t, "client-1", service.writeStreamRequests[1].Source)
	require.Equal(t, "reserved#key", service.writeStreamRequests[2].Source)
	require.ErrorContains(t, client.WriteStream(
		ctx,
		"order-1",
		clientTestThinking,
		"",
		clientTestRPCOutput{},
	), "source must not be empty")

	var value clientTestRPCOutput
	message, err := client.ReadStream(ctx, "order-1", clientTestThinking, "previous", &value)
	require.NoError(t, err)
	require.Equal(t, clientTestRPCOutput{Status: "working"}, value)
	require.Equal(t, "resume-1", message.ResumeToken)
	require.Equal(t, time.Unix(123, 456).UTC(), message.CreatedTime)
	require.Equal(t, "client-1", message.Source)
	require.Equal(t, "previous", service.readStreamRequest.ResumeToken)
	require.Equal(t, serverCappedLongPollSeconds, service.readStreamRequest.WaitTimeSeconds)

	var page StreamMessagesPage[clientTestRPCOutput]
	require.NoError(t, client.ListStreamMessages(
		ctx,
		"order-1",
		clientTestThinking,
		2,
		"before-page",
		&page,
	))
	require.Equal(t, "before-page", service.listStreamRequest.BeforePageToken)
	require.Equal(t, int32(2), service.listStreamRequest.PageSize)
	require.Equal(t, []string{"newest", "older"}, []string{
		page.Messages[0].Value.Status,
		page.Messages[1].Value.Status,
	})
	require.Equal(t, "resume-2", page.Messages[0].ResumeToken)
	require.Equal(t, "client-1", page.Messages[1].Source)
	require.Equal(t, "next-page", page.NextPageToken)
	require.ErrorContains(t, client.ListStreamMessages(
		ctx,
		"order-1",
		clientTestThinking,
		0,
		"",
		&page,
	), "page size must be positive")
}

func TestClientConstructionAndLocalValidation(t *testing.T) {
	registry, err := NewRegistry([]Flow{clientTestFlow{}, clientNoStartFlow{}})
	require.NoError(t, err)
	cache, err := blobcache.New(&blobcache.Config{
		Dir:      t.TempDir(),
		MaxBytes: 1 << 20,
	})
	require.NoError(t, err)
	defer func() { require.NoError(t, cache.Close()) }()
	require.Panics(t, func() { _, _ = NewClient(nil, cache, ClientOptions{}) })
	require.Panics(t, func() { _, _ = NewClient(registry, nil, ClientOptions{}) })
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	client, err := NewClient(registry, cache, ClientOptions{
		Logger: logger,
	})
	require.NoError(t, err)
	require.Same(t, logger, client.logger)
	require.NoError(t, client.Close())
	cached, err := cache.Put("still-owned", []byte("payload"))
	require.NoError(t, err)
	require.True(t, cached)

	integrationClient, service := newClientIntegration(t)
	_, err = integrationClient.StartFlow(
		context.Background(),
		clientNoStartFlow{},
		"rpc-only",
		nil,
		StartFlowOptions{},
	)
	require.NoError(t, err)
	require.Empty(t, service.startRequest.StartStepType)
	_, err = integrationClient.StartFlow(
		context.Background(),
		clientNoStartFlow{},
		"invalid",
		clientTestInput{},
		StartFlowOptions{},
	)
	require.ErrorContains(t, err, "requires nil input")
}

func TestClientRPCResultsAndAdministrativeTransport(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()
	require.NoError(t, client.InvokeRPC(
		ctx,
		"none-output",
		clientTestFlow{}.NoOutput,
		nil,
		nil,
	))
	require.Equal(t, "NoOutput", service.invokeRequest.RpcName)
	require.Zero(t, service.invokeRequest.TimeoutSeconds)
	require.Nil(t, service.invokeRequest.LockWaitMillis)
	require.Empty(t, service.invokeRequest.LockAttributeKeys)
	require.False(t, service.invokeRequest.IsTransactional)
	require.NoError(t, client.InvokeRPC(
		ctx,
		"discard-output",
		clientTestFlow{}.Update,
		clientTestRPCInput{Status: "discarded"},
		nil,
	))
	require.Equal(t, "Update", service.invokeRequest.RpcName)
	require.Equal(t, ptr.Any(uint32(125)), service.invokeRequest.LockWaitMillis)
	var renamedOutput clientTestRPCOutput
	require.NoError(t, client.InvokeRPC(
		ctx,
		"renamed",
		clientTestFlow{}.RenameStatus,
		clientTestRPCInput{Status: "renamed"},
		&renamedOutput,
	))
	require.Equal(t, "rename_status", service.invokeRequest.RpcName, "the Client sends RPCOptions.Name")
	require.Equal(t, "updated", renamedOutput.Status)

	var output clientTestRPCOutput
	err := client.InvokeRPC(
		ctx,
		"order-1",
		clientTestFlow{}.Update,
		clientTestRPCInput{Status: "updated"},
		&output,
	)
	require.NoError(t, err)
	require.Equal(t, int32(30), service.invokeRequest.TimeoutSeconds)
	require.Equal(t, []string{"items/tenant-a", "status"}, service.invokeRequest.LockAttributeKeys)
	require.True(t, service.invokeRequest.IsTransactional)
	require.Equal(t, []string{"items/", "items/tenant-a"}, service.invokeRequest.LoadAttributeMapInstances)
	require.Equal(t, []string{"commands"}, service.invokeRequest.LoadChannelNames)
	require.Equal(
		t,
		[]string{"commands-by-order/", "commands-by-order/tenant-a"},
		service.invokeRequest.LoadChannelMapInstances,
	)
	require.Equal(t, "updated", output.Status)
	_, err = uuid.Parse(service.invokeRequest.RequestId)
	require.NoError(t, err)

	err = client.InvokeRPCWithOptions(
		ctx,
		"order-2",
		clientTestFlow{}.Update,
		clientTestRPCInput{Status: "dynamic"},
		&output,
		RPCInvokeOptions{
			LockAttributeMapInstances: []AttributeLock{
				LockAttributeMap(clientTestItems, "tenant-b"),
				LockAttributeMap(clientTestItems, "tenant-a"),
			},
			LoadAttributeMapInstances: []AttributeMapLoad{
				clientTestItems.Load("tenant-b"),
				clientTestItems.Load("tenant-a"),
			},
			LoadChannelMapInstances: []ChannelMapLoad{
				clientTestByOrder.LoadMessages("tenant-b"),
				clientTestByOrder.LoadMessages("tenant-a"),
			},
		},
	)
	require.NoError(t, err)
	require.Equal(
		t,
		[]string{"items/tenant-a", "items/tenant-b", "status"},
		service.invokeRequest.LockAttributeKeys,
	)
	require.Equal(
		t,
		[]string{"items/", "items/tenant-a", "items/tenant-b"},
		service.invokeRequest.LoadAttributeMapInstances,
	)
	require.Equal(
		t,
		[]string{"commands-by-order/", "commands-by-order/tenant-a", "commands-by-order/tenant-b"},
		service.invokeRequest.LoadChannelMapInstances,
	)

	err = client.InvokeRPCWithOptions(
		ctx,
		"invalid-lock",
		clientTestFlow{}.Update,
		clientTestRPCInput{},
		&output,
		RPCInvokeOptions{
			LockAttributeMapInstances: []AttributeLock{LockAttribute(clientTestStatus)},
		},
	)
	require.ErrorContains(t, err, "is not an AttributeMap instance")

	unregisteredItems := DefineAttributeMap[int]("unregistered-items")
	err = client.InvokeRPCWithOptions(
		ctx,
		"unregistered-map",
		clientTestFlow{}.Update,
		clientTestRPCInput{},
		&output,
		RPCInvokeOptions{
			LockAttributeMapInstances: []AttributeLock{
				LockAttributeMap(unregisteredItems, "tenant-a"),
			},
		},
	)
	require.ErrorContains(t, err, "is not registered")

	result, err := client.WaitForFlow(ctx, "order-1", WaitForFlowOptions{NeedsResults: true})
	require.NoError(t, err)
	require.Equal(t, serverCappedLongPollSeconds, service.waitFlowRequest.WaitTimeSeconds)
	require.Equal(t, FlowCompleted, result.Status)
	var completion string
	require.NoError(t, result.Completions[0].Output.Decode(&completion))
	require.Equal(t, "hydrated", completion)
	require.NoError(t, result.DecodeSingleOutput(&completion))

	multi, err := client.WaitForFlow(ctx, "multi", WaitForFlowOptions{NeedsResults: true})
	require.NoError(t, err)
	require.Len(t, multi.Completions, 2)
	require.Equal(t, "First", multi.Completions[0].StepType)
	require.Equal(t, "Second-2", multi.Completions[1].StepExecutionID)
	var firstCompletion string
	require.NoError(t, multi.Completions[0].Output.Decode(&firstCompletion))
	require.Equal(t, "hydrated", firstCompletion)
	var secondCompletion []byte
	require.NoError(t, multi.Completions[1].Output.Decode(&secondCompletion))
	require.Equal(t, []byte("done"), secondCompletion)
	require.ErrorContains(t, multi.DecodeSingleOutput(&completion), "exactly one Step output")
	require.ErrorContains(t, (FlowResult{Status: FlowCompleted}).DecodeSingleOutput(&completion), "found 0")

	page, err := client.SearchFlows(ctx, "status = 'ready'", 10, "")
	require.NoError(t, err)
	_, err = client.SearchFlows(ctx, "status = 'ready'", 10, "next")
	require.NoError(t, err)
	require.Equal(t, "next", service.searchRequest.GetNextPageToken())
	require.Equal(t, "status = 'ready'", service.searchRequest.GetQuery())
	require.Equal(t, "next", page.NextPageToken)
	require.Equal(t, FlowRunning, page.Flows[0].Status)
	require.Equal(t, time.Unix(100, 0).UTC(), page.Flows[0].StartedAt)
	require.True(t, page.Flows[0].ClosedAt.IsZero())
	var searchStatus string
	require.NoError(t, page.Flows[0].IndexedAttributes["status"].Decode(&searchStatus))
	require.Equal(t, "hydrated", searchStatus)

	require.NoError(t, client.StopFlow(ctx, "order-1", StopOptions{}))
	require.Equal(t, dexpb.StopType_STOP_TYPE_CANCEL, service.stopRequest.StopType)
	require.Nil(t, service.stopRequest.GetOutput())
	require.NoError(t, client.StopFlow(ctx, "order-1", StopOptions{
		Type:   GracefulCompleteFlow,
		Output: "session ended",
	}))
	require.Equal(t, dexpb.StopType_STOP_TYPE_GRACEFUL_COMPLETE, service.stopRequest.StopType)
	stopOutput, err := newValue(service.stopRequest.GetOutput())
	require.NoError(t, err)
	var stopOutputText string
	require.NoError(t, stopOutput.Decode(&stopOutputText))
	require.Equal(t, "session ended", stopOutputText)
	require.NoError(t, client.StopFlow(ctx, "order-1", StopOptions{Type: ForceCompleteFlow}))
	require.Equal(t, dexpb.StopType_STOP_TYPE_FORCE_COMPLETE, service.stopRequest.StopType)
	require.Nil(t, service.stopRequest.GetOutput())
	service.stopRequest = nil
	require.ErrorContains(
		t,
		client.StopFlow(ctx, "order-1", StopOptions{Type: TerminateFlow, Output: "ignored"}),
		"StopOptions.Output requires",
	)
	require.Nil(t, service.stopRequest)
	newRunID, err := client.TimeTravel(ctx, "order-1", TimeTravelOptions{
		Type:              TimeTravelToBeginning,
		SkipWritesReapply: true,
	})
	require.NoError(t, err)
	require.Equal(t, "run-2", newRunID)
	require.True(t, service.resetRequest.GetSkipWritesReapply())
	newRunID, err = client.TimeTravel(ctx, "order-1", TimeTravelOptions{
		Type:            TimeTravelByStepExecutionID,
		StepExecutionID: "clientTestStep-1",
		StepMethod:      TimeTravelStepExecute,
	})
	require.NoError(t, err)
	require.Equal(t, "run-2", newRunID)
	require.Equal(t, "clientTestStep-1", service.resetRequest.GetStepExecutionId())
	require.Equal(
		t,
		dexpb.FlowResetStepMethod_FLOW_RESET_STEP_METHOD_EXECUTE,
		service.resetRequest.GetStepMethod(),
	)
	require.NoError(t, client.SkipTimer(
		ctx,
		"order-1",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		TimerID{ConditionID: "timeout"},
	))
	require.Equal(t, "clientTestStep-1", service.skipTimerRequest.StepExecutionId)

	require.NoError(t, client.UpdateFlowConfig(ctx, "order-1", FlowConfig{
		AttributeStoreNames: []string{"reporting", "audit"},
	}))
	require.Nil(t, service.updateConfigRequest.FlowConfig.WorkerTarget)
	require.Equal(t, []string{"reporting", "audit"}, service.updateConfigRequest.FlowConfig.GetAttributeStoreNames().GetNames())
	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"order-1",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{
			RequestID:      "wait-order-step",
			RequestTimeout: 10 * time.Second,
		},
	))
	require.Equal(t, "1", service.waitStepRequest.StepExecutionNumber)
	require.Equal(t, int32(10), service.waitStepRequest.RequestTimeoutSeconds)
	require.Equal(t, "wait-order-step", service.waitStepRequest.RequestId)
	health, err := client.HealthCheck(ctx)
	require.NoError(t, err)
	require.Equal(t, "SERVING", health.Condition)

	require.NoError(t, client.Close())
	require.NoError(t, client.Close())
	_, err = client.HealthCheck(ctx)
	require.ErrorIs(t, err, errClientClosed)

	openClient, _ := newClientIntegration(t)
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err = openClient.HealthCheck(canceledCtx)
	require.ErrorIs(t, err, context.Canceled)
}

func TestClientExplicitServiceErrors(t *testing.T) {
	client, _ := newClientIntegration(t)
	ctx := context.Background()

	_, err := client.StartFlow(
		ctx,
		clientTestFlow{},
		"duplicate",
		clientTestInput{},
		StartFlowOptions{},
	)
	var duplicate *FlowAlreadyStartedError
	require.ErrorAs(t, err, &duplicate)
	require.Equal(t, "duplicate", duplicate.FlowID)

	var missing *FlowNotFoundError
	_, err = client.WaitForFlow(ctx, "missing-read", WaitForFlowOptions{})
	require.ErrorAs(t, err, &missing)
	_, err = client.TimeTravel(ctx, "missing-read", TimeTravelOptions{Type: TimeTravelToBeginning})
	require.ErrorAs(t, err, &missing)

	activeCalls := []struct {
		name string
		call func() error
	}{
		{name: "wait for attribute", call: func() error {
			var matched string
			return client.WaitForAttributeMatch(
				ctx,
				"inactive",
				clientTestStatus,
				AttributeMatchEqual("value"),
				&matched,
				WaitForAttributeOptions{RequestID: "inactive-attribute"},
			)
		}},
		{name: "stop", call: func() error {
			return client.StopFlow(ctx, "inactive", StopOptions{})
		}},
		{name: "skip timer", call: func() error {
			return client.SkipTimer(
				ctx,
				"inactive",
				StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
				TimerID{ConditionID: "timer"},
			)
		}},
		{name: "update config", call: func() error {
			return client.UpdateFlowConfig(ctx, "inactive", FlowConfig{})
		}},
		{name: "wait for step", call: func() error {
			return client.WaitForStepCompletion(
				ctx,
				"inactive",
				StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
				WaitForStepCompletionOptions{RequestID: "inactive-step"},
			)
		}},
	}
	for _, testCase := range activeCalls {
		t.Run(testCase.name, func(t *testing.T) {
			var inactive *FlowNotActiveOrNotFoundError
			require.ErrorAs(t, testCase.call(), &inactive)
			require.Equal(t, "inactive", inactive.FlowID)
		})
	}

	var output clientTestRPCOutput
	err = client.InvokeRPC(
		ctx,
		"worker",
		clientTestFlow{}.Update,
		clientTestRPCInput{},
		&output,
	)
	var worker *WorkerInvocationError
	require.ErrorAs(t, err, &worker)
	require.Equal(t, codes.InvalidArgument, worker.Worker.Code)
	require.Equal(t, "ValidationError", worker.Worker.Type)
	require.Equal(t, "invalid input", worker.Worker.Detail)

	err = client.InvokeRPC(
		ctx,
		"lock",
		clientTestFlow{}.Update,
		clientTestRPCInput{},
		&output,
	)
	var conflict *RPCLockConflictError
	require.ErrorAs(t, err, &conflict)

	err = client.InvokeRPC(
		ctx,
		"inactive",
		clientTestFlow{}.Update,
		clientTestRPCInput{},
		&output,
	)
	var inactive *FlowNotActiveOrNotFoundError
	require.ErrorAs(t, err, &inactive)

	_, err = client.WaitForFlow(ctx, "timeout", WaitForFlowOptions{})
	var timeout *LongPollTimeoutError
	require.ErrorAs(t, err, &timeout)
	require.Equal(t, "timeout", timeout.FlowID)
	require.Equal(t, codes.DeadlineExceeded, status.Code(timeout))

	uncompleted, err := client.WaitForFlow(ctx, "uncompleted", WaitForFlowOptions{NeedsResults: true})
	require.NoError(t, err)
	require.Equal(t, FlowFailed, uncompleted.Status)
	require.Equal(t, FlowErrorWorkerMethod, uncompleted.ErrorType)
	require.Equal(t, "worker failed", uncompleted.ErrorMessage)
	require.Len(t, uncompleted.Completions, 1)
	var partial string
	require.NoError(t, uncompleted.Completions[0].Output.Decode(&partial))
	require.Equal(t, "partial", partial)
}

func TestClientDurableWaitReattachment(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()
	stepOptions := WaitForStepCompletionOptions{RequestID: "reattach-step-request"}
	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"reattach-step",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		stepOptions,
	))
	require.Len(t, service.waitStepRequests, 2)
	for _, request := range service.waitStepRequests {
		require.Equal(t, stepOptions.RequestID, request.RequestId)
	}
	service.waitStepRequests = nil
	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"reattach-step",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{},
	))
	require.Len(t, service.waitStepRequests, 2)
	for _, request := range service.waitStepRequests {
		require.Empty(t, request.RequestId)
	}

	var matched string
	attributeOptions := WaitForAttributeOptions{}
	require.NoError(t, client.WaitForAttributeMatch(
		ctx,
		"reattach-attribute",
		clientTestStatus,
		AttributeMatchEqual("ready"),
		&matched,
		attributeOptions,
	))
	require.Equal(t, "ready", matched)
	require.Len(t, service.waitAttributeRequests, 2)
	for _, request := range service.waitAttributeRequests {
		require.Empty(t, request.RequestId)
	}

	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"missing-request-id",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{RequestTimeout: time.Second},
	))
	require.Empty(t, service.waitStepRequest.RequestId)
}

func TestClientCancelledWaitWithinRequestBudgetIsServiceError(t *testing.T) {
	client, _ := newClientIntegration(t)
	err := client.WaitForStepCompletion(
		context.Background(),
		"cancelled-step",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{RequestTimeout: time.Minute},
	)
	var timeout *RequestTimeoutError
	require.False(t, errors.As(err, &timeout), "a cancellation before the budget expires is not a timeout: %v", err)
	var serviceErr *ServiceError
	require.ErrorAs(t, err, &serviceErr)
	require.Equal(t, codes.Canceled, serviceErr.Code)
}

func TestClientLongPollTimeoutBeforeContextDeadline(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()

	_, err := client.WaitForFlow(ctx, "timeout", WaitForFlowOptions{})
	requireClientLongPollTimeout(t, err, "timeout")

	var value clientTestRPCOutput
	_, err = client.ReadStream(ctx, "timeout", clientTestThinking, "resume-1", &value)
	requireClientLongPollTimeout(t, err, "timeout")

	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"reattach-step",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{},
	))
	require.Len(t, service.waitStepRequests, 2)

	var matched string
	require.NoError(t, client.WaitForAttributeMatch(
		ctx,
		"reattach-attribute",
		clientTestStatus,
		AttributeMatchEqual("ready"),
		&matched,
		WaitForAttributeOptions{},
	))
	require.Equal(t, "ready", matched)
	require.Len(t, service.waitAttributeRequests, 2)
}

func TestClientLongPollTimeoutWithinRequestTimeoutRepeatsWait(t *testing.T) {
	client, service := newClientIntegration(t)
	ctx := context.Background()

	require.NoError(t, client.WaitForStepCompletion(
		ctx,
		"reattach-step",
		StepExecutionID{StepType: GetFinalStepType(clientTestStep{})},
		WaitForStepCompletionOptions{RequestTimeout: 5 * time.Minute},
	))
	require.Len(t, service.waitStepRequests, 2)
	require.LessOrEqual(t, service.waitStepRequests[1].RequestTimeoutSeconds, int32(300))
	require.Positive(t, service.waitStepRequests[1].RequestTimeoutSeconds)

	var matched string
	require.NoError(t, client.WaitForAttributeMatch(
		ctx,
		"reattach-attribute",
		clientTestStatus,
		AttributeMatchEqual("ready"),
		&matched,
		WaitForAttributeOptions{RequestTimeout: 5 * time.Minute},
	))
	require.Equal(t, "ready", matched)
	require.Len(t, service.waitAttributeRequests, 2)
}

func TestClientWaitAnsweredAtCallerDeadlineIsCallerTimeout(t *testing.T) {
	stepExecution := StepExecutionID{StepType: GetFinalStepType(clientTestStep{})}
	contextDeadlineCalls := map[string]func(context.Context, *Client) error{
		"WaitForFlow": func(ctx context.Context, client *Client) error {
			_, err := client.WaitForFlow(ctx, clientTestAnswerNearDeadlineFlowID, WaitForFlowOptions{})
			return err
		},
		"ReadStream": func(ctx context.Context, client *Client) error {
			var value clientTestRPCOutput
			_, err := client.ReadStream(ctx, clientTestAnswerNearDeadlineFlowID, clientTestThinking, "", &value)
			return err
		},
		"WaitForStepCompletion": func(ctx context.Context, client *Client) error {
			return client.WaitForStepCompletion(
				ctx, clientTestAnswerNearDeadlineFlowID, stepExecution, WaitForStepCompletionOptions{},
			)
		},
		"WaitForAttributeMatch": func(ctx context.Context, client *Client) error {
			var matched string
			return client.WaitForAttributeMatch(
				ctx,
				clientTestAnswerNearDeadlineFlowID,
				clientTestStatus,
				AttributeMatchEqual("ready"),
				&matched,
				WaitForAttributeOptions{},
			)
		},
	}
	for name, call := range contextDeadlineCalls {
		t.Run("context deadline/"+name, func(t *testing.T) {
			t.Parallel()
			client, service := newClientIntegration(t)
			ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
			defer cancel()
			err := call(ctx, client)
			require.NoError(t, ctx.Err(), "the fake Server must answer before the caller's deadline")
			require.ErrorIs(t, err, context.DeadlineExceeded)
			var longPollTimeout *LongPollTimeoutError
			require.False(t, errors.As(err, &longPollTimeout), "the caller's deadline ended the wait: %v", err)
			requireClientNoWaitAfterNearDeadlineAnswer(t, service)
		})
	}

	requestTimeoutCalls := map[string]func(context.Context, *Client) error{
		"WaitForStepCompletion": func(ctx context.Context, client *Client) error {
			return client.WaitForStepCompletion(
				ctx,
				clientTestAnswerNearDeadlineFlowID,
				stepExecution,
				WaitForStepCompletionOptions{RequestTimeout: 2 * time.Second},
			)
		},
		"WaitForAttributeMatch": func(ctx context.Context, client *Client) error {
			var matched string
			return client.WaitForAttributeMatch(
				ctx,
				clientTestAnswerNearDeadlineFlowID,
				clientTestStatus,
				AttributeMatchEqual("ready"),
				&matched,
				WaitForAttributeOptions{RequestTimeout: 2 * time.Second},
			)
		},
	}
	for name, call := range requestTimeoutCalls {
		t.Run("request timeout/"+name, func(t *testing.T) {
			t.Parallel()
			client, service := newClientIntegration(t)
			err := call(context.Background(), client)
			var requestTimeout *RequestTimeoutError
			require.ErrorAs(t, err, &requestTimeout)
			require.NotErrorIs(t, err, context.DeadlineExceeded)
			requireClientNoWaitAfterNearDeadlineAnswer(t, service)
		})
	}
}

// requireClientNoWaitAfterNearDeadlineAnswer fails when the SDK called the Server again so close to the deadline.
func requireClientNoWaitAfterNearDeadlineAnswer(t *testing.T, service *clientTestFlowService) {
	t.Helper()
	require.Equal(t, 1, service.nearDeadlineWaitCount, "the wait must end at the near-deadline answer")
}

func requireClientLongPollTimeout(t *testing.T, err error, flowID string) {
	t.Helper()
	var longPollTimeout *LongPollTimeoutError
	require.ErrorAs(t, err, &longPollTimeout)
	require.Equal(t, flowID, longPollTimeout.FlowID)
	require.Equal(t, codes.DeadlineExceeded, longPollTimeout.Code)
	require.NotErrorIs(t, err, context.DeadlineExceeded)
}

func newClientIntegration(t *testing.T) (*Client, *clientTestFlowService) {
	t.Helper()
	registry, err := NewRegistry([]Flow{clientTestFlow{}, clientNoStartFlow{}})
	require.NoError(t, err)
	cache, err := blobcache.New(&blobcache.Config{
		Dir:      t.TempDir(),
		MaxBytes: 1 << 20,
	})
	require.NoError(t, err)
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer()
	service := &clientTestFlowService{}
	dexpb.RegisterFlowServiceServer(server, service)
	serveResult := make(chan error, 1)
	go func() { serveResult <- server.Serve(listener) }()
	connection, err := grpc.NewClient(
		"passthrough:///bufnet",
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) {
			return listener.Dial()
		}),
	)
	require.NoError(t, err)
	client := newClient(
		registry,
		cache,
		connection,
		nil,
		newDisabledPayloadEncryption(),
	)
	t.Cleanup(func() {
		require.NoError(t, client.Close())
		server.Stop()
		serveErr := <-serveResult
		if serveErr != nil && !errors.Is(serveErr, grpc.ErrServerStopped) {
			t.Errorf("serve FlowService: %v", serveErr)
		}
		if err := listener.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
			t.Errorf("close FlowService listener: %v", err)
		}
		require.NoError(t, cache.Close())
	})
	return client, service
}

func (*clientTestFlowService) GetServerInfo(context.Context, *emptypb.Empty) (*dexpb.ServerInfo, error) {
	return &dexpb.ServerInfo{ServerVersion: "test", MinimumSupportedProtocolVersion: 4, CurrentProtocolVersion: 4}, nil
}
