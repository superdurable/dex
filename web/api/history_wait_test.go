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
	"net/url"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type historyWaitClient struct {
	dexpb.FlowServiceClient
	deadline time.Time
}

func (client *historyWaitClient) WaitForHistoryEvent(
	ctx context.Context,
	_ *dexpb.WaitForHistoryEventRequest,
	_ ...grpc.CallOption,
) (*dexpb.WaitForHistoryEventResponse, error) {
	client.deadline, _ = ctx.Deadline()
	return nil, status.Error(codes.DeadlineExceeded, "history wait timed out")
}

func TestHistoryWaitTimeout(t *testing.T) {
	const configuredTimeout = 1500 * time.Millisecond
	for _, scenario := range []struct {
		name       string
		configured time.Duration
		query      string
		want       time.Duration
	}{
		{name: "default", want: 50 * time.Second},
		{name: "negative configuration uses default", configured: -time.Second, want: 50 * time.Second},
		{name: "configured", configured: configuredTimeout, want: configuredTimeout},
		{name: "shorter", configured: configuredTimeout, query: "&timeoutSeconds=1", want: time.Second},
		{name: "leading zeros", configured: configuredTimeout, query: "&timeoutSeconds=0001", want: time.Second},
		{name: "leading plus", configured: configuredTimeout, query: "&timeoutSeconds=%2B1", want: time.Second},
		{name: "unencoded semicolon in unrelated parameter", configured: configuredTimeout, query: "&other=a;b&timeoutSeconds=1", want: time.Second},
		{name: "bad escape in unrelated parameter", configured: configuredTimeout, query: "&other=%zz&timeoutSeconds=1", want: time.Second},
		{name: "capped", configured: configuredTimeout, query: "&timeoutSeconds=2", want: configuredTimeout},
		{name: "large", configured: configuredTimeout, query: "&timeoutSeconds=9223372036854775808", want: configuredTimeout},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			client := &historyWaitClient{}
			mux := http.NewServeMux()
			RegisterHandlersWithConfig(mux, client, HandlerConfig{HistoryWaitTimeout: scenario.configured})
			request := httptest.NewRequest(http.MethodGet, "/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1"+scenario.query, nil)
			response := httptest.NewRecorder()
			start := time.Now()
			mux.ServeHTTP(response, request)
			end := time.Now()
			if response.Code != http.StatusRequestTimeout {
				t.Fatalf("status = %d, want 408: %s", response.Code, response.Body)
			}
			if client.deadline.Before(start.Add(scenario.want)) || client.deadline.After(end.Add(scenario.want)) {
				t.Fatalf("deadline = %s, want a timeout of %s", client.deadline, scenario.want)
			}
		})
	}
}

func TestHistoryWaitRejectsInvalidTimeoutSeconds(t *testing.T) {
	for _, value := range []string{"", "0", "-1", " 1", "1 ", "abc", "1.5", "2s", "9223372036854775808s"} {
		client := &historyWaitClient{}
		mux := http.NewServeMux()
		RegisterHandlers(mux, client)
		request := httptest.NewRequest(http.MethodGet, "/api/flows/wait?flowId=flow&runId=run&nextInternalEventId=1&timeoutSeconds="+url.QueryEscape(value), nil)
		response := httptest.NewRecorder()
		mux.ServeHTTP(response, request)
		if response.Code != http.StatusBadRequest {
			t.Fatalf("timeoutSeconds=%q: status = %d, want 400: %s", value, response.Code, response.Body)
		}
		var body errorResponse
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if body.Error != "timeoutSeconds must be a positive integer" || !client.deadline.IsZero() {
			t.Fatalf("timeoutSeconds=%q: unexpected response or FlowService call: %s", value, response.Body)
		}
	}
}
