// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/pem"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"github.com/superdurable/dex/web"
	"github.com/superdurable/dex/web/assets"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/types/known/emptypb"
)

type authenticatedFlowService struct {
	dexpb.UnimplementedFlowServiceServer
	expectedToken string
}

func (s *authenticatedFlowService) HealthCheck(ctx context.Context, _ *emptypb.Empty) (*dexpb.HealthInfo, error) {
	if s.expectedToken != "" {
		requestMetadata, ok := metadata.FromIncomingContext(ctx)
		if !ok || strings.Join(requestMetadata.Get("authorization"), "") != "Bearer "+s.expectedToken {
			return nil, status.Error(codes.Unauthenticated, "credential required")
		}
	}
	return &dexpb.HealthInfo{}, nil
}

func (s *authenticatedFlowService) SearchFlows(ctx context.Context, _ *dexpb.SearchFlowsRequest) (*dexpb.SearchFlowsResponse, error) {
	if _, err := s.HealthCheck(ctx, &emptypb.Empty{}); err != nil {
		return nil, err
	}
	return &dexpb.SearchFlowsResponse{}, nil
}

func TestStandaloneBridgeWithTLSAndRotatingBearerToken(t *testing.T) {
	var diagnosticLog bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&diagnosticLog, nil)))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })
	certificateServer := httptest.NewTLSServer(http.NotFoundHandler())
	defer certificateServer.Close()
	certificate := certificateServer.TLS.Certificates[0]
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	grpcServer := grpc.NewServer(grpc.Creds(credentials.NewTLS(&tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12})))
	dexpb.RegisterFlowServiceServer(grpcServer, &authenticatedFlowService{expectedToken: "current-token"})
	grpcErrors := make(chan error, 1)
	go func() { grpcErrors <- grpcServer.Serve(listener) }()
	t.Cleanup(func() {
		grpcServer.Stop()
		if err := <-grpcErrors; err != nil {
			t.Error(err)
		}
	})
	tokenPath := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tokenPath, []byte(" previous-token \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &commandConfig{flowServiceAddress: listener.Addr().String(), credentialFile: tokenPath}
	certificatePath := filepath.Join(t.TempDir(), "ca.pem")
	certificatePEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certificate.Certificate[0]})
	if err := os.WriteFile(certificatePath, certificatePEM, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg.isTLSEnabled, cfg.tlsCAFile, cfg.tlsServerName = true, certificatePath, "example.com"
	connection, err := newFlowServiceConnection(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := connection.Close(); err != nil {
			t.Error(err)
		}
	}()
	bridge, err := web.NewServer(&web.Config{}, dexpb.NewFlowServiceClient(connection), assets.Files)
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(bridge.Handler())
	defer httpServer.Close()
	response, err := http.Get(httpServer.URL + "/v1/flows")
	if err != nil {
		t.Fatal(err)
	}
	body, readErr := io.ReadAll(response.Body)
	if err := response.Body.Close(); err != nil {
		t.Fatal(err)
	}
	if readErr != nil {
		t.Fatal(readErr)
	}
	if response.StatusCode != http.StatusOK || !strings.Contains(string(body), `<div id="root"></div>`) {
		t.Fatalf("SPA response: %d %s", response.StatusCode, body)
	}
	response, err = http.Post(httpServer.URL+"/api/flows/search", "application/json", strings.NewReader(`{"pageSize":1}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := response.Body.Close(); err != nil {
		t.Fatal(err)
	}
	if response.StatusCode != http.StatusBadGateway {
		t.Fatalf("missing credential rejection: %d", response.StatusCode)
	}
	if err := os.WriteFile(tokenPath, []byte(" current-token \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	for {
		response, err := http.Post(httpServer.URL+"/api/flows/search", "application/json", strings.NewReader(`{"pageSize":1}`))
		if err != nil {
			t.Fatal(err)
		}
		body, readErr := io.ReadAll(response.Body)
		if err := response.Body.Close(); err != nil {
			t.Fatal(err)
		}
		if readErr != nil {
			t.Fatal(readErr)
		}
		if response.StatusCode == http.StatusOK && strings.Contains(string(body), `"flows"`) {
			break
		}
		select {
		case <-deadline.C:
			t.Fatalf("bridge response: %d %s", response.StatusCode, body)
		case <-ticker.C:
		}
	}
	if err := os.Remove(tokenPath); err != nil {
		t.Fatal(err)
	}
	for {
		response, err := http.Post(httpServer.URL+"/api/flows/search", "application/json", strings.NewReader(`{"pageSize":1}`))
		if err != nil {
			t.Fatal(err)
		}
		body, readErr := io.ReadAll(response.Body)
		if err := response.Body.Close(); err != nil {
			t.Fatal(err)
		}
		if readErr != nil {
			t.Fatal(readErr)
		}
		if response.StatusCode == http.StatusBadGateway {
			if strings.Contains(string(body), tokenPath) || !strings.Contains(string(body), "SearchFlows failed") {
				t.Fatalf("credential failure response: %s", body)
			}
			if !strings.Contains(diagnosticLog.String(), tokenPath) ||
				!strings.Contains(diagnosticLog.String(), `"operation":"SearchFlows"`) ||
				!strings.Contains(diagnosticLog.String(), "no such file") {
				t.Fatalf("missing server-side credential diagnostic: %s", &diagnosticLog)
			}
			break
		}
		select {
		case <-deadline.C:
			t.Fatal("deleted credential did not fail RPC")
		case <-ticker.C:
		}
	}
}

func TestStandaloneCommandDeprecatedRoutingOptions(t *testing.T) {
	for _, option := range []string{"headless", "pull"} {
		for _, value := range []string{"true", "false"} {
			t.Run(option+"/"+value, func(t *testing.T) {
				flagName := "--start-flow-worker-target-" + option
				var diagnostic bytes.Buffer
				if err := runDexWeb(context.Background(), []string{flagName + "=" + value, "--version"}, io.Discard, &diagnostic); err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(diagnostic.String(), "deprecated and have no effect") {
					t.Fatalf("missing flag warning: %s", &diagnostic)
				}
				t.Setenv("DEX_WEB_START_FLOW_WORKER_TARGET_"+strings.ToUpper(option), value)
				diagnostic.Reset()
				if err := runDexWeb(context.Background(), []string{"--version"}, io.Discard, &diagnostic); err != nil {
					t.Fatal(err)
				}
				if !strings.Contains(diagnostic.String(), "deprecated and have no effect") {
					t.Fatalf("missing environment warning: %s", &diagnostic)
				}
			})
		}
	}
}

func TestStandaloneCommandBasePathAndFrameAncestors(t *testing.T) {
	defaults, err := parseCommandConfig(nil, io.Discard)
	if err != nil || defaults.web.BasePath != "/" || len(defaults.web.FrameAncestors) != 0 {
		t.Fatalf("default config: %+v, %v", defaults, err)
	}
	t.Setenv("DEX_WEB_BASE_PATH", "/dex/web/")
	t.Setenv("DEX_WEB_FRAME_ANCESTORS", "'self' https://host.example")
	fromEnvironment, err := parseCommandConfig(nil, io.Discard)
	if err != nil || fromEnvironment.web.BasePath != "/dex/web" ||
		!reflect.DeepEqual(fromEnvironment.web.FrameAncestors, []string{"'self'", "https://host.example"}) {
		t.Fatalf("environment config: %+v, %v", fromEnvironment, err)
	}
	fromFlags, err := parseCommandConfig([]string{"--base-path", "/console", "--frame-ancestors", "'self'"}, io.Discard)
	if err != nil || fromFlags.web.BasePath != "/console" || !reflect.DeepEqual(fromFlags.web.FrameAncestors, []string{"'self'"}) {
		t.Fatalf("flag config: %+v, %v", fromFlags, err)
	}
	for _, arguments := range [][]string{{"--base-path", "console"}, {"--base-path", "/a/../b"}, {"--frame-ancestors", "*"}} {
		if _, err := parseCommandConfig(arguments, io.Discard); err == nil {
			t.Fatalf("accepted invalid arguments: %v", arguments)
		}
	}
}

func TestStandaloneFlowDefinitionCacheFlags(t *testing.T) {
	defaults, err := parseCommandConfig(nil, io.Discard)
	if err != nil || defaults.web.FlowDefinitionCacheMaxBytes != web.DefaultFlowDefinitionCacheMaxBytes ||
		defaults.web.FlowDefinitionCacheDirectory != "" || !strings.Contains(defaults.web.FlowDefinitionCacheServerIdentity, "flow-service-address=127.0.0.1:8801") {
		t.Fatalf("default config: %+v, %v", defaults.web, err)
	}
	t.Setenv("DEX_WEB_FLOW_DEFINITION_CACHE_DIR", "/var/cache/dex-web")
	t.Setenv("DEX_WEB_FLOW_DEFINITION_CACHE_MAX_BYTES", "1048576")
	fromEnvironment, err := parseCommandConfig([]string{"--flow-service-address", "dex.example:443"}, io.Discard)
	if err != nil || fromEnvironment.web.FlowDefinitionCacheDirectory != "/var/cache/dex-web" ||
		fromEnvironment.web.FlowDefinitionCacheMaxBytes != 1048576 ||
		fromEnvironment.web.FlowDefinitionCacheServerIdentity == defaults.web.FlowDefinitionCacheServerIdentity {
		t.Fatalf("environment config: %+v, %v", fromEnvironment.web, err)
	}
	otherCredential, err := parseCommandConfig([]string{"--flow-service-address", "dex.example:443", "--flow-service-credential-file", "tenant-b.token"}, io.Discard)
	if err != nil || otherCredential.web.FlowDefinitionCacheServerIdentity == fromEnvironment.web.FlowDefinitionCacheServerIdentity {
		t.Fatalf("a credential file did not change the identity: %+v, %v", otherCredential.web, err)
	}
	disabled, err := parseCommandConfig([]string{"--flow-definition-cache-max-bytes=0"}, io.Discard)
	if err != nil || disabled.web.FlowDefinitionCacheMaxBytes != 0 || disabled.web.FlowDefinitionCacheServerIdentity != "" {
		t.Fatalf("disabled config: %+v, %v", disabled.web, err)
	}
	if _, err := parseCommandConfig([]string{"--flow-definition-cache-max-bytes=-1"}, io.Discard); err == nil ||
		!strings.Contains(err.Error(), "flow-definition-cache-max-bytes must not be negative") {
		t.Fatalf("negative size: %v", err)
	}
	t.Setenv("DEX_WEB_FLOW_DEFINITION_CACHE_MAX_BYTES", "lots")
	if _, err := parseCommandConfig(nil, io.Discard); err == nil || !strings.Contains(err.Error(), "DEX_WEB_FLOW_DEFINITION_CACHE_MAX_BYTES") {
		t.Fatalf("invalid environment size: %v", err)
	}
}

func TestStandaloneHistoryWaitTimeoutFlag(t *testing.T) {
	defaults, err := parseCommandConfig(nil, io.Discard)
	if err != nil || defaults.web.HistoryWaitTimeout != 50*time.Second {
		t.Fatalf("default config: %+v, %v", defaults, err)
	}
	t.Setenv("DEX_WEB_HISTORY_WAIT_TIMEOUT", "12s")
	fromEnvironment, err := parseCommandConfig(nil, io.Discard)
	if err != nil || fromEnvironment.web.HistoryWaitTimeout != 12*time.Second {
		t.Fatalf("environment config: %+v, %v", fromEnvironment, err)
	}
	for _, timeout := range []time.Duration{time.Second, 5 * time.Minute} {
		fromFlags, err := parseCommandConfig([]string{"--history-wait-timeout=" + timeout.String()}, io.Discard)
		if err != nil || fromFlags.web.HistoryWaitTimeout != timeout {
			t.Fatalf("flag config: %+v, %v", fromFlags, err)
		}
	}
	for _, value := range []string{"0s", "-1s", "999ms", "5m1ns"} {
		_, err := parseCommandConfig([]string{"--history-wait-timeout=" + value}, io.Discard)
		if err == nil || !strings.Contains(err.Error(), "history-wait-timeout must be at least 1s and at most 5m") {
			t.Fatalf("history-wait-timeout=%s: %v", value, err)
		}
	}
}

func TestStandaloneCommandEnvironmentFlagsAndShutdown(t *testing.T) {
	t.Setenv("DEX_WEB_PORT", "tcp://10.0.0.1:8802")
	t.Setenv("DEX_WEB_SERVICE_HOST", "10.0.0.1")
	t.Setenv("DEX_WEB_HTTP_PORT", "tcp://10.0.0.2:8802")
	t.Setenv("DEX_WEB_UNRELATED", "ignored")
	t.Setenv("DEX_WEB_HTTP_PORT_NUMBER", "19002")
	t.Setenv("DEX_WEB_FLOW_RENDERING_DIRECTORY", "definitions")
	defaults, err := parseCommandConfig(nil, io.Discard)
	if err != nil || defaults.web.Port != 19002 || defaults.web.FlowRenderingDirectory != "definitions" {
		t.Fatalf("environment config: %+v, %v", defaults, err)
	}
	t.Setenv("DEX_WEB_FLOW_RENDERING_DIRECTORY", "")
	t.Setenv("DEX_WEB_START_FLOW_WORKER_TARGET_PULL", "true")
	cfg, err := parseCommandConfig([]string{"--port", "19003"}, io.Discard)
	if err != nil || cfg.web.Port != 19003 {
		t.Fatalf("config: %+v, %v", cfg, err)
	}
	t.Setenv("DEX_WEB_ALLOWED_HOSTS", "dex.example.com, ,proxy.example:443")
	allowed, err := parseCommandConfig(nil, io.Discard)
	if err != nil || !reflect.DeepEqual(allowed.web.AllowedHosts, []string{"dex.example.com", "proxy.example:443"}) {
		t.Fatalf("allowed hosts config: %+v, %v", allowed, err)
	}
	overridden, err := parseCommandConfig([]string{"--allowed-hosts", "flag.example"}, io.Discard)
	if err != nil || !reflect.DeepEqual(overridden.web.AllowedHosts, []string{"flag.example"}) {
		t.Fatalf("allowed hosts flag: %+v, %v", overridden, err)
	}
	t.Setenv("DEX_WEB_ALLOWED_HOSTS", "")
	for _, arguments := range [][]string{{"--port", "0"}, {"--tls-ca-file", "ca.pem"}, {"unexpected"}} {
		if _, err := parseCommandConfig(arguments, io.Discard); err == nil {
			t.Fatalf("accepted invalid arguments: %v", arguments)
		}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	commandErrors := make(chan error, 1)
	go func() {
		commandErrors <- runDexWeb(ctx, []string{"--port", strconv.Itoa(port)}, io.Discard, io.Discard)
	}()
	ticker := time.NewTicker(20 * time.Millisecond)
	defer ticker.Stop()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for {
		response, err := http.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/healthz")
		if err == nil {
			if err := response.Body.Close(); err != nil {
				t.Fatal(err)
			}
			if response.StatusCode == http.StatusOK {
				break
			}
		}
		select {
		case err := <-commandErrors:
			t.Fatalf("early exit: %v", err)
		case <-deadline.C:
			t.Fatal("command did not listen")
		case <-ticker.C:
		}
	}
	cancel()
	select {
	case err := <-commandErrors:
		if err != nil {
			t.Fatal(err)
		}
	case <-deadline.C:
		t.Fatal("command did not stop")
	}
}
