// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const testAgentSessionRevision = "sha256:agent"

func TestAgentSessionStartRouteIsRemoved(t *testing.T) {
	client := &v2TestClient{}
	mux := newAgentSessionTestMux(client)
	response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/start", testAgentSessionRevision,
		`{"flowType":"SupportAgent","flowId":"s"}`)
	if response.Code != http.StatusNotFound || len(client.startRequests) != 0 {
		t.Fatalf("status = %d body=%q StartFlow=%d", response.Code, response.Body.String(), len(client.startRequests))
	}
}

func TestAgentSessionMessageInvokesSendUserMessage(t *testing.T) {
	client := &v2TestClient{}
	client.invokeRPCHandler = func(context.Context, *dexpb.InvokeRPCRequest) (*dexpb.InvokeRPCResponse, error) {
		return &dexpb.InvokeRPCResponse{Output: &dexpb.Value{Kind: &dexpb.Value_BoolValue{BoolValue: true}}}, nil
	}
	mux := newAgentSessionTestMux(client)
	response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/messages", testAgentSessionRevision, `{
		"flowType":"SupportAgent","flowId":"session-1","workQueuePermissions":["agent.operate"],"text":"Look up order 7"
	}`)
	if response.Code != http.StatusOK || strings.TrimSpace(response.Body.String()) != `{"invoked":true,"output":true}` {
		t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
	}
	if len(client.rpcRequests) != 1 {
		t.Fatalf("RPC requests = %+v", client.rpcRequests)
	}
	invoked := client.rpcRequests[0]
	if invoked.GetRpcName() != "send_user_message" || invoked.GetFlowId() != "session-1" ||
		invoked.GetIsTransactional() || len(invoked.GetLockAttributeKeys()) != 0 {
		t.Fatalf("InvokeRPC request = %+v", invoked)
	}
	if payload := string(invoked.GetInput().GetObjValue().GetPayload()); payload != `{"plan_mode":false,"text":"Look up order 7"}` {
		t.Fatalf("RPC input = %s", payload)
	}
}

func TestAgentSessionMessageCarriesTheSenderName(t *testing.T) {
	client := &v2TestClient{}
	client.invokeRPCHandler = func(context.Context, *dexpb.InvokeRPCRequest) (*dexpb.InvokeRPCResponse, error) {
		return &dexpb.InvokeRPCResponse{Output: &dexpb.Value{Kind: &dexpb.Value_BoolValue{BoolValue: true}}}, nil
	}
	mux := newAgentSessionTestMux(client)
	for _, testCase := range []struct {
		senderName string
		payload    string
	}{
		{`"  Alice  "`, `{"plan_mode":false,"sender_name":"Alice","text":"hi"}`},
		{`"   "`, `{"plan_mode":false,"text":"hi"}`},
		{`null`, `{"plan_mode":false,"text":"hi"}`},
		{`"\ud83d\ude00"`, `{"plan_mode":false,"sender_name":"😀","text":"hi"}`},
		{`"a\\ud800"`, `{"plan_mode":false,"sender_name":"a\\ud800","text":"hi"}`},
	} {
		client.rpcRequests = nil
		response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/messages", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"session-1","workQueuePermissions":["agent.operate"],"text":"hi",`+
				`"senderName":`+testCase.senderName+`}`)
		if response.Code != http.StatusOK || len(client.rpcRequests) != 1 {
			t.Fatalf("%s: status = %d body=%q", testCase.senderName, response.Code, response.Body.String())
		}
		if payload := string(client.rpcRequests[0].GetInput().GetObjValue().GetPayload()); payload != testCase.payload {
			t.Fatalf("%s: RPC input = %s", testCase.senderName, payload)
		}
	}
	// encoding/json would read each unpaired surrogate escape as U+FFFD, so the route checks the raw string.
	for _, refused := range []string{
		`"A\nB"`, `"A\u0007"`, `"\u202eAdmin\u202c"`, `"\u200b"`, `"` + strings.Repeat("x", 65) + `"`,
		`"\ud800"`, `"A\udc00"`, `"\ud800x"`, `"\ud800\u0041"`, `"\ude00\ud83d"`, `42`,
	} {
		client.rpcRequests = nil
		response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/messages", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"session-1","workQueuePermissions":["agent.operate"],"text":"hi",`+
				`"senderName":`+refused+`}`)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "senderName") ||
			len(client.rpcRequests) != 0 {
			t.Fatalf("%s: status = %d body=%q", refused, response.Code, response.Body.String())
		}
	}
}

func TestAgentSessionSettingsInvokesUpdateSessionSettings(t *testing.T) {
	client := &v2TestClient{}
	mux := newAgentSessionTestMux(client)
	response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/settings", testAgentSessionRevision, `{
		"flowType":"SupportAgent","flowId":"session-1","workQueuePermissions":["agent.operate"],
		"sessionSettings":{ "model": "mock/other" }
	}`)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
	}
	invoked := client.rpcRequests[0]
	if invoked.GetRpcName() != "update_session_settings" {
		t.Fatalf("InvokeRPC request = %+v", invoked)
	}
	if payload := string(invoked.GetInput().GetObjValue().GetPayload()); payload != `{"session_settings":{"model":"mock/other"}}` {
		t.Fatalf("RPC input = %s", payload)
	}
}

func TestAgentSessionRoutesPassEncodedInputsThroughUnchanged(t *testing.T) {
	for _, testCase := range []struct {
		path      string
		rpcName   string
		rpcFields string
	}{
		{"/api/v2/agent-sessions/messages", "send_user_message", ""},
		{"/api/v2/agent-sessions/settings", "update_session_settings", ""},
		{"/api/v2/actions", "resolve_interrupt", `"rpcName":"resolve_interrupt","attributeSnapshot":{},`},
	} {
		t.Run(testCase.rpcName, func(t *testing.T) {
			client := &v2TestClient{}
			mux := newAgentSessionTestMux(client)
			body := `{"flowType":"SupportAgent","flowId":"session-1","workQueuePermissions":["agent.operate"],` +
				testCase.rpcFields + `"encodedInput":` + testEncodedValueJSON + `}`
			response := performAgentSessionRequest(mux, testCase.path, testAgentSessionRevision, body)
			if response.Code != http.StatusOK || len(client.rpcRequests) != 1 {
				t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
			}
			if client.rpcRequests[0].GetRpcName() != testCase.rpcName {
				t.Fatalf("InvokeRPC request = %+v", client.rpcRequests[0])
			}
			wantEnvelopeValue(t, client.rpcRequests[0].GetInput())
		})
	}
}

func TestAgentSessionRoutesRefuseEncodedInputsWithPlaintextOrInvalidValues(t *testing.T) {
	const prefix = `{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],`
	for _, testCase := range []struct {
		name    string
		path    string
		body    string
		message string
	}{
		{"message with text", "/api/v2/agent-sessions/messages",
			prefix + `"text":"hi","encodedInput":` + testEncodedValueJSON + `}`, "not both"},
		{"message with sender name", "/api/v2/agent-sessions/messages",
			prefix + `"senderName":"Alice","encodedInput":` + testEncodedValueJSON + `}`, "not both"},
		{"settings with settings", "/api/v2/agent-sessions/settings",
			prefix + `"sessionSettings":{},"encodedInput":` + testEncodedValueJSON + `}`, "not both"},
		{"plaintext JSON Value", "/api/v2/agent-sessions/settings",
			prefix + `"encodedInput":{"objValue":{"encoding":"json","payload":"e30="}}}`, "encoding dex/1"},
		{"Action with input", "/api/v2/actions",
			prefix + `"rpcName":"resolve_interrupt","input":{"approved":true},"encodedInput":` + testEncodedValueJSON + `}`,
			"not both"},
		{"Action with a string Value", "/api/v2/actions",
			prefix + `"rpcName":"resolve_interrupt","encodedInput":{"stringValue":"hi"}}`, "encoding dex/1"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			client := &v2TestClient{}
			mux := newAgentSessionTestMux(client)
			response := performAgentSessionRequest(mux, testCase.path, testAgentSessionRevision, testCase.body)
			if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), testCase.message) {
				t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
			}
			if len(client.rpcRequests) != 0 {
				t.Fatalf("RPC requests = %+v", client.rpcRequests)
			}
		})
	}
}

func TestAgentSessionRoutesIgnoreEmptyPlaintextFieldsBesideEncodedInputs(t *testing.T) {
	const prefix = `{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],`
	for _, testCase := range []struct {
		name   string
		path   string
		fields string
		status int
	}{
		{"empty text", "/api/v2/agent-sessions/messages", `"text":"",`, http.StatusOK},
		{"null sender name", "/api/v2/agent-sessions/messages", `"senderName":null,`, http.StatusOK},
		{"empty sender name", "/api/v2/agent-sessions/messages", `"senderName":"",`, http.StatusOK},
		{"blank text", "/api/v2/agent-sessions/messages", `"text":" ",`, http.StatusBadRequest},
		{"blank sender name", "/api/v2/agent-sessions/messages", `"senderName":" ",`, http.StatusBadRequest},
		{"non-string sender name", "/api/v2/agent-sessions/messages", `"senderName":42,`, http.StatusBadRequest},
		{"null settings", "/api/v2/agent-sessions/settings", `"sessionSettings":null,`, http.StatusOK},
		{"empty settings object", "/api/v2/agent-sessions/settings", `"sessionSettings":{},`, http.StatusBadRequest},
		{"empty Action input and snapshot", "/api/v2/actions",
			`"rpcName":"resolve_interrupt","input":{},"attributeSnapshot":{},`, http.StatusOK},
		{"Action snapshot", "/api/v2/actions",
			`"rpcName":"resolve_interrupt","attributeSnapshot":{"K":"v"},`, http.StatusBadRequest},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			client := &v2TestClient{}
			mux := newAgentSessionTestMux(client)
			body := prefix + testCase.fields + `"encodedInput":` + testEncodedValueJSON + `}`
			response := performAgentSessionRequest(mux, testCase.path, testAgentSessionRevision, body)
			if response.Code != testCase.status {
				t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
			}
			if testCase.status == http.StatusOK {
				wantEnvelopeValue(t, client.rpcRequests[0].GetInput())
			}
		})
	}
}

func TestActionEncodedInputNeedsAnInputOfUserFieldsOnly(t *testing.T) {
	encoded := v2ActionRequest{EncodedInput: json.RawMessage(testEncodedValueJSON)}
	userFields := V2Action{Input: V2ActionInput{Kind: "object", Fields: []V2ActionInputField{{
		FieldName: "reason", ValueType: "string", Source: "user",
	}}}}
	value, err := actionRequestInput(userFields, encoded)
	if err != nil {
		t.Fatal(err)
	}
	wantEnvelopeValue(t, value)
	if _, err := actionRequestInput(V2Action{Input: V2ActionInput{Kind: "none"}}, encoded); err == nil {
		t.Fatal("an encoded input of a no-input Action was accepted")
	}
	attributeField := V2Action{Input: V2ActionInput{Kind: "object", Fields: []V2ActionInputField{{
		FieldName: "key", ValueType: "string", Source: "attribute", AttributeKey: "RequestKey",
	}}}}
	if _, err := actionRequestInput(attributeField, encoded); err == nil {
		t.Fatal("an encoded input of an Action that reads an Attribute was accepted")
	}
	withSnapshot := encoded
	withSnapshot.AttributeSnapshot = map[string]interface{}{"RequestKey": "k"}
	if _, err := actionRequestInput(userFields, withSnapshot); err == nil {
		t.Fatal("an attributeSnapshot with encodedInput was accepted")
	}
}

func TestAgentSessionRPCsEnforceTheSessionActionChecks(t *testing.T) {
	for _, testCase := range []struct {
		name       string
		path       string
		revision   string
		body       string
		flowStatus dexpb.FlowStatus
		status     int
	}{
		{"stale revision", "/api/v2/agent-sessions/messages", "sha256:stale",
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"text":"hi"}`, 0, http.StatusConflict},
		{"missing permission", "/api/v2/agent-sessions/messages", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["refund.manage"],"text":"hi"}`, 0, http.StatusForbidden},
		{"not a session Flow type", "/api/v2/agent-sessions/settings", testAgentSessionRevision,
			`{"flowType":"RefundFlow","flowId":"s","workQueuePermissions":["refund.manage"],"sessionSettings":{}}`, 0, http.StatusBadRequest},
		{"blank text", "/api/v2/agent-sessions/messages", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"text":"  "}`, 0, http.StatusBadRequest},
		{"array settings", "/api/v2/agent-sessions/settings", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"sessionSettings":[]}`, 0, http.StatusBadRequest},
		{"null settings", "/api/v2/agent-sessions/settings", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"sessionSettings":null}`, 0, http.StatusBadRequest},
		{"oversized settings", "/api/v2/agent-sessions/settings", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"sessionSettings":{"p":"` +
				strings.Repeat("x", 16*1024) + `"}}`, 0, http.StatusBadRequest},
		{"closed session", "/api/v2/agent-sessions/settings", testAgentSessionRevision,
			`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"sessionSettings":{}}`,
			dexpb.FlowStatus_FLOW_STATUS_COMPLETED, http.StatusConflict},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			client := &v2TestClient{flowStatus: testCase.flowStatus}
			mux := newAgentSessionTestMux(client)
			response := performAgentSessionRequest(mux, testCase.path, testCase.revision, testCase.body)
			if response.Code != testCase.status {
				t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
			}
			if len(client.rpcRequests) != 0 {
				t.Fatalf("RPC requests = %+v", client.rpcRequests)
			}
		})
	}
}

func TestAgentSessionRPCReportsAMissingWorker(t *testing.T) {
	client := &v2TestClient{}
	client.invokeRPCHandler = func(context.Context, *dexpb.InvokeRPCRequest) (*dexpb.InvokeRPCResponse, error) {
		return nil, status.Error(codes.Unavailable, "no Worker polls this Flow type")
	}
	mux := newAgentSessionTestMux(client)
	response := performAgentSessionRequest(mux, "/api/v2/agent-sessions/messages", testAgentSessionRevision,
		`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"text":"hi"}`)
	if response.Code == http.StatusOK || !strings.Contains(response.Body.String(), `"grpcCode":14`) {
		t.Fatalf("status = %d body=%q", response.Code, response.Body.String())
	}
}

func TestAgentSessionRoutesRefuseAFlowThatOnlyReusesSessionActionNames(t *testing.T) {
	client := &v2TestClient{summaryFlowType: "ImpostorFlow"}
	client.invokeRPCHandler = func(context.Context, *dexpb.InvokeRPCRequest) (*dexpb.InvokeRPCResponse, error) {
		return &dexpb.InvokeRPCResponse{Output: &dexpb.Value{Kind: &dexpb.Value_BoolValue{BoolValue: true}}}, nil
	}
	impostor := testAgentSessionDefinition()
	impostor.AgentSession = nil
	mux := http.NewServeMux()
	RegisterV2Handlers(mux, client, map[string]V2Definition{"ImpostorFlow": impostor})
	for path, body := range map[string]string{
		"/api/v2/agent-sessions/messages": `{"flowType":"ImpostorFlow","flowId":"s",` +
			`"workQueuePermissions":["agent.operate"],"text":"hi"}`,
		"/api/v2/agent-sessions/settings": `{"flowType":"ImpostorFlow","flowId":"s",` +
			`"workQueuePermissions":["agent.operate"],"sessionSettings":{}}`,
	} {
		response := performV2JSON(t, mux, http.MethodPost, path, body)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "not a Dex Agents session") {
			t.Fatalf("%s: status = %d body=%q", path, response.Code, response.Body.String())
		}
	}
	if len(client.startRequests) != 0 || len(client.rpcRequests) != 0 {
		t.Fatalf("StartFlow = %d, InvokeRPC = %d", len(client.startRequests), len(client.rpcRequests))
	}
}

func TestAgentSessionRoutesRefuseAnRPCTheSessionGraphDoesNotDeclare(t *testing.T) {
	client := &v2TestClient{summaryFlowType: "SupportAgent"}
	session := testAgentSessionDefinition()
	delete(session.AgentSession.RPCNames, "update_session_settings")
	mux := http.NewServeMux()
	RegisterV2Handlers(mux, client, map[string]V2Definition{"SupportAgent": session})
	response := performV2JSON(t, mux, http.MethodPost, "/api/v2/agent-sessions/settings",
		`{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":["agent.operate"],"sessionSettings":{}}`)
	if response.Code != http.StatusBadRequest || len(client.rpcRequests) != 0 {
		t.Fatalf("status = %d body=%q RPCs=%d", response.Code, response.Body.String(), len(client.rpcRequests))
	}
}

func TestAgentSessionRoutesCheckThePermissionWithoutADefinitionRevision(t *testing.T) {
	client := &v2TestClient{summaryFlowType: "SupportAgent"}
	mux := http.NewServeMux()
	RegisterV2Handlers(mux, client, map[string]V2Definition{"SupportAgent": testAgentSessionDefinition()})
	for path, body := range map[string]string{
		"/api/v2/agent-sessions/messages": `{"flowType":"SupportAgent","flowId":"s","workQueuePermissions":[],"text":"hi"}`,
		"/api/v2/agent-sessions/settings": `{"flowType":"SupportAgent","flowId":"s","sessionSettings":{}}`,
	} {
		response := performV2JSON(t, mux, http.MethodPost, path, body)
		if response.Code != http.StatusForbidden {
			t.Fatalf("%s: status = %d body=%q", path, response.Code, response.Body.String())
		}
	}
	if len(client.rpcRequests) != 0 {
		t.Fatalf("InvokeRPC requests = %+v", client.rpcRequests)
	}
}

func testAgentSessionDefinition() V2Definition {
	return V2Definition{
		Actions: []V2Action{{
			RPCName: "resolve_interrupt", Label: "Resolve interrupt", RequiredPermission: "agent.operate",
			Input: V2ActionInput{Kind: "object"},
		}, {
			RPCName: "steer_user_message", Label: "Steer turn", RequiredPermission: "agent.operate",
			Input: V2ActionInput{Kind: "object"},
		}},
		AgentSession: &V2AgentSession{
			RPCNames: map[string]bool{"send_user_message": true, "update_session_settings": true},
		},
	}
}

func newAgentSessionTestMux(client *v2TestClient) *http.ServeMux {
	client.summaryFlowType = "SupportAgent"
	mux := http.NewServeMux()
	RegisterDynamicV2Handlers(mux, client, func(context.Context) (V2DefinitionSnapshot, error) {
		return V2DefinitionSnapshot{
			Definitions: map[string]V2Definition{"SupportAgent": testAgentSessionDefinition(), "RefundFlow": testV2Definition()},
			Revision:    testAgentSessionRevision,
		}, nil
	}, V2HandlerConfig{WorkerHealthChecker: healthyV2WorkerHealthChecker})
	return mux
}

func performAgentSessionRequest(mux *http.ServeMux, path string, revision string, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set(V2DefinitionRevisionHeader, revision)
	response := httptest.NewRecorder()
	mux.ServeHTTP(response, request)
	return response
}
