// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package api

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/types/known/timestamppb"
)

func TestMapHistoryEventCoversEveryPayload(t *testing.T) {
	payloads := (&dexpb.FlowHistoryEvent{}).ProtoReflect().Descriptor().Oneofs().ByName("payload").Fields()
	for index := 0; index < payloads.Len(); index++ {
		field := payloads.Get(index)
		event := &dexpb.FlowHistoryEvent{EventId: int64(index + 1)}
		message := event.ProtoReflect()
		message.Set(field, protoreflect.ValueOfMessage(message.NewField(field).Message()))
		if _, err := mapHistoryEvent(event, historyEventIDFormatNumber); err != nil {
			t.Fatalf("history payload %s: %v", field.Name(), err)
		}
	}
}

func TestMapChannelExternalDeleteHistoryEvent(t *testing.T) {
	mapped, err := mapHistoryEvent(&dexpb.FlowHistoryEvent{
		EventId:    7,
		RunAttempt: 2,
		Payload: &dexpb.FlowHistoryEvent_ChannelExternalDelete{ChannelExternalDelete: &dexpb.ChannelExternalDeleteEvent{
			Messages: []*dexpb.ChannelMessageDeletion{{ChannelName: "notes", MessageId: "message-1"}},
		}},
	}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	messages, ok := mapped.Payload["messages"].([]interface{})
	if mapped.Type != "ChannelExternalDelete" || mapped.RunAttempt != 2 || !ok || len(messages) != 1 {
		t.Fatalf("mapped event: %#v", mapped)
	}
	deletion := messages[0].(map[string]interface{})
	if deletion["channelName"] != "notes" || deletion["messageId"] != "message-1" {
		t.Fatalf("deletion: %#v", deletion)
	}
}

func TestMapFlowStartReportsTheCloneForkSource(t *testing.T) {
	mapped, err := mapHistoryEvent(&dexpb.FlowHistoryEvent{
		EventId: 1,
		Payload: &dexpb.FlowHistoryEvent_FlowStartedOrContinued{FlowStartedOrContinued: &dexpb.FlowStartedOrContinuedHistoryEvent{
			CloneForkSource: &dexpb.FlowCloneForkSource{FlowId: "order-1", RunId: "run-1", RunAttempt: 2, EventId: 12},
		}},
	}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	source, ok := mapped.Payload["cloneForkSource"].(map[string]interface{})
	// protojson writes int64 as a string, so the UI parses eventId.
	if !ok || source["flowId"] != "order-1" || source["runId"] != "run-1" ||
		source["runAttempt"] != float64(2) || source["eventId"] != "12" {
		t.Fatalf("clone fork source = %#v", mapped.Payload["cloneForkSource"])
	}
}

func TestMapSummaryReportsRunAttempt(t *testing.T) {
	summary := mapSummary(&dexpb.GetFlowSummaryResponse{
		FlowRunId:  &dexpb.FlowRunID{FlowId: "flow-1", RunId: "run-1"},
		RunAttempt: 3,
	})
	if summary.RunAttempt != 3 || summary.RunID != "run-1" {
		t.Fatalf("summary: %#v", summary)
	}
	if summary.StateBytes != nil || summary.MaxStateBytes != nil {
		t.Fatalf("unknown state size should stay unset: %#v", summary)
	}
}

func TestMapSummaryReportsRunStateSize(t *testing.T) {
	stateBytes, maxStateBytes := uint64(30<<20), uint64(64<<20)
	summary := mapSummary(&dexpb.GetFlowSummaryResponse{
		FlowRunId:     &dexpb.FlowRunID{FlowId: "flow-1", RunId: "run-1"},
		StateBytes:    &stateBytes,
		MaxStateBytes: &maxStateBytes,
	})
	encoded, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(encoded), `"stateBytes":31457280,"maxStateBytes":67108864`) {
		t.Fatalf("summary JSON: %s", encoded)
	}
}

func TestMapPullRouting(t *testing.T) {
	routing := &dexpb.PullRouting{StickyAppWorkerId: "worker-first", ServedByAppWorkerId: "worker-second", Source: dexpb.PullRoutingSource_PULL_ROUTING_SOURCE_FLOW_TYPE_QUEUE}
	state, err := mapFlowState(&dexpb.GetFlowStateResponse{
		StickyAppWorkerId:    "worker-second",
		ActiveStepExecutions: []*dexpb.ActiveStepExecutionState{{StepExecutionId: "CheckStep-1", WaitForPullRouting: routing}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if state.StickyAppWorkerID != "worker-second" {
		t.Fatalf("sticky Worker: %q", state.StickyAppWorkerID)
	}
	mapped := state.ActiveStepExecutions[0].WaitForPullRouting
	if mapped["servedByAppWorkerId"] != "worker-second" || mapped["stickyAppWorkerId"] != "worker-first" || mapped["source"] != float64(2) {
		t.Fatalf("routing: %#v", mapped)
	}
	history, err := mapHistoryEvent(&dexpb.FlowHistoryEvent{Payload: &dexpb.FlowHistoryEvent_StepExecuteCompleted{StepExecuteCompleted: &dexpb.StepExecuteCompletedEvent{Context: &dexpb.StepMethodEventContext{PullRouting: routing}}}}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	if history.Payload["context"].(map[string]interface{})["pullRouting"].(map[string]interface{})["servedByAppWorkerId"] != "worker-second" {
		t.Fatalf("history: %#v", history)
	}
	rpc, err := mapHistoryEvent(&dexpb.FlowHistoryEvent{Payload: &dexpb.FlowHistoryEvent_RpcExecutionCompleted{RpcExecutionCompleted: &dexpb.RpcExecutionCompletedEvent{ServedByAppWorkerId: "rpc-worker"}}}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	if rpc.Payload["servedByAppWorkerId"] != "rpc-worker" {
		t.Fatalf("RPC: %#v", rpc)
	}
}

func TestMapStepMethodInvocations(t *testing.T) {
	pendingSince := time.Date(2026, 11, 5, 8, 0, 0, 0, time.UTC)
	state, err := mapFlowState(&dexpb.GetFlowStateResponse{
		ActiveStepExecutions: []*dexpb.ActiveStepExecutionState{{
			StepExecutionId: "ChargeStep-1",
			ExecuteInvocation: &dexpb.StepMethodInvocationState{
				Phase:            dexpb.StepMethodInvocationPhase_STEP_METHOD_INVOCATION_PHASE_PENDING,
				PendingReason:    dexpb.StepMethodPendingReason_STEP_METHOD_PENDING_REASON_WAITING_FOR_SUPPORTING_WORKER,
				Attempt:          2,
				PendingSinceTime: timestamppb.New(pendingSince),
			},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	step := state.ActiveStepExecutions[0]
	if step.WaitForInvocation != nil {
		t.Fatalf("WaitFor invocation: %#v", step.WaitForInvocation)
	}
	invocation := step.ExecuteInvocation
	if invocation["phase"] != float64(1) || invocation["pendingReason"] != float64(2) || invocation["attempt"] != float64(2) || invocation["pendingSinceTime"] != "2026-11-05T08:00:00Z" {
		t.Fatalf("Execute invocation: %#v", invocation)
	}
}

func TestMapLegacyRouting(t *testing.T) {
	state, err := mapFlowState(&dexpb.GetFlowStateResponse{ActiveStepExecutions: []*dexpb.ActiveStepExecutionState{{}}})
	if err != nil {
		t.Fatal(err)
	}
	if state.StickyAppWorkerID != "" || state.ActiveStepExecutions[0].WaitForPullRouting != nil || state.ActiveStepExecutions[0].ExecutePullRouting != nil {
		t.Fatalf("legacy routing: %#v", state)
	}
}

func TestMapHistoryPagePassesPrunedRangeAndRelatedEventIDs(t *testing.T) {
	waitForCompletedTime := time.Date(2026, 10, 30, 12, 0, 0, 0, time.UTC)
	page, err := mapHistoryPage(&dexpb.GetHistoryEventsResponse{
		Events: []*dexpb.FlowHistoryEvent{{
			EventId: 12,
			Payload: &dexpb.FlowHistoryEvent_StepExecuteCompleted{StepExecuteCompleted: &dexpb.StepExecuteCompletedEvent{
				Context: &dexpb.StepMethodEventContext{
					StepExecutionId:         "ReviewStep-3",
					FromEventId:             4,
					WaitForCompletedEventId: 9,
					WaitForCompletedTime:    timestamppb.New(waitForCompletedTime),
				},
			}},
		}},
		NextInternalEventId: 13,
		PrunedEventIdRange:  &dexpb.HistoryEventIDRange{StartEventId: 2, EndEventId: 8},
	}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]interface{}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	pruned := decoded["prunedEventIdRange"].(map[string]interface{})
	if pruned["startEventId"] != float64(2) || pruned["endEventId"] != float64(8) {
		t.Fatalf("pruned range: %s", encoded)
	}
	event := decoded["events"].([]interface{})[0].(map[string]interface{})
	context := event["payload"].(map[string]interface{})["context"].(map[string]interface{})
	if context["fromEventId"] != "4" || context["waitForCompletedEventId"] != "9" || context["waitForCompletedTime"] != "2026-10-30T12:00:00Z" {
		t.Fatalf("related event IDs: %s", encoded)
	}

	unpruned, err := mapHistoryPage(&dexpb.GetHistoryEventsResponse{
		Events: []*dexpb.FlowHistoryEvent{{
			EventId: 2,
			Payload: &dexpb.FlowHistoryEvent_StepExecuteCompleted{StepExecuteCompleted: &dexpb.StepExecuteCompletedEvent{
				Context: &dexpb.StepMethodEventContext{StepExecutionId: "ReviewStep-1"},
			}},
		}},
	}, historyEventIDFormatNumber)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err = json.Marshal(unpruned)
	if err != nil {
		t.Fatal(err)
	}
	decoded = nil
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if _, ok := decoded["prunedEventIdRange"]; ok {
		t.Fatalf("unpruned history must omit the range: %s", encoded)
	}
	context = decoded["events"].([]interface{})[0].(map[string]interface{})["payload"].(map[string]interface{})["context"].(map[string]interface{})
	for _, field := range []string{"fromEventId", "waitForCompletedEventId", "waitForCompletedTime"} {
		if _, ok := context[field]; ok {
			t.Fatalf("an event without %s must omit it: %s", field, encoded)
		}
	}
}
