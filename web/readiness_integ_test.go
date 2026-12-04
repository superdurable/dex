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
	"log/slog"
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

func TestWebServerReadinessSkipsFlowDefinitions(t *testing.T) {
	for _, testCase := range []struct {
		name    string
		warning string
	}{
		{name: "missing directory", warning: "Dex Web Flow rendering directory is unavailable"},
		{name: "file instead of directory", warning: "Dex Web Flow rendering path is not a directory"},
		{name: "unreadable directory"},
		{name: "invalid JSON"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			directory := t.TempDir()
			switch testCase.name {
			case "missing directory":
				directory = filepath.Join(directory, "missing")
			case "file instead of directory":
				directory = filepath.Join(directory, "file")
				if err := os.WriteFile(directory, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			case "unreadable directory":
				if err := os.Chmod(directory, 0o100); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() {
					if err := os.Chmod(directory, 0o700); err != nil {
						t.Error(err)
					}
				})
			case "invalid JSON":
				if err := os.WriteFile(filepath.Join(directory, "broken.json"), []byte(`{`), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			var diagnosticLog bytes.Buffer
			previousLogger := slog.Default()
			slog.SetDefault(slog.New(slog.NewTextHandler(&diagnosticLog, nil)))
			t.Cleanup(func() { slog.SetDefault(previousLogger) })
			service := &readinessFlowServiceWithBrokenDefinitions{}
			harness := newHarnessWithConfig(t, service, &dexweb.Config{FlowRenderingDirectory: directory})
			if testCase.warning != "" && strings.Count(diagnosticLog.String(), testCase.warning) != 1 {
				t.Fatalf("startup log = %q, want one %q warning", diagnosticLog.String(), testCase.warning)
			}
			for range 2 {
				response := get(t, harness.http.URL+"/readyz")
				body := readBody(t, response)
				if err := response.Body.Close(); err != nil {
					t.Fatal(err)
				}
				if response.StatusCode != http.StatusOK || len(response.Header.Values("ETag")) != 0 {
					t.Fatalf("readiness response = %d %v %q", response.StatusCode, response.Header, body)
				}
				var payload map[string]any
				if err := json.Unmarshal([]byte(body), &payload); err != nil {
					t.Fatal(err)
				}
				if len(payload) != 4 || payload["status"] != "ready" || payload["source"] != "local+server" ||
					payload["definitionRevision"] != "" || payload["definitionCount"] != float64(0) {
					t.Fatalf("readiness payload = %v", payload)
				}
			}
			if testCase.warning != "" && strings.Count(diagnosticLog.String(), testCase.warning) != 1 {
				t.Fatalf("readiness repeated startup warning: %q", diagnosticLog.String())
			}
			if listCalls, getCalls := service.listCalls.Load(), service.getCalls.Load(); listCalls != 0 || getCalls != 0 {
				t.Fatalf("readiness made %d ListFlowDefinitions and %d GetFlowDefinitions calls", listCalls, getCalls)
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
