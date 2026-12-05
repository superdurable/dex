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
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
)

func TestWebServesDexWebAgainstExistingServer(t *testing.T) {
	_, serverAddress := startTestFlowService(t)
	webCommand := startTestWebCommand(t, "--server", serverAddress, "web", "--web-port", "0")

	healthResponse, err := http.Get(webCommand.webURL + "/healthz")
	require.NoError(t, err)
	require.NoError(t, healthResponse.Body.Close())
	require.Equal(t, http.StatusOK, healthResponse.StatusCode)
	readyResponse, err := http.Get(webCommand.webURL + "/readyz")
	require.NoError(t, err)
	require.NoError(t, readyResponse.Body.Close())
	require.Equal(t, http.StatusOK, readyResponse.StatusCode)
	requireWebSearchReachesFlowService(t, webCommand.webURL)

	require.NoError(t, webCommand.stop())
	require.Contains(t, webCommand.stdout.String(), "Dex Web:       "+webCommand.webURL)
	require.Contains(t, webCommand.stdout.String(), "Dex Server:    "+serverAddress)
	require.NotContains(t, webCommand.stderr.String(), "warning:")
}

func TestWebWarnsWhenServerProtocolIsTooOld(t *testing.T) {
	service, serverAddress := startTestFlowService(t)
	clientMinimum, _ := dex.SupportedServerProtocolVersionRange()
	service.serverInfo = &dexpb.ServerInfo{
		ServerVersion:                   "old-server",
		MinimumSupportedProtocolVersion: 1,
		CurrentProtocolVersion:          clientMinimum - 1,
	}
	webCommand := startTestWebCommand(t, "--server", serverAddress, "web", "--web-port", "0")

	require.NoError(t, webCommand.stop())
	require.Contains(t, webCommand.stderr.String(), "warning: dexcli dev may be incompatible with Server old-server")
	require.Contains(t, webCommand.stderr.String(), "upgrade the Server or use an older dexcli")
}

func TestWebRequestTimeoutDoesNotBoundRunningDexWeb(t *testing.T) {
	_, serverAddress := startTestFlowService(t)
	webCommand := startTestWebCommand(t, "--server", serverAddress, "--timeout", "1s", "web", "--web-port", "0")

	// Elapsed time past --timeout is the behavior under test.
	time.Sleep(1500 * time.Millisecond)
	requireWebSearchReachesFlowService(t, webCommand.webURL)
	require.NoError(t, webCommand.stop())
}

func TestWebStopsPromptlyDuringFlowHistoryLongPoll(t *testing.T) {
	service, serverAddress := startTestFlowService(t)
	webCommand := startTestWebCommand(t, "--server", serverAddress, "web", "--web-port", "0")
	longPollFinished := make(chan error, 1)
	go func() {
		response, err := http.Get(webCommand.webURL + "/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1")
		if err == nil {
			err = response.Body.Close()
		}
		longPollFinished <- err
	}()
	select {
	case <-service.waitStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("history long poll did not reach FlowService")
	}

	stopStarted := time.Now()
	require.NoError(t, webCommand.stop())
	require.Less(t, time.Since(stopStarted), 3*time.Second)
	select {
	case <-longPollFinished:
	case <-time.After(5 * time.Second):
		t.Fatal("history long poll did not return after stop")
	}
}

func TestWebWarnsWhenBindAddressIsNotLoopback(t *testing.T) {
	_, serverAddress := startTestFlowService(t)
	webCommand := startTestWebCommand(t, "--server", serverAddress, "web", "--bind-address", "0.0.0.0", "--web-port", "0")

	require.NoError(t, webCommand.stop())
	require.Contains(t, webCommand.stderr.String(), "warning: Dex Web has no authentication")
	require.Contains(t, webCommand.stderr.String(), "anyone who can reach this port can operate Flows on "+serverAddress)
}

func TestWebFailsStartupWhenServerIsUnreachable(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	unreachableAddress := listener.Addr().String()
	require.NoError(t, listener.Close())

	app := NewApp(bytes.NewReader(nil), &bytes.Buffer{}, &bytes.Buffer{})
	app.openBrowser = func(url string) error {
		t.Errorf("unexpected browser open for %s", url)
		return nil
	}
	err = app.Execute(context.Background(), []string{
		"--server", unreachableAddress, "--timeout", "2s", "web", "--web-port", "0",
	})
	require.Error(t, err)
	require.Equal(t, 1, ExitCode(err))
	require.Contains(t, err.Error(), "--server "+unreachableAddress+" is unreachable")
}

func TestWebRejectsUnexpectedArguments(t *testing.T) {
	stdout := &bytes.Buffer{}
	app := NewApp(bytes.NewReader(nil), stdout, &bytes.Buffer{})
	err := app.Execute(context.Background(), []string{"web", "extra"})
	require.Error(t, err)
	require.Equal(t, 2, ExitCode(err))

	require.NoError(t, app.Execute(context.Background(), []string{"web", "--help"}))
	require.Contains(t, stdout.String(), "Usage: dexcli [global flags] web [flags]")
}

func TestWebFlowDefinitionCacheFlagsAndIdentity(t *testing.T) {
	app := NewApp(bytes.NewReader(nil), io.Discard, io.Discard)
	err := app.Execute(context.Background(), []string{"web", "--flow-definition-cache-max-bytes=-1"})
	require.ErrorContains(t, err, "flow-definition-cache-max-bytes must not be negative")
	require.Equal(t, 2, ExitCode(err))

	parse := func(t *testing.T, environment map[string]string, args ...string) options {
		t.Helper()
		parsed := defaultOptions(func(name string) (string, bool) {
			value, found := environment[name]
			return value, found
		})
		_, err := parseRootOptions(args, &parsed)
		require.NoError(t, err)
		return parsed
	}
	identity := func(t *testing.T, environment map[string]string, args ...string) string {
		t.Helper()
		return flowDefinitionCacheServerIdentity(parse(t, environment, args...))
	}
	base := identity(t, nil, "--server", "dex.example:8801")
	require.Equal(t, base, identity(t, nil, "--server", "dex.example:8801"), "equal settings share a cache namespace")
	require.Equal(t, base, identity(t, map[string]string{"DEX_FLOW_SERVICE_ADDRESS": "dex.example:8801"}),
		"a flag and its environment variable name the same Dex Server")
	others := []string{
		identity(t, nil, "--server", "dex-b.example:8801"),
		identity(t, nil, "--server", "dex.example:8801", "--credential-file", "tenant-b.token"),
		identity(t, map[string]string{"DEX_CREDENTIAL": "secret-token-value"}, "--server", "dex.example:8801"),
		identity(t, nil, "--server", "dex.example:8801", "--tls", "--tls-server-name", "dex.internal"),
		identity(t, nil, "--server", "dex.example:8801", "--server-id", "server-7"),
	}
	seen := map[string]bool{base: true}
	for _, other := range others {
		require.False(t, seen[other], "settings that may reach another Dex Server or tenant share a namespace")
		seen[other] = true
	}
	require.NotContains(t, others[2], "secret-token-value")

	// An API key file at one path contributes the key it holds, read once.
	apiKeyFile := filepath.Join(t.TempDir(), "api-key")
	apiKeyIdentity := func(t *testing.T, apiKey string) string {
		t.Helper()
		require.NoError(t, os.WriteFile(apiKeyFile, []byte(apiKey+"\n"), 0o600))
		parsed := parse(t, nil, "--server", "dex.example:8801", "--api-key-file", apiKeyFile,
			"--token-url", "https://auth.example/token", "--server-id", "server-7")
		resolved, err := parsed.withAPIKeyFileRead()
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(apiKeyFile, []byte("changed after the read"), 0o600))
		return flowDefinitionCacheServerIdentity(resolved)
	}
	firstKeyIdentity := apiKeyIdentity(t, "first-api-key")
	require.Equal(t, firstKeyIdentity, apiKeyIdentity(t, "first-api-key"))
	secondKeyIdentity := apiKeyIdentity(t, "second-api-key")
	require.NotEqual(t, firstKeyIdentity, secondKeyIdentity, "two keys at one path share a namespace")
	require.NotContains(t, secondKeyIdentity, "second-api-key")
	require.NotContains(t, secondKeyIdentity, apiKeyFile)
}

func TestWebRejectsInvalidHistoryWaitTimeout(t *testing.T) {
	app := NewApp(bytes.NewReader(nil), io.Discard, io.Discard)
	for _, value := range []string{"0s", "-1s", "999ms", "5m1ns"} {
		err := app.Execute(context.Background(), []string{"web", "--history-wait-timeout=" + value})
		require.ErrorContains(t, err, "history-wait-timeout must be at least 1s and at most 5m")
		require.Equal(t, 2, ExitCode(err))
	}
}

func TestWebAppliesHistoryWaitTimeout(t *testing.T) {
	_, serverAddress := startTestFlowService(t)
	webCommand := startTestWebCommand(t, "--server", serverAddress, "web", "--web-port", "0", "--history-wait-timeout=1s")
	client := &http.Client{Timeout: 5 * time.Second}
	response, err := client.Get(webCommand.webURL + "/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1")
	require.NoError(t, err)
	defer response.Body.Close()
	require.Equal(t, http.StatusRequestTimeout, response.StatusCode)
}

type testWebCommand struct {
	webURL       string
	stdout       *lockedBuffer
	stderr       *lockedBuffer
	cancel       context.CancelFunc
	commandError chan error
	stopOnce     sync.Once
	stopError    error
}

func startTestWebCommand(t *testing.T, args ...string) *testWebCommand {
	t.Helper()
	stdout := &lockedBuffer{}
	stderr := &lockedBuffer{}
	app := NewApp(bytes.NewReader(nil), stdout, stderr)
	openedURLs := make(chan string, 1)
	app.openBrowser = func(url string) error {
		openedURLs <- url
		return nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	commandError := make(chan error, 1)
	go func() { commandError <- app.Execute(ctx, args) }()
	webCommand := &testWebCommand{stdout: stdout, stderr: stderr, cancel: cancel, commandError: commandError}
	select {
	case webCommand.webURL = <-openedURLs:
	case err := <-commandError:
		cancel()
		t.Fatalf("dexcli web exited before readiness: %v stderr=%s", err, stderr.String())
	case <-time.After(30 * time.Second):
		cancel()
		t.Fatalf("dexcli web did not become ready; stderr=%s", stderr.String())
	}
	t.Cleanup(func() {
		if err := webCommand.stop(); err != nil {
			t.Errorf("dexcli web exited with error: %v", err)
		}
	})
	return webCommand
}

func (c *testWebCommand) stop() error {
	c.stopOnce.Do(func() {
		c.cancel()
		c.stopError = <-c.commandError
	})
	return c.stopError
}

func requireWebSearchReachesFlowService(t *testing.T, webURL string) {
	t.Helper()
	response, err := http.Post(webURL+"/api/flows/search", "application/json", strings.NewReader(`{"query":""}`))
	require.NoError(t, err)
	defer func() { require.NoError(t, response.Body.Close()) }()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, response.StatusCode, string(body))
	var searchResult struct {
		Flows []struct {
			FlowID string `json:"flowId"`
		} `json:"flows"`
	}
	require.NoError(t, json.Unmarshal(body, &searchResult))
	require.Len(t, searchResult.Flows, 1)
	require.Equal(t, "flow-1", searchResult.Flows[0].FlowID)
}

type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}
