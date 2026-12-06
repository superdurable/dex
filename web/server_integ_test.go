// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/dex/ptr"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	dexweb "github.com/superdurable/dex/web"
	"github.com/superdurable/dex/web/assets"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/timestamppb"
)

type flowService struct {
	dexpb.UnimplementedFlowServiceServer
	waitStarted        chan struct{}
	waitCanceled       chan struct{}
	waitDeadline       chan time.Time
	searchRequests     chan *dexpb.SearchFlowsRequest
	loadBlobsRequests  chan *dexpb.LoadBlobsRequest
	loadBlobsError     error
	streamRequests     chan *dexpb.ReadStreamRequest
	stopRequests       chan *dexpb.StopFlowRequest
	protocolVersion    uint32
	timeTravelRequests chan *dexpb.ResetFlowRequest
	publishRequests    chan *dexpb.PublishToChannelRequest
	setRequests        chan *dexpb.SetAttributesRequest
	configRequests     chan *dexpb.UpdateFlowConfigRequest
	summaryRequests    chan *dexpb.GetFlowSummaryRequest
}

func TestWebServerProtectsUnsafeAPIRequests(t *testing.T) {
	service := &flowService{stopRequests: make(chan *dexpb.StopFlowRequest, 1)}
	harness := newHarness(t, service)
	for _, scenario := range []struct {
		name        string
		contentType string
		origin      string
		fetchSite   string
		host        string
		statusCode  int
	}{
		{"cross-site simple POST", "text/plain", "https://attacker.example", "cross-site", "", http.StatusForbidden},
		{"simple POST without browser headers", "text/plain", "", "", "", http.StatusUnsupportedMediaType},
		{"missing content type", "", "", "", "", http.StatusUnsupportedMediaType},
		{"cross-site JSON", "application/json", "https://attacker.example", "", "", http.StatusForbidden},
		{"same-site is not same-origin", "application/json", "", "same-site", "", http.StatusForbidden},
		{"cross-site fetch with matching origin", "application/json", harness.http.URL, "cross-site", "", http.StatusForbidden},
		{"same-origin through TLS and Host-rewriting proxy", "application/json", "https://public.example", "same-origin", "internal:8802", http.StatusOK},
		{"TLS proxy without fetch metadata", "application/json", "https://public.example", "", "public.example", http.StatusOK},
		{"Host-rewriting proxy without fetch metadata", "application/json", "https://public.example", "", "internal:8802", http.StatusForbidden},
		{"direct navigation fetch metadata", "application/json", "", "none", "", http.StatusOK},
		{"null origin", "application/json", "null", "", "", http.StatusForbidden},
		{"same-origin browser", "application/json; charset=utf-8", harness.http.URL, "same-origin", "", http.StatusOK},
		{"origin without fetch metadata", "application/json", harness.http.URL, "", "", http.StatusOK},
		{"fetch metadata without origin", "application/json", "", "same-origin", "", http.StatusOK},
		{"non-browser JSON", "application/json", "", "", "", http.StatusOK},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			request, err := http.NewRequest(http.MethodPost, harness.http.URL+"/api/flows/stop",
				strings.NewReader(`{"flowId":"checkout-1","stopType":1}`))
			if err != nil {
				t.Fatal(err)
			}
			if scenario.host != "" {
				request.Host = scenario.host
			}
			request.Header.Set("Content-Type", scenario.contentType)
			request.Header.Set("Origin", scenario.origin)
			request.Header.Set("Sec-Fetch-Site", scenario.fetchSite)
			response, err := harness.http.Client().Do(request)
			if err != nil {
				t.Fatal(err)
			}
			body := readBody(t, response)
			if err := response.Body.Close(); err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != scenario.statusCode {
				t.Fatalf("status=%d body=%s", response.StatusCode, body)
			}
			if scenario.statusCode == http.StatusOK {
				select {
				case <-service.stopRequests:
				default:
					t.Fatal("same-origin stop did not reach FlowService")
				}
			} else if len(service.stopRequests) != 0 {
				t.Fatal("rejected request reached FlowService")
			}
		})
	}
	for _, route := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/api/v2/start"},
		{http.MethodPost, "/api/v2/agent-sessions/messages"},
		{http.MethodPost, "/api/v2/agent-sessions/settings"},
		{http.MethodPut, "/api/flows/attributes"},
		{http.MethodPut, "/api/flows/config/history"},
		{http.MethodPut, "/api/flows/config"},
		{http.MethodDelete, "/api/flows/channels/messages"},
	} {
		request, err := http.NewRequest(route.method, harness.http.URL+route.path, strings.NewReader(`{}`))
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("Content-Type", "application/json")
		request.Header.Set("Origin", "https://attacker.example")
		response, err := harness.http.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		if err := response.Body.Close(); err != nil {
			t.Fatal(err)
		}
		if response.StatusCode != http.StatusForbidden {
			t.Fatalf("%s: status=%d", route.path, response.StatusCode)
		}
	}
}

func TestWebServerWritesLiveFlowState(t *testing.T) {
	service := &flowService{
		publishRequests: make(chan *dexpb.PublishToChannelRequest, 1),
		setRequests:     make(chan *dexpb.SetAttributesRequest, 1),
	}
	harness := newHarness(t, service)

	publishResponse := postJSON(
		t,
		harness.http.URL+"/api/flows/channels/messages",
		`{"flowId":"checkout-1","runId":"run-1","channelName":"approvals","valueType":"json","value":{"approved":true,"count":3}}`,
	)
	publishBody := readBody(t, publishResponse)
	publishResponse.Body.Close()
	if publishResponse.StatusCode != http.StatusOK {
		t.Fatalf("publish status = %d body=%q", publishResponse.StatusCode, publishBody)
	}
	published := <-service.publishRequests
	if published.GetFlowId() != "checkout-1" || published.GetRunId() != "run-1" ||
		len(published.GetMessages()) != 1 || published.GetMessages()[0].GetChannelName() != "approvals" {
		t.Fatalf("unexpected publish request: %+v", published)
	}
	publishedObject := published.GetMessages()[0].GetValue().GetObjValue()
	if publishedObject.GetEncoding() != "json" ||
		string(publishedObject.GetPayload()) != `{"approved":true,"count":3}` {
		t.Fatalf("unexpected published value: %+v", published.GetMessages()[0].GetValue())
	}

	setResponse := sendJSON(
		t,
		http.MethodPut,
		harness.http.URL+"/api/flows/attributes",
		`{"flowId":"checkout-1","runId":"run-1","key":"retries","valueType":"int64","value":"9007199254740993"}`,
	)
	setBody := readBody(t, setResponse)
	setResponse.Body.Close()
	if setResponse.StatusCode != http.StatusOK {
		t.Fatalf("set status = %d body=%q", setResponse.StatusCode, setBody)
	}
	set := <-service.setRequests
	if set.GetFlowId() != "checkout-1" || set.GetRunId() != "run-1" || set.GetRequestId() == "" ||
		len(set.GetAttributes()) != 1 || set.GetAttributes()[0].GetKey() != "retries" ||
		set.GetAttributes()[0].GetValue().GetIntValue() != 9007199254740993 {
		t.Fatalf("unexpected set request: %+v", set)
	}

	for _, invalid := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodPost, "/api/flows/channels/messages", `{"flowId":"checkout-1","channelName":"approvals","valueType":"raw","value":"x"}`},
		{http.MethodPost, "/api/flows/channels/messages", `{"flowId":"checkout-1","valueType":"string","value":"x"}`},
		{http.MethodPut, "/api/flows/attributes", `{"flowId":"checkout-1","key":"retries","valueType":"bool","value":"yes"}`},
	} {
		response := sendJSON(t, invalid.method, harness.http.URL+invalid.path, invalid.body)
		body := readBody(t, response)
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s %s %s: status=%d body=%q", invalid.method, invalid.path, invalid.body, response.StatusCode, body)
		}
	}
}

func TestWebServerUpdatesOnlyEditedHistoryConfigFields(t *testing.T) {
	service := &flowService{
		configRequests:  make(chan *dexpb.UpdateFlowConfigRequest, 1),
		summaryRequests: make(chan *dexpb.GetFlowSummaryRequest, 1),
	}
	harness := newHarness(t, service)

	for _, scenario := range []struct {
		name                string
		body                string
		historyWindowEvents *int32
	}{
		{
			name:                "window only",
			body:                `{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":500}`,
			historyWindowEvents: ptr.Any(int32(500)),
		},
		{
			name:                "window with ignored delete flag",
			body:                `{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":20,"deleteExpiredHistoryObjects":true}`,
			historyWindowEvents: ptr.Any(int32(20)),
		},
		{
			name:                "whole history",
			body:                `{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":0}`,
			historyWindowEvents: ptr.Any(int32(0)),
		},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			response := sendJSON(t, http.MethodPut, harness.http.URL+"/api/flows/config/history", scenario.body)
			body := readBody(t, response)
			response.Body.Close()
			if response.StatusCode != http.StatusOK {
				t.Fatalf("status=%d body=%q", response.StatusCode, body)
			}
			update := <-service.configRequests
			if update.GetFlowId() != "checkout-1" || update.GetRunId() != "run-1" {
				t.Fatalf("unexpected run target: %+v", update)
			}
			// UpdateFlowConfig merges set fields, so every other field must stay unset.
			expected := &dexpb.FlowConfig{HistoryWindowEvents: scenario.historyWindowEvents}
			if !proto.Equal(update.GetFlowConfig(), expected) {
				t.Fatalf("flow config = %v, want only %v", update.GetFlowConfig(), expected)
			}
		})
	}

	for _, invalidBody := range []string{
		`{"runId":"run-1","historyWindowEvents":500}`,
		`{"flowId":"checkout-1","historyWindowEvents":500}`,
		`{"flowId":"checkout-1","runId":"run-1"}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":-5}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":2147483648}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":1.5}`,
		`{"flowId":"checkout-1","runId":"run-1","deleteExpiredHistoryObjects":"yes"}`,
		`{"runId":"run-1","deleteExpiredHistoryObjects":false}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":5,"deleteExpiredHistoryObjects":"yes"}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":5,"workerTarget":{}}`,
	} {
		response := sendJSON(t, http.MethodPut, harness.http.URL+"/api/flows/config/history", invalidBody)
		body := readBody(t, response)
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status=%d body=%q", invalidBody, response.StatusCode, body)
		}
	}
	if len(service.configRequests) != 0 || len(service.summaryRequests) != 0 {
		t.Fatal("rejected history config update reached FlowService")
	}

	// A delete-only update from an older page checks the run and changes nothing.
	deleteOnly := sendJSON(
		t,
		http.MethodPut,
		harness.http.URL+"/api/flows/config/history",
		`{"flowId":"checkout-1","runId":"run-1","deleteExpiredHistoryObjects":false}`,
	)
	deleteOnlyBody := readBody(t, deleteOnly)
	deleteOnly.Body.Close()
	if deleteOnly.StatusCode != http.StatusOK || !strings.Contains(deleteOnlyBody, `"updated":true`) {
		t.Fatalf("delete-only status=%d body=%q", deleteOnly.StatusCode, deleteOnlyBody)
	}
	checked := <-service.summaryRequests
	if checked.GetFlowId() != "checkout-1" || checked.GetRunId() != "run-1" {
		t.Fatalf("delete-only update checked %+v", checked)
	}
	if len(service.configRequests) != 0 {
		t.Fatal("a delete-only update reached UpdateFlowConfig")
	}
	missing := sendJSON(
		t,
		http.MethodPut,
		harness.http.URL+"/api/flows/config/history",
		`{"flowId":"missing-flow","runId":"run-1","deleteExpiredHistoryObjects":true}`,
	)
	missingBody := readBody(t, missing)
	missing.Body.Close()
	if missing.StatusCode != http.StatusNotFound {
		t.Fatalf("delete-only update of a missing run: status=%d body=%q", missing.StatusCode, missingBody)
	}

	rejected := sendJSON(
		t,
		http.MethodPut,
		harness.http.URL+"/api/flows/config/history",
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":100001}`,
	)
	var rejectedBody struct {
		Error    string `json:"error"`
		GRPCCode int32  `json:"grpcCode"`
	}
	decodeResponse(t, rejected, &rejectedBody)
	rejected.Body.Close()
	<-service.configRequests
	if rejected.StatusCode != http.StatusBadRequest ||
		rejectedBody.Error != "history window exceeds history.maxWindowEvents" ||
		rejectedBody.GRPCCode != int32(codes.InvalidArgument) {
		t.Fatalf("server rejection status=%d body=%+v", rejected.StatusCode, rejectedBody)
	}
}

func TestWebServerUpdatesOnlyEditedFlowConfigFields(t *testing.T) {
	service := &flowService{configRequests: make(chan *dexpb.UpdateFlowConfigRequest, 1)}
	harness := newHarness(t, service)

	for _, scenario := range []struct {
		name     string
		body     string
		expected *dexpb.FlowConfig
	}{
		{
			name:     "window",
			body:     `{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":500}`,
			expected: &dexpb.FlowConfig{HistoryWindowEvents: ptr.Any(int32(500))},
		},
		{
			name:     "whole history window",
			body:     `{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":0}`,
			expected: &dexpb.FlowConfig{HistoryWindowEvents: ptr.Any(int32(0))},
		},
		{
			name:     "step durability",
			body:     `{"flowId":"checkout-1","runId":"run-1","stepDurability":2}`,
			expected: &dexpb.FlowConfig{StepDurability: ptr.Any(dexpb.StepDurability_STEP_DURABILITY_ASYNC)},
		},
		{
			name: "active step search mode",
			body: `{"flowId":"checkout-1","runId":"run-1","activeStepSearchMode":3}`,
			expected: &dexpb.FlowConfig{
				ActiveStepSearchMode: ptr.Any(dexpb.ActiveStepSearchMode_ACTIVE_STEP_SEARCH_MODE_DISABLED),
			},
		},
		{
			name:     "attribute stores",
			body:     `{"flowId":"checkout-1","runId":"run-1","attributeStoreNames":["primary"]}`,
			expected: &dexpb.FlowConfig{AttributeStoreNames: &dexpb.AttributeStoreNames{Names: []string{"primary"}}},
		},
		{
			name:     "attribute stores off",
			body:     `{"flowId":"checkout-1","runId":"run-1","attributeStoreNames":[]}`,
			expected: &dexpb.FlowConfig{AttributeStoreNames: &dexpb.AttributeStoreNames{}},
		},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			response := sendJSON(t, http.MethodPut, harness.http.URL+"/api/flows/config", scenario.body)
			body := readBody(t, response)
			response.Body.Close()
			if response.StatusCode != http.StatusOK {
				t.Fatalf("status=%d body=%q", response.StatusCode, body)
			}
			update := <-service.configRequests
			if update.GetFlowId() != "checkout-1" || update.GetRunId() != "run-1" {
				t.Fatalf("unexpected run target: %+v", update)
			}
			// UpdateFlowConfig merges set fields, so every other field must stay unset.
			if !proto.Equal(update.GetFlowConfig(), scenario.expected) {
				t.Fatalf("flow config = %v, want only %v", update.GetFlowConfig(), scenario.expected)
			}
		})
	}

	for _, invalidBody := range []string{
		`{"runId":"run-1","stepDurability":1}`,
		`{"flowId":"checkout-1","runId":"run-1"}`,
		`{"flowId":"checkout-1","runId":"run-1","historyWindowEvents":-1}`,
		`{"flowId":"checkout-1","runId":"run-1","stepDurability":0}`,
		`{"flowId":"checkout-1","runId":"run-1","stepDurability":3}`,
		`{"flowId":"checkout-1","runId":"run-1","activeStepSearchMode":4}`,
		`{"flowId":"checkout-1","runId":"run-1","attributeStoreNames":[""]}`,
		`{"flowId":"checkout-1","runId":"run-1","offloadHistory":false}`,
		`{"flowId":"checkout-1","runId":"run-1","workerTarget":{}}`,
	} {
		response := sendJSON(t, http.MethodPut, harness.http.URL+"/api/flows/config", invalidBody)
		body := readBody(t, response)
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: status=%d body=%q", invalidBody, response.StatusCode, body)
		}
	}
	if len(service.configRequests) != 0 {
		t.Fatal("rejected Flow config update reached FlowService")
	}
}

func TestWebServerTimeTravelsToStepMethod(t *testing.T) {
	service := &flowService{timeTravelRequests: make(chan *dexpb.ResetFlowRequest, 1)}
	harness := newHarness(t, service)
	response := postJSON(
		t,
		harness.http.URL+"/api/flows/time-travel",
		`{"flowId":"checkout-1","runId":"run-1","timeTravelType":4,"stepExecutionId":"ChargeOrder-2","stepMethod":2,"reason":"retry fixed code"}`,
	)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("time travel status = %d body=%q", response.StatusCode, readBody(t, response))
	}
	request := <-service.timeTravelRequests
	if request.GetFlowId() != "checkout-1" || request.GetRunId() != "run-1" {
		t.Fatalf("unexpected execution: %+v", request)
	}
	if request.GetResetType() != dexpb.FlowResetType_FLOW_RESET_TYPE_STEP_EXECUTION_ID ||
		request.GetStepExecutionId() != "ChargeOrder-2" ||
		request.GetStepMethod() != dexpb.FlowResetStepMethod_FLOW_RESET_STEP_METHOD_EXECUTE {
		t.Fatalf("unexpected time travel point: %+v", request)
	}
	if request.GetSkipWritesReapply() {
		t.Fatalf("a request without skipWritesReapply skipped write reapply: %+v", request)
	}
}

func TestWebServerTimeTravelSkipsWritesReapply(t *testing.T) {
	service := &flowService{timeTravelRequests: make(chan *dexpb.ResetFlowRequest, 1)}
	harness := newHarness(t, service)
	response := postJSON(
		t,
		harness.http.URL+"/api/flows/time-travel",
		`{"flowId":"checkout-1","runId":"run-1","timeTravelType":1,"skipWritesReapply":true,"reason":"wait for a new approval"}`,
	)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("time travel status = %d body=%q", response.StatusCode, readBody(t, response))
	}
	request := <-service.timeTravelRequests
	if !request.GetSkipWritesReapply() {
		t.Fatalf("skipWritesReapply did not reach ResetFlow: %+v", request)
	}
}

func TestWebServerBridgesDexAndServesSPA(t *testing.T) {
	harness := newHarness(t, &flowService{})

	searchResponse := postJSON(t, harness.http.URL+"/api/flows/search", `{"pageSize":10}`)
	defer searchResponse.Body.Close()
	if searchResponse.StatusCode != http.StatusOK {
		t.Fatalf("search status = %d", searchResponse.StatusCode)
	}
	var searchResult struct {
		Flows []struct {
			FlowID   string `json:"flowId"`
			FlowType string `json:"flowType"`
		} `json:"flows"`
	}
	decodeResponse(t, searchResponse, &searchResult)
	if len(searchResult.Flows) != 1 || searchResult.Flows[0].FlowID != "checkout-1" {
		t.Fatalf("unexpected search result: %+v", searchResult)
	}

	definitionResponse := get(t, harness.http.URL+"/api/flow-definitions")
	defer definitionResponse.Body.Close()
	var definitionCatalog struct {
		Configured  bool              `json:"configured"`
		Definitions []json.RawMessage `json:"definitions"`
	}
	decodeResponse(t, definitionResponse, &definitionCatalog)
	// The FlowService is a definition source even without a directory; this server stores none.
	if !definitionCatalog.Configured || len(definitionCatalog.Definitions) != 0 {
		t.Fatalf("unexpected Flow definitions without a directory: %+v", definitionCatalog)
	}

	for _, path := range []string{"/", "/v1/rendering", "/v1/flows/checkout-1/run-1", "/v2"} {
		response := get(t, harness.http.URL+path)
		body := readBody(t, response)
		response.Body.Close()
		if response.StatusCode != http.StatusOK || !strings.Contains(body, `<div id="root"></div>`) {
			t.Fatalf("SPA %s: status=%d body=%q", path, response.StatusCode, body)
		}
	}

	missingAPI := get(t, harness.http.URL+"/api/unknown")
	missingBody := readBody(t, missingAPI)
	missingAPI.Body.Close()
	if missingAPI.StatusCode != http.StatusNotFound || !strings.Contains(missingBody, "API route not found") {
		t.Fatalf("unknown API: status=%d body=%q", missingAPI.StatusCode, missingBody)
	}
}

func TestWebServerLoadsFlowDefinitionsAtStartup(t *testing.T) {
	directory := t.TempDir()
	nestedDirectory := filepath.Join(directory, "nested")
	if err := os.MkdirAll(nestedDirectory, 0o755); err != nil {
		t.Fatal(err)
	}
	definitions := map[string]string{
		"orders.flow.json":     `{"schemaVersion":"1.0","valid":true,"source":{"language":"go","path":"orders.go"},"flow":{"name":"Orders"},"nodes":[],"edges":[],"diagnostics":[]}`,
		"nested/billing.json":  `{"schemaVersion":"1.0","valid":false,"source":{"language":"python","path":"billing.py"},"flow":{"name":"Billing"},"nodes":[],"edges":[],"diagnostics":[{"severity":"error","code":"unknown","message":"dynamic"}]}`,
		"nested/multiple.json": `{"schemaVersion":"1.0","valid":false,"source":{"language":"go","path":"flows.go"},"flow":{"name":""},"nodes":[],"edges":[],"diagnostics":[{"severity":"error","code":"multiple_flows","message":"source must define exactly one Flow"}]}`,
	}
	for name, contents := range definitions {
		if err := os.WriteFile(filepath.Join(directory, filepath.FromSlash(name)), []byte(contents), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	harness := newHarnessWithConfig(t, &flowService{}, &dexweb.Config{
		BindAddress:            "127.0.0.1",
		Port:                   dexweb.DefaultPort,
		FlowRenderingDirectory: directory,
	})

	response := get(t, harness.http.URL+"/api/flow-definitions")
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("Flow definitions status = %d body=%q", response.StatusCode, readBody(t, response))
	}
	var catalog struct {
		Configured  bool   `json:"configured"`
		Directory   string `json:"directory"`
		Definitions []struct {
			ID       string          `json:"id"`
			FlowName string          `json:"flowName"`
			Valid    bool            `json:"valid"`
			Graph    json.RawMessage `json:"graph"`
		} `json:"definitions"`
	}
	decodeResponse(t, response, &catalog)
	if !catalog.Configured || catalog.Directory != directory {
		t.Fatalf("unexpected Flow definition catalog: %+v", catalog)
	}
	if len(catalog.Definitions) != 3 || catalog.Definitions[0].ID != "nested/billing.json" || catalog.Definitions[1].ID != "nested/multiple.json" || catalog.Definitions[2].ID != "orders.flow.json" {
		t.Fatalf("unexpected Flow definitions: %+v", catalog.Definitions)
	}
	// The listing carries metadata only; a page reads one Flow type's graph from its own route.
	if catalog.Definitions[0].FlowName != "Billing" || catalog.Definitions[0].Valid || len(catalog.Definitions[0].Graph) != 0 {
		t.Fatalf("unexpected Billing definition: %+v", catalog.Definitions[0])
	}
	if catalog.Definitions[1].FlowName != "nested/multiple" || catalog.Definitions[1].Valid {
		t.Fatalf("unexpected multiple-Flow definition: %+v", catalog.Definitions[1])
	}

	billingResponse := get(t, harness.http.URL+"/api/flow-definitions/by-type?flowType=Billing")
	defer billingResponse.Body.Close()
	var billing struct {
		DefinitionRevision string `json:"definitionRevision"`
		Definitions        []struct {
			ID     string          `json:"id"`
			Source string          `json:"source"`
			Graph  json.RawMessage `json:"graph"`
		} `json:"definitions"`
	}
	decodeResponse(t, billingResponse, &billing)
	if billingResponse.StatusCode != http.StatusOK || len(billing.Definitions) != 1 ||
		billing.Definitions[0].ID != "nested/billing.json" || billing.Definitions[0].Source != "directory" ||
		len(billing.Definitions[0].Graph) == 0 || billing.DefinitionRevision == "" {
		t.Fatalf("Billing definitions = %d %+v", billingResponse.StatusCode, billing)
	}
}

func TestWebServerMapsGRPCErrors(t *testing.T) {
	harness := newHarness(t, &flowService{})
	response := get(t, harness.http.URL+"/api/flows/summary?flowId=invalid")
	defer response.Body.Close()
	if response.StatusCode != http.StatusBadRequest {
		t.Fatalf("summary status = %d", response.StatusCode)
	}
	var result struct {
		Error    string `json:"error"`
		GRPCCode int32  `json:"grpcCode"`
	}
	decodeResponse(t, response, &result)
	if result.Error != "invalid flow" || result.GRPCCode != int32(codes.InvalidArgument) {
		t.Fatalf("unexpected error response: %+v", result)
	}

	missing := get(
		t,
		harness.http.URL+"/api/flows/summary?flowId=missing-flow&runId=missing-run",
	)
	defer missing.Body.Close()
	if missing.StatusCode != http.StatusNotFound {
		t.Fatalf("missing summary status = %d", missing.StatusCode)
	}
	decodeResponse(t, missing, &result)
	if result.Error != `Flow run is not found for flow ID "missing-flow" and run ID "missing-run"` {
		t.Fatalf("missing summary error = %q", result.Error)
	}
	if result.GRPCCode != int32(codes.NotFound) {
		t.Fatalf("missing summary gRPC code = %d", result.GRPCCode)
	}
}

func TestWebServerReadsStream(t *testing.T) {
	service := &flowService{streamRequests: make(chan *dexpb.ReadStreamRequest, 2)}
	harness := newHarness(t, service)

	response := get(
		t,
		harness.http.URL+"/api/flows/stream?flowId=checkout-1&flowType=CheckoutFlow&streamName=thinking&resumeToken=previous-token",
	)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("read stream status = %d body=%q", response.StatusCode, readBody(t, response))
	}
	var result struct {
		Value       string `json:"value"`
		ResumeToken string `json:"resumeToken"`
		CreatedTime string `json:"createdTime"`
		Source      string `json:"source"`
	}
	decodeResponse(t, response, &result)
	if result.Value != "reasoning token" ||
		result.ResumeToken != "next-token" ||
		result.CreatedTime != "2026-08-27T12:34:56Z" ||
		result.Source != "#Step-1" {
		t.Fatalf("unexpected Stream message: %+v", result)
	}
	streamRequest := <-service.streamRequests
	if streamRequest.GetFlowId() != "checkout-1" ||
		streamRequest.GetFlowType() != "CheckoutFlow" ||
		streamRequest.GetStreamName() != "thinking" ||
		streamRequest.GetResumeToken() != "previous-token" ||
		streamRequest.GetWaitTimeSeconds() != 0 {
		t.Fatalf("unexpected ReadStream request: %+v", streamRequest)
	}

	timeoutResponse := get(
		t,
		harness.http.URL+"/api/flows/stream?flowId=checkout-1&flowType=CheckoutFlow&streamName=timeout",
	)
	defer timeoutResponse.Body.Close()
	if timeoutResponse.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("stream timeout status = %d body=%q", timeoutResponse.StatusCode, readBody(t, timeoutResponse))
	}

	missingInput := get(t, harness.http.URL+"/api/flows/stream?flowId=checkout-1&flowType=CheckoutFlow")
	defer missingInput.Body.Close()
	if missingInput.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing Stream name status = %d", missingInput.StatusCode)
	}
}

func TestWebServerForwardsSearchQueries(t *testing.T) {
	service := &flowService{
		searchRequests: make(chan *dexpb.SearchFlowsRequest, 2),
	}
	harness := newHarness(t, service)

	testCases := []struct {
		name      string
		body      string
		wantQuery string
	}{
		{
			name:      "empty query",
			body:      `{"pageSize":10}`,
			wantQuery: "",
		},
		{
			name:      "user query",
			body:      `{"query":"ExecutionStatus = \"Running\"","pageSize":10}`,
			wantQuery: `ExecutionStatus = "Running"`,
		},
		{
			name:      "paginated query",
			body:      `{"query":"FlowType = 'CheckoutFlow' OR FlowType = 'RefundFlow'","pageSize":1,"nextPageToken":"next"}`,
			wantQuery: `FlowType = 'CheckoutFlow' OR FlowType = 'RefundFlow'`,
		},
	}

	for _, testCase := range testCases {
		t.Run(testCase.name, func(t *testing.T) {
			response := postJSON(t, harness.http.URL+"/api/flows/search", testCase.body)
			defer response.Body.Close()
			if response.StatusCode != http.StatusOK {
				t.Fatalf("search status = %d", response.StatusCode)
			}
			request := <-service.searchRequests
			if testCase.name == "paginated query" && request.GetNextPageToken() != "next" {
				t.Fatal("page token was not forwarded")
			}
			if request.GetQuery() != testCase.wantQuery {
				t.Fatalf("query = %q, want %q", request.GetQuery(), testCase.wantQuery)
			}
		})
	}
}

func TestWebServerLoadsBlobs(t *testing.T) {
	service := &flowService{
		loadBlobsRequests: make(chan *dexpb.LoadBlobsRequest, 1),
	}
	harness := newHarness(t, service)

	blobResponse := postJSON(t, harness.http.URL+"/api/blobs/load", `{
        "flowId": "flow-1",
        "values": [
          {"id":"string-id","kind":"string"},
          {"id":"object-id","kind":"object"},
          {"id":"string-id","kind":"string"}
        ]
      }`)
	defer blobResponse.Body.Close()
	if blobResponse.StatusCode != http.StatusOK {
		t.Fatalf("blob status = %d", blobResponse.StatusCode)
	}
	var blobResult struct {
		Values map[string]interface{} `json:"values"`
	}
	decodeResponse(t, blobResponse, &blobResult)
	if blobResult.Values["string:string-id"] != "loaded string" {
		t.Fatalf("unexpected string blob: %+v", blobResult.Values)
	}
	object, ok := blobResult.Values["object:object-id"].(map[string]interface{})
	if !ok || object["answer"] != float64(42) {
		t.Fatalf("unexpected object blob: %+v", blobResult.Values)
	}
	loadRequest := <-service.loadBlobsRequests
	if len(loadRequest.GetEntries()) != 2 ||
		loadRequest.GetEntries()[0].GetFlowId() != "flow-1" ||
		loadRequest.GetEntries()[0].GetBlobValue().GetInternalBlobIdForStringValue() != "string-id" ||
		loadRequest.GetEntries()[1].GetFlowId() != "flow-1" ||
		loadRequest.GetEntries()[1].GetBlobValue().GetInternalBlobIdForObjValue() != "object-id" {
		t.Fatalf("unexpected LoadBlobs request: %+v", loadRequest)
	}

	errorHarness := newHarness(t, &flowService{
		loadBlobsError: status.Error(codes.Unavailable, "blob store offline"),
	})
	errorResponse := postJSON(
		t,
		errorHarness.http.URL+"/api/blobs/load",
		`{"flowId":"flow-1","values":[{"id":"string-id","kind":"string"}]}`,
	)
	defer errorResponse.Body.Close()
	if errorResponse.StatusCode != http.StatusBadGateway {
		t.Fatalf("blob error status = %d", errorResponse.StatusCode)
	}
	var mappedError struct {
		Error    string `json:"error"`
		GRPCCode int32  `json:"grpcCode"`
	}
	decodeResponse(t, errorResponse, &mappedError)
	if mappedError.Error != "Value blob unavailable" || mappedError.GRPCCode != int32(codes.Unavailable) {
		t.Fatalf("unexpected blob error response: %+v", mappedError)
	}
}

func TestWaitRequestPropagatesCancellation(t *testing.T) {
	service := &flowService{
		waitStarted:  make(chan struct{}),
		waitCanceled: make(chan struct{}),
	}
	harness := newHarness(t, service)
	requestCtx, cancel := context.WithCancel(context.Background())
	request, err := http.NewRequestWithContext(
		requestCtx,
		http.MethodGet,
		harness.http.URL+"/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1",
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	requestFinished := make(chan error, 1)
	go func() {
		response, requestErr := http.DefaultClient.Do(request)
		if response != nil {
			if closeErr := response.Body.Close(); closeErr != nil {
				requestErr = errors.Join(requestErr, closeErr)
			}
		}
		requestFinished <- requestErr
	}()
	select {
	case <-service.waitStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("gRPC wait did not start")
	}
	cancel()
	select {
	case <-service.waitCanceled:
	case <-time.After(5 * time.Second):
		t.Fatal("gRPC wait context was not canceled")
	}
	select {
	case requestErr := <-requestFinished:
		if requestErr == nil {
			t.Fatal("canceled HTTP request unexpectedly succeeded")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled HTTP request did not return")
	}
}

func TestWaitRequestUsesApplicationDeadline(t *testing.T) {
	service := &flowService{waitDeadline: make(chan time.Time, 1)}
	harness := newHarness(t, service)
	requestStartedAt := time.Now()
	response := get(
		t,
		harness.http.URL+"/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1",
	)
	defer response.Body.Close()
	if response.StatusCode != http.StatusRequestTimeout {
		t.Fatalf("wait status = %d body=%q", response.StatusCode, readBody(t, response))
	}
	deadline := <-service.waitDeadline
	requestTimeout := deadline.Sub(requestStartedAt)
	if requestTimeout < 45*time.Second || requestTimeout > 55*time.Second {
		t.Fatalf("wait request timeout = %s, want approximately 50s", requestTimeout)
	}
	var mappedError struct {
		Error    string `json:"error"`
		GRPCCode int32  `json:"grpcCode"`
	}
	decodeResponse(t, response, &mappedError)
	if mappedError.GRPCCode != int32(codes.DeadlineExceeded) {
		t.Fatalf("unexpected wait error response: %+v", mappedError)
	}
}

func TestWebServerStopsFlow(t *testing.T) {
	service := &flowService{
		stopRequests: make(chan *dexpb.StopFlowRequest, 1),
	}
	harness := newHarness(t, service)

	response := postJSON(t, harness.http.URL+"/api/flows/stop", `{
		"flowId":"checkout-1",
		"runId":"run-1",
		"stopType":3,
		"reason":"operator fail"
	}`)
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("stop status = %d", response.StatusCode)
	}
	stopRequest := <-service.stopRequests
	if stopRequest.GetFlowId() != "checkout-1" ||
		stopRequest.GetRunId() != "run-1" ||
		stopRequest.GetStopType() != dexpb.StopType_STOP_TYPE_FAIL ||
		stopRequest.GetReason() != "operator fail" {
		t.Fatalf("unexpected StopFlow request: %+v", stopRequest)
	}

	missingReason := postJSON(t, harness.http.URL+"/api/flows/stop", `{
		"flowId":"checkout-1",
		"runId":"run-1",
		"stopType":2,
		"reason":" "
	}`)
	defer missingReason.Body.Close()
	if missingReason.StatusCode != http.StatusBadRequest {
		t.Fatalf("missing reason status = %d", missingReason.StatusCode)
	}
}

func TestWebServerCompletesFlowWithStopOutput(t *testing.T) {
	service := &flowService{
		stopRequests:    make(chan *dexpb.StopFlowRequest, 2),
		protocolVersion: 7,
	}
	harness := newHarness(t, service)

	graceful := postJSON(t, harness.http.URL+"/api/flows/stop", `{
		"flowId":"checkout-1",
		"runId":"run-1",
		"stopType":4,
		"output":"{\"summary\":\"done\",\"count\":9007199254740993}"
	}`)
	defer graceful.Body.Close()
	if graceful.StatusCode != http.StatusOK {
		t.Fatalf("graceful complete status = %d", graceful.StatusCode)
	}
	gracefulRequest := <-service.stopRequests
	if gracefulRequest.GetStopType() != dexpb.StopType_STOP_TYPE_GRACEFUL_COMPLETE ||
		gracefulRequest.GetOutput().GetObjValue().GetEncoding() != "json" ||
		string(gracefulRequest.GetOutput().GetObjValue().GetPayload()) != `{"count":9007199254740993,"summary":"done"}` {
		t.Fatalf("unexpected graceful complete request: %+v", gracefulRequest)
	}

	force := postJSON(t, harness.http.URL+"/api/flows/stop", `{
		"flowId":"checkout-1",
		"stopType":5,
		"output":"\"closed by operator\""
	}`)
	defer force.Body.Close()
	if force.StatusCode != http.StatusOK {
		t.Fatalf("force complete status = %d", force.StatusCode)
	}
	forceRequest := <-service.stopRequests
	if forceRequest.GetStopType() != dexpb.StopType_STOP_TYPE_FORCE_COMPLETE ||
		forceRequest.GetOutput().GetStringValue() != "closed by operator" {
		t.Fatalf("unexpected force complete request: %+v", forceRequest)
	}

	for _, scenario := range []struct {
		name string
		body string
	}{
		{"output with cancel", `{"flowId":"checkout-1","stopType":1,"output":"\"done\""}`},
		{"invalid output JSON", `{"flowId":"checkout-1","stopType":4,"output":"{"}`},
		{"unknown stop type", `{"flowId":"checkout-1","stopType":6}`},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			response := postJSON(t, harness.http.URL+"/api/flows/stop", scenario.body)
			defer response.Body.Close()
			if response.StatusCode != http.StatusBadRequest {
				t.Fatalf("status = %d", response.StatusCode)
			}
		})
	}
}

func TestWebServerRejectsCompleteStopsBeforeProtocol7(t *testing.T) {
	service := &flowService{
		stopRequests:    make(chan *dexpb.StopFlowRequest, 2),
		protocolVersion: 6,
	}
	harness := newHarness(t, service)
	for _, body := range []string{
		`{"flowId":"checkout-1","stopType":4}`,
		`{"flowId":"checkout-1","stopType":5}`,
	} {
		response := postJSON(t, harness.http.URL+"/api/flows/stop", body)
		var result struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		decodeResponse(t, response, &result)
		response.Body.Close()
		if response.StatusCode != http.StatusBadRequest || result.Code != "SERVER_PROTOCOL_UNSUPPORTED" ||
			!strings.Contains(result.Error, "requires protocol 7 (server-zd 0.1.34 or later)") {
			t.Fatalf("%s: status = %d, response = %+v", body, response.StatusCode, result)
		}
	}
	if len(service.stopRequests) != 0 {
		t.Fatal("a complete stop reached a protocol 6 server")
	}
}

func (s *flowService) SearchFlows(
	_ context.Context,
	request *dexpb.SearchFlowsRequest,
) (*dexpb.SearchFlowsResponse, error) {
	if s.searchRequests != nil {
		s.searchRequests <- request
	}
	return &dexpb.SearchFlowsResponse{
		FlowRuns: []*dexpb.SearchFlowsResponseEntry{{
			FlowId:   "checkout-1",
			RunId:    "run-1",
			FlowType: "checkout",
		}},
	}, nil
}

func (s *flowService) GetFlowSummary(
	_ context.Context,
	request *dexpb.GetFlowSummaryRequest,
) (*dexpb.GetFlowSummaryResponse, error) {
	if request.GetFlowId() == "missing-flow" {
		return nil, status.Errorf(
			codes.NotFound,
			`workflow execution not found for workflow ID %q and run ID %q`,
			request.GetFlowId(),
			request.GetRunId(),
		)
	}
	if s.summaryRequests != nil {
		s.summaryRequests <- request
		return &dexpb.GetFlowSummaryResponse{
			FlowRunId: &dexpb.FlowRunID{FlowId: request.GetFlowId(), RunId: request.GetRunId()},
		}, nil
	}
	return nil, status.Error(codes.InvalidArgument, "invalid flow")
}

func (s *flowService) ReadStream(
	_ context.Context,
	request *dexpb.ReadStreamRequest,
) (*dexpb.ReadStreamResponse, error) {
	if s.streamRequests != nil {
		s.streamRequests <- request
	}
	if request.GetStreamName() == "timeout" {
		return nil, status.Error(codes.DeadlineExceeded, "stream read timed out")
	}
	return &dexpb.ReadStreamResponse{Message: &dexpb.StreamMessage{
		Value:       &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: "reasoning token"}},
		ResumeToken: "next-token",
		CreatedTime: timestamppb.New(time.Date(2026, time.August, 27, 12, 34, 56, 0, time.UTC)),
		Source:      "#Step-1",
	}}, nil
}

func (s *flowService) LoadBlobs(
	_ context.Context,
	request *dexpb.LoadBlobsRequest,
) (*dexpb.LoadBlobsResponse, error) {
	if s.loadBlobsError != nil {
		return nil, s.loadBlobsError
	}
	s.loadBlobsRequests <- request
	return &dexpb.LoadBlobsResponse{Values: map[string]*dexpb.Value{
		"string-id": {Kind: &dexpb.Value_StringValue{StringValue: "loaded string"}},
		"object-id": {Kind: &dexpb.Value_ObjValue{ObjValue: &dexpb.EncodedObject{
			Encoding: "json",
			Payload:  []byte(`{"answer":42}`),
		}}},
	}}, nil
}

func (s *flowService) WaitForHistoryEvent(
	ctx context.Context,
	request *dexpb.WaitForHistoryEventRequest,
) (*dexpb.WaitForHistoryEventResponse, error) {
	if s.waitDeadline != nil {
		deadline, hasDeadline := ctx.Deadline()
		if !hasDeadline {
			return nil, status.Error(codes.Internal, "history wait has no deadline")
		}
		s.waitDeadline <- deadline
		return nil, status.Error(codes.DeadlineExceeded, "history wait timed out")
	}
	close(s.waitStarted)
	<-ctx.Done()
	close(s.waitCanceled)
	return nil, ctx.Err()
}

func (s *flowService) GetServerInfo(_ context.Context, _ *emptypb.Empty) (*dexpb.ServerInfo, error) {
	if s.protocolVersion == 0 {
		return nil, status.Error(codes.Unimplemented, "GetServerInfo is not supported")
	}
	return &dexpb.ServerInfo{CurrentProtocolVersion: s.protocolVersion}, nil
}

func (s *flowService) StopFlow(
	_ context.Context,
	request *dexpb.StopFlowRequest,
) (*emptypb.Empty, error) {
	s.stopRequests <- request
	return &emptypb.Empty{}, nil
}

func (s *flowService) PublishToChannel(
	_ context.Context,
	request *dexpb.PublishToChannelRequest,
) (*emptypb.Empty, error) {
	s.publishRequests <- request
	return &emptypb.Empty{}, nil
}

func (s *flowService) SetAttributes(
	_ context.Context,
	request *dexpb.SetAttributesRequest,
) (*emptypb.Empty, error) {
	s.setRequests <- request
	return &emptypb.Empty{}, nil
}

func (s *flowService) UpdateFlowConfig(
	_ context.Context,
	request *dexpb.UpdateFlowConfigRequest,
) (*emptypb.Empty, error) {
	s.configRequests <- request
	if request.GetFlowConfig().GetHistoryWindowEvents() > 100000 {
		return nil, status.Error(codes.InvalidArgument, "history window exceeds history.maxWindowEvents")
	}
	return &emptypb.Empty{}, nil
}

func (s *flowService) ResetFlow(
	_ context.Context,
	request *dexpb.ResetFlowRequest,
) (*dexpb.ResetFlowResponse, error) {
	s.timeTravelRequests <- request
	return &dexpb.ResetFlowResponse{RunId: "run-2"}, nil
}

type harness struct {
	http *httptest.Server
}

func newHarness(t *testing.T, service dexpb.FlowServiceServer) *harness {
	t.Helper()
	return newHarnessWithConfig(t, service, &dexweb.Config{
		BindAddress: "127.0.0.1",
		Port:        dexweb.DefaultPort,
	})
}

func newHarnessWithConfig(t *testing.T, service dexpb.FlowServiceServer, cfg *dexweb.Config) *harness {
	t.Helper()
	grpcListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	grpcServer := grpc.NewServer()
	dexpb.RegisterFlowServiceServer(grpcServer, service)
	serveErrors := make(chan error, 1)
	go func() {
		serveErrors <- grpcServer.Serve(grpcListener)
	}()
	connection, err := grpc.NewClient(
		grpcListener.Addr().String(),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	if err != nil {
		grpcServer.Stop()
		t.Fatal(err)
	}
	webServer, err := dexweb.NewServer(
		cfg,
		dexpb.NewFlowServiceClient(connection),
		assets.Files,
	)
	if err != nil {
		if closeErr := connection.Close(); closeErr != nil {
			t.Errorf("close gRPC connection: %v", closeErr)
		}
		grpcServer.Stop()
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(webServer.Handler())
	t.Cleanup(func() {
		httpServer.Close()
		if err := connection.Close(); err != nil {
			t.Errorf("close gRPC connection: %v", err)
		}
		grpcServer.Stop()
		if err := <-serveErrors; err != nil && !errors.Is(err, grpc.ErrServerStopped) {
			t.Errorf("gRPC server: %v", err)
		}
	})
	return &harness{http: httpServer}
}

func postJSON(t *testing.T, url string, body string) *http.Response {
	t.Helper()
	response, err := http.Post(url, "application/json", bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func sendJSON(t *testing.T, method string, url string, body string) *http.Response {
	t.Helper()
	request, err := http.NewRequest(method, url, bytes.NewBufferString(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func get(t *testing.T, url string) *http.Response {
	t.Helper()
	response, err := http.Get(url)
	if err != nil {
		t.Fatal(err)
	}
	return response
}

func decodeResponse(t *testing.T, response *http.Response, value interface{}) {
	t.Helper()
	if err := json.NewDecoder(response.Body).Decode(value); err != nil {
		t.Fatal(err)
	}
}

func readBody(t *testing.T, response *http.Response) string {
	t.Helper()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return string(body)
}
