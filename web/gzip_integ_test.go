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
	"compress/gzip"
	"context"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	dexweb "github.com/superdurable/dex/web"
	"github.com/superdurable/dex/web/assets"
	"github.com/superdurable/dex/web/embedded"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type gzipHistoryService struct {
	dexpb.UnimplementedFlowServiceServer
}

func (gzipHistoryService) GetHistoryEvents(context.Context, *dexpb.GetHistoryEventsRequest) (*dexpb.GetHistoryEventsResponse, error) {
	return largeHistoryPage(), nil
}

func (gzipHistoryService) WaitForHistoryEvent(context.Context, *dexpb.WaitForHistoryEventRequest) (*dexpb.WaitForHistoryEventResponse, error) {
	return nil, status.Error(codes.DeadlineExceeded, strings.Repeat("history wait timed out. ", 100))
}

type gzipHistoryClient struct {
	dexpb.FlowServiceClient
}

func (gzipHistoryClient) GetHistoryEvents(context.Context, *dexpb.GetHistoryEventsRequest, ...grpc.CallOption) (*dexpb.GetHistoryEventsResponse, error) {
	return largeHistoryPage(), nil
}

func TestDexWebGzipEntryPoints(t *testing.T) {
	standalone := newHarness(t, gzipHistoryService{}).http
	targetClient := gzipHistoryClient{}
	embeddedHandler, err := embedded.NewDexWebHandler(&embedded.Config{
		ResolveTarget: func(*http.Request) (embedded.Target, error) {
			return embedded.Target{FlowServiceClient: targetClient, BasePath: "/dex"}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	embeddedSite, err := dexweb.NewEmbeddedSite(&dexweb.EmbeddedSiteConfig{}, assets.Files)
	if err != nil {
		t.Fatal(err)
	}
	assetPath := mainJavaScriptAssetPath(t)
	directSite := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/dex"+assetPath {
			response.Header().Set("ETag", `"bundle"`)
		}
		embeddedSite.ServeTarget(response, request, dexweb.EmbeddedSiteTarget{FlowServiceClient: targetClient, BasePath: "/dex"})
	})
	for _, entry := range []struct {
		name     string
		server   *httptest.Server
		basePath string
	}{
		{"standalone", standalone, ""},
		{"embedded handler", httptest.NewServer(embeddedHandler), "/dex"},
		{"embedded site", httptest.NewServer(directSite), "/dex"},
	} {
		t.Cleanup(entry.server.Close)
		t.Run(entry.name, func(t *testing.T) {
			client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
			defer client.CloseIdleConnections()
			for _, route := range []string{assetPath, "/api/flows/history?flowId=demo&runId=run"} {
				url := entry.server.URL + entry.basePath + route
				plain, plainBody := getGzipTestResponse(t, client, http.MethodGet, url, "")
				encoded, encodedBody := getGzipTestResponse(t, client, http.MethodGet, url, "br, GZip;q=0.5")
				if plain.StatusCode != http.StatusOK || encoded.StatusCode != http.StatusOK ||
					plain.Header.Get("Content-Encoding") != "" || encoded.Header.Get("Content-Encoding") != "gzip" ||
					encoded.Header.Get("Content-Length") != "" {
					t.Fatalf("%s: plain %d %v, gzip %d %v", route, plain.StatusCode, plain.Header, encoded.StatusCode, encoded.Header)
				}
				for _, response := range []*http.Response{plain, encoded} {
					if !strings.Contains(strings.Join(response.Header.Values("Vary"), ","), "Accept-Encoding") {
						t.Fatalf("%s: missing Vary in %v", route, response.Header)
					}
				}
				reader, err := gzip.NewReader(bytes.NewReader(encodedBody))
				if err != nil {
					t.Fatal(err)
				}
				decoded, err := io.ReadAll(reader)
				if err != nil {
					t.Fatal(err)
				}
				if err := reader.Close(); err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(plainBody, decoded) || len(encodedBody) >= len(plainBody) {
					t.Fatalf("%s: gzip size %d, decoded size %d, plain size %d", route, len(encodedBody), len(decoded), len(plainBody))
				}
				t.Logf("%s: plain %d bytes, gzip %d bytes", route, len(plainBody), len(encodedBody))
			}
		})
	}
	t.Run("embedded asset validator", func(t *testing.T) {
		request := httptest.NewRequest(http.MethodGet, "/dex"+assetPath, nil)
		request.Header.Set("Accept-Encoding", "gzip")
		encoded := httptest.NewRecorder()
		directSite.ServeHTTP(encoded, request)
		etag := encoded.Header().Get("ETag")
		if etag != `W/"bundle"` {
			t.Fatalf("gzip asset ETag = %q", etag)
		}
		for _, encoding := range []string{"", "gzip"} {
			request.Header.Set("Accept-Encoding", encoding)
			request.Header.Set("If-None-Match", etag)
			cached := httptest.NewRecorder()
			directSite.ServeHTTP(cached, request)
			if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 ||
				cached.Header().Get("Content-Encoding") != "" || cached.Header().Get("Vary") != "Accept-Encoding" {
				t.Fatalf("conditional asset response with %q = %d %v", encoding, cached.Code, cached.Header())
			}
		}
	})
}

func TestDexWebGzipSkipsIneligibleResponses(t *testing.T) {
	server := newHarness(t, gzipHistoryService{}).http
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer client.CloseIdleConnections()
	for _, scenario := range []struct {
		name, method, path, encoding string
		status                       int
	}{
		{"gzip refused", http.MethodGet, mainJavaScriptAssetPath(t), "gzip;q=0, *;q=1", http.StatusOK},
		{"head", http.MethodHead, mainJavaScriptAssetPath(t), "gzip", http.StatusOK},
		{"small JSON", http.MethodGet, "/api/flows/history", "gzip", http.StatusBadRequest},
		{"history wait", http.MethodGet, "/api/flows/wait?flowId=demo&runId=run&nextInternalEventId=1", "gzip", http.StatusRequestTimeout},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			response, body := getGzipTestResponse(t, client, scenario.method, server.URL+scenario.path, scenario.encoding)
			if response.StatusCode != scenario.status || response.Header.Get("Content-Encoding") != "" ||
				!strings.Contains(strings.Join(response.Header.Values("Vary"), ","), "Accept-Encoding") {
				t.Fatalf("response = %d %v", response.StatusCode, response.Header)
			}
			if scenario.method == http.MethodHead && len(body) != 0 {
				t.Fatalf("HEAD returned %d body bytes", len(body))
			}
			if scenario.name == "history wait" && len(body) < 1024 {
				t.Fatalf("history wait fixture returned only %d bytes", len(body))
			}
		})
	}
}

func TestDexWebGzipForwardsStreamingResponses(t *testing.T) {
	for _, contentType := range []string{"text/event-stream; charset=utf-8", "text/plain; charset=utf-8"} {
		t.Run(contentType, func(t *testing.T) {
			release := make(chan struct{})
			first := "data: first\n\n"
			if strings.HasPrefix(contentType, "text/event-stream") {
				first = strings.Repeat(first, 200)
			}
			final := strings.Repeat("data: next\n\n", 200)
			handler, err := embedded.NewDexWebHandler(&embedded.Config{
				ResolveTarget: func(*http.Request) (embedded.Target, error) {
					return embedded.Target{}, embedded.ErrTargetNotFound
				},
				WriteResolveError: func(response http.ResponseWriter, _ *http.Request, _ error) {
					response.Header().Set("Content-Type", contentType)
					response.WriteHeader(http.StatusAccepted)
					_, _ = io.WriteString(response, first)
					if err := http.NewResponseController(response).Flush(); err != nil {
						t.Error(err)
						return
					}
					<-release
					_, _ = io.WriteString(response, final)
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			server := httptest.NewServer(handler)
			defer server.Close()
			defer close(release)
			client := server.Client()
			client.Timeout = 5 * time.Second
			request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL, nil)
			if err != nil {
				t.Fatal(err)
			}
			request.Header.Set("Accept-Encoding", "gzip")
			result, err := client.Do(request)
			if err != nil {
				t.Fatal(err)
			}
			defer result.Body.Close()
			initial := make([]byte, len(first))
			if _, err := io.ReadFull(result.Body, initial); err != nil {
				t.Fatal(err)
			}
			if result.StatusCode != http.StatusAccepted || result.Header.Get("Content-Encoding") != "" || string(initial) != first {
				t.Fatalf("initial response = %d %v %q", result.StatusCode, result.Header, initial)
			}
			release <- struct{}{}
			if body := readBody(t, result); body != final {
				t.Fatalf("final response body length = %d, want %d", len(body), len(final))
			}
		})
	}
}

func getGzipTestResponse(t *testing.T, client *http.Client, method, url, encoding string) (*http.Response, []byte) {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), method, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	if encoding != "" {
		request.Header.Set("Accept-Encoding", encoding)
	}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	return response, []byte(readBody(t, response))
}

func mainJavaScriptAssetPath(t *testing.T) string {
	t.Helper()
	names, err := fs.Glob(assets.Files, "dist/assets/index-*.js")
	if err != nil {
		t.Fatal(err)
	}
	var largestName string
	var largestSize int64
	for _, name := range names {
		info, err := fs.Stat(assets.Files, name)
		if err != nil {
			t.Fatal(err)
		}
		if info.Size() > largestSize {
			largestName, largestSize = name, info.Size()
		}
	}
	if largestSize < 1024 {
		t.Fatal("no large JavaScript bundle in the embedded assets")
	}
	return strings.TrimPrefix(largestName, "dist")
}

func largeHistoryPage() *dexpb.GetHistoryEventsResponse {
	return &dexpb.GetHistoryEventsResponse{
		Events: []*dexpb.FlowHistoryEvent{{
			EventId:    1,
			RunAttempt: 1,
			Payload: &dexpb.FlowHistoryEvent_ChannelExternalDelete{ChannelExternalDelete: &dexpb.ChannelExternalDeleteEvent{
				Messages: []*dexpb.ChannelMessageDeletion{{ChannelName: "notes", MessageId: strings.Repeat("recorded-message-", 4096)}},
			}},
		}},
		NextInternalEventId: 2,
	}
}
