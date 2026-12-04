// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web_test

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	dexweb "github.com/superdurable/dex/web"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

type readinessFlowService struct {
	dexpb.UnimplementedFlowServiceServer
	serverEngine              dexpb.ServerEngine
	isServerInfoUnimplemented bool
	searchErr                 error
	healthCheckErr            error
}

func (s *readinessFlowService) GetServerInfo(context.Context, *emptypb.Empty) (*dexpb.ServerInfo, error) {
	if s.isServerInfoUnimplemented {
		return nil, status.Error(codes.Unimplemented, "unknown method GetServerInfo")
	}
	return &dexpb.ServerInfo{ServerEngine: s.serverEngine}, nil
}

func (s *readinessFlowService) SearchFlows(
	context.Context,
	*dexpb.SearchFlowsRequest,
) (*dexpb.SearchFlowsResponse, error) {
	if s.searchErr != nil {
		return nil, s.searchErr
	}
	return &dexpb.SearchFlowsResponse{}, nil
}

func (s *readinessFlowService) HealthCheck(context.Context, *emptypb.Empty) (*dexpb.HealthInfo, error) {
	if s.healthCheckErr != nil {
		return nil, s.healthCheckErr
	}
	return &dexpb.HealthInfo{Condition: "OK"}, nil
}

type readinessFlowServiceWithBrokenDefinitions struct {
	readinessFlowService
	listCalls atomic.Int32
	getCalls  atomic.Int32
}

func (s *readinessFlowServiceWithBrokenDefinitions) ListFlowDefinitions(
	context.Context,
	*dexpb.ListFlowDefinitionsRequest,
) (*dexpb.ListFlowDefinitionsResponse, error) {
	s.listCalls.Add(1)
	return nil, status.Error(codes.Unavailable, "cannot list uploaded definitions")
}

func (s *readinessFlowServiceWithBrokenDefinitions) GetFlowDefinitions(
	context.Context,
	*dexpb.GetFlowDefinitionsRequest,
) (*dexpb.GetFlowDefinitionsResponse, error) {
	s.getCalls.Add(1)
	return nil, status.Error(codes.Unavailable, "cannot read uploaded definitions")
}

func TestWebServerReadinessSkipsUploadedDefinitions(t *testing.T) {
	service := &readinessFlowServiceWithBrokenDefinitions{}
	directory := t.TempDir()
	definition := `{"schemaVersion":"1.0","valid":true,"source":{"language":"go"},"nodes":[],"edges":[],"diagnostics":[]}`
	if err := os.WriteFile(filepath.Join(directory, "flow.json"), []byte(definition), 0o600); err != nil {
		t.Fatal(err)
	}
	harness := newHarnessWithConfig(t, service, &dexweb.Config{FlowRenderingDirectory: directory})

	response := get(t, harness.http.URL+"/readyz")
	defer response.Body.Close()
	body := readBody(t, response)
	if response.StatusCode != http.StatusOK || response.Header.Get("ETag") != "" {
		t.Fatalf("readiness response = %d %v %q", response.StatusCode, response.Header, body)
	}
	var payload map[string]string
	if err := json.Unmarshal([]byte(body), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload) != 2 || payload["status"] != "ready" || payload["source"] != "local+server" {
		t.Fatalf("readiness payload = %v", payload)
	}
	if listCalls, getCalls := service.listCalls.Load(), service.getCalls.Load(); listCalls != 0 || getCalls != 0 {
		t.Fatalf("readiness made %d ListFlowDefinitions and %d GetFlowDefinitions calls", listCalls, getCalls)
	}
}

func TestWebServerReadinessValidatesDefinitionDirectory(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		file    string
		content string
		code    string
		message string
	}{
		{name: "invalid JSON", file: "broken.json", content: `{`, code: "FLOW_DEFINITION_INVALID", message: "Flow Definition source is invalid"},
		{name: "unsupported schema", file: "unsupported.json", content: `{"schemaVersion":"9.0"}`, code: "FLOW_DEFINITION_INVALID", message: "Flow Definition source is invalid"},
		{name: "unreadable directory", code: "FLOW_DEFINITION_SOURCE_UNAVAILABLE", message: "Flow Definition source is unavailable"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			directory := t.TempDir()
			if testCase.file == "" {
				directory = filepath.Join(directory, "missing")
			} else if err := os.WriteFile(filepath.Join(directory, testCase.file), []byte(testCase.content), 0o600); err != nil {
				t.Fatal(err)
			}
			harness := newHarnessWithConfig(t, &readinessFlowService{}, &dexweb.Config{FlowRenderingDirectory: directory})
			response := get(t, harness.http.URL+"/readyz")
			defer response.Body.Close()
			body := readBody(t, response)
			if response.StatusCode != http.StatusServiceUnavailable ||
				!strings.Contains(body, `"code":"`+testCase.code+`"`) || !strings.Contains(body, testCase.message) {
				t.Fatalf("readiness response = %d %q", response.StatusCode, body)
			}
		})
	}
}

func TestWebServerReadinessChecksTheServerEngineBackend(t *testing.T) {
	searchErr := status.Error(codes.ResourceExhausted, "visibility scan budget exceeded")
	healthCheckErr := status.Error(codes.Unavailable, "starting")
	goServers := []struct {
		name    string
		service readinessFlowService
	}{
		{name: "Temporal", service: readinessFlowService{serverEngine: dexpb.ServerEngine_SERVER_ENGINE_TEMPORAL}},
		{name: "Cadence", service: readinessFlowService{serverEngine: dexpb.ServerEngine_SERVER_ENGINE_CADENCE}},
		{name: "without GetServerInfo", service: readinessFlowService{isServerInfoUnimplemented: true}},
	}
	type readinessCase struct {
		name       string
		service    readinessFlowService
		wantStatus int
	}
	cases := []readinessCase{
		{
			name:       "server-zd uses HealthCheck instead of a search",
			service:    readinessFlowService{serverEngine: dexpb.ServerEngine_SERVER_ENGINE_ZD, searchErr: searchErr},
			wantStatus: http.StatusOK,
		},
		{
			name:       "server-zd fails HealthCheck",
			service:    readinessFlowService{serverEngine: dexpb.ServerEngine_SERVER_ENGINE_ZD, healthCheckErr: healthCheckErr},
			wantStatus: http.StatusServiceUnavailable,
		},
	}
	for _, goServer := range goServers {
		searchFails := goServer.service
		searchFails.searchErr = searchErr
		healthCheckFails := goServer.service
		healthCheckFails.healthCheckErr = healthCheckErr
		cases = append(cases,
			readinessCase{name: goServer.name + " fails a search", service: searchFails, wantStatus: http.StatusServiceUnavailable},
			readinessCase{name: goServer.name + " ignores HealthCheck", service: healthCheckFails, wantStatus: http.StatusOK},
		)
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			service := testCase.service
			harness := newHarness(t, &service)
			response := get(t, harness.http.URL+"/readyz")
			defer response.Body.Close()
			if response.StatusCode != testCase.wantStatus {
				t.Fatalf("readiness status = %d, want %d body=%q", response.StatusCode, testCase.wantStatus, readBody(t, response))
			}
			if testCase.wantStatus == http.StatusServiceUnavailable {
				if body := readBody(t, response); !strings.Contains(body, `"code":"FLOW_SERVICE_UNAVAILABLE"`) {
					t.Fatalf("readiness body = %q", body)
				}
			}
		})
	}
}
