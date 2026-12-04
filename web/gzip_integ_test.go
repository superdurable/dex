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
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	dexweb "github.com/superdurable/dex/web"
	"github.com/superdurable/dex/web/assets"
	"github.com/superdurable/dex/web/embedded"
	"github.com/superdurable/dex/web/internal/gzipresponse"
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

type countingResponseWriter struct {
	http.ResponseWriter
	bodyBytes int
}

func (writer *countingResponseWriter) Write(body []byte) (int, error) {
	length, err := writer.ResponseWriter.Write(body)
	writer.bodyBytes += length
	return length, err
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
				decoded := decodeGzipBody(t, encodedBody)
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
			expectedETag := `"bundle"`
			if encoding == "gzip" {
				expectedETag = etag
			}
			request.Header.Set("Accept-Encoding", encoding)
			request.Header.Set("If-None-Match", etag)
			cached := httptest.NewRecorder()
			directSite.ServeHTTP(cached, request)
			if cached.Code != http.StatusNotModified || cached.Body.Len() != 0 ||
				cached.Header().Get("Content-Encoding") != "" || cached.Header().Get("Vary") != "Accept-Encoding" ||
				cached.Header().Get("ETag") != expectedETag {
				t.Fatalf("conditional asset response with %q = %d %v", encoding, cached.Code, cached.Header())
			}
		}
	})
	t.Run("embedded asset range", func(t *testing.T) {
		body, err := fs.ReadFile(assets.Files, "dist"+assetPath)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(http.MethodGet, "/dex"+assetPath, nil)
		request.Header.Set("Accept-Encoding", "gzip")
		request.Header.Set("Range", "bytes=0-99")
		partial := httptest.NewRecorder()
		directSite.ServeHTTP(partial, request)
		if partial.Code != http.StatusPartialContent || partial.Header().Get("Content-Encoding") != "" ||
			!strings.HasPrefix(partial.Header().Get("Content-Range"), "bytes 0-99/") ||
			!bytes.Equal(partial.Body.Bytes(), body[:100]) {
			t.Fatalf("partial response = %d %v (%d body bytes)", partial.Code, partial.Header(), partial.Body.Len())
		}
	})
	t.Run("nested wrappers", func(t *testing.T) {
		path := "/dex/api/flows/history?flowId=demo&runId=run"
		plain := httptest.NewRecorder()
		directSite.ServeHTTP(plain, httptest.NewRequest(http.MethodGet, path, nil))
		var forwardedBytes int
		nestedSite := gzipresponse.Wrap(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
			thirdParty := &countingResponseWriter{ResponseWriter: response}
			directSite.ServeHTTP(thirdParty, request)
			forwardedBytes = thirdParty.bodyBytes
		}))
		request := httptest.NewRequest(http.MethodGet, path, nil)
		request.Header.Set("Accept-Encoding", "gzip")
		encoded := httptest.NewRecorder()
		nestedSite.ServeHTTP(encoded, request)
		if plain.Code != http.StatusOK || encoded.Code != http.StatusOK || encoded.Header().Get("Content-Encoding") != "gzip" ||
			forwardedBytes != plain.Body.Len() || !bytes.Equal(decodeGzipBody(t, encoded.Body.Bytes()), plain.Body.Bytes()) {
			t.Fatalf("nested response = %d %v with %d bytes forwarded, want %d", encoded.Code, encoded.Header(), forwardedBytes, plain.Body.Len())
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
		})
	}
}

func TestDexWebGzipHistoryWait(t *testing.T) {
	server := newHarness(t, gzipHistoryService{}).http
	client := &http.Client{Transport: &http.Transport{DisableCompression: true}}
	defer client.CloseIdleConnections()
	const historyWaitPath = "/api/flows/wait?flowId=demo&runId=run&nextInternalEventId=1"
	plain, plainBody := getGzipTestResponse(t, client, http.MethodGet, server.URL+historyWaitPath, "")
	encoded, encodedBody := getGzipTestResponse(t, client, http.MethodGet, server.URL+historyWaitPath, "gzip")
	if plain.StatusCode != http.StatusRequestTimeout || encoded.StatusCode != http.StatusRequestTimeout ||
		encoded.Header.Get("Content-Encoding") != "gzip" || encoded.Header.Get("Vary") != "Accept-Encoding" ||
		len(plainBody) < gzipresponse.MinimumCompressedBodyBytes || !bytes.Equal(decodeGzipBody(t, encodedBody), plainBody) {
		t.Fatalf("history wait response = %d %v (%d encoded and %d plain bytes)", encoded.StatusCode, encoded.Header, len(encodedBody), len(plainBody))
	}
}

func TestDexWebGzipAssetFileServerValidator(t *testing.T) {
	site, err := dexweb.NewEmbeddedSite(&dexweb.EmbeddedSiteConfig{}, fstest.MapFS{
		"dist/index.html": {Data: []byte("<html><head></head><body></body></html>")},
		"dist/bundle.js":  {Data: bytes.Repeat([]byte("let bundle = true;\n"), 100)},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, encoding := range []string{"", "gzip"} {
		request := httptest.NewRequest(http.MethodGet, "/bundle.js", nil)
		request.Header.Set("Accept-Encoding", encoding)
		request.Header.Set("If-None-Match", `"bundle"`)
		response := httptest.NewRecorder()
		response.Header().Set("ETag", `"bundle"`)
		site.ServeTarget(response, request, dexweb.EmbeddedSiteTarget{FlowServiceClient: gzipHistoryClient{}})
		expectedETag := `"bundle"`
		if encoding == "gzip" {
			expectedETag = `W/"bundle"`
		}
		if response.Code != http.StatusNotModified || response.Body.Len() != 0 ||
			response.Header().Get("ETag") != expectedETag || response.Header().Get("Vary") != "Accept-Encoding" {
			t.Fatalf("conditional file server response with %q = %d %v", encoding, response.Code, response.Header())
		}
	}
}

func TestDexWebGzipResolveErrorSniffsHTML(t *testing.T) {
	plainHandler := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		response.Header().Set("Date", "Thu, 03 Dec 2026 00:00:00 GMT")
		if request.URL.Path == "/split-tag" {
			_, _ = io.WriteString(response, "<")
			_, _ = io.WriteString(response, "html>")
		} else {
			_, _ = io.WriteString(response, "<html>")
		}
		for range 100 {
			_, _ = io.WriteString(response, "<p>Missing</p>")
		}
		_, _ = io.WriteString(response, "</html>")
	})
	handler, err := embedded.NewDexWebHandler(&embedded.Config{
		ResolveTarget: func(*http.Request) (embedded.Target, error) {
			return embedded.Target{}, embedded.ErrTargetNotFound
		},
		WriteResolveError: func(response http.ResponseWriter, request *http.Request, _ error) {
			plainHandler.ServeHTTP(response, request)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	unwrappedServer := httptest.NewServer(plainHandler)
	defer unwrappedServer.Close()
	wrappedServer := httptest.NewServer(handler)
	defer wrappedServer.Close()
	client := wrappedServer.Client()
	client.Transport.(*http.Transport).DisableCompression = true
	const htmlContentType = "text/html; charset=utf-8"
	for _, path := range []string{"/", "/split-tag"} {
		unwrapped, unwrappedBody := getGzipTestResponse(t, client, http.MethodGet, unwrappedServer.URL+path, "")
		plain, plainBody := getGzipTestResponse(t, client, http.MethodGet, wrappedServer.URL+path, "")
		if plain.Header.Get("Vary") != "Accept-Encoding" {
			t.Fatalf("%s: plain Vary = %q", path, plain.Header.Get("Vary"))
		}
		plain.Header.Del("Vary")
		if plain.StatusCode != unwrapped.StatusCode || plain.Header.Get("Content-Type") != htmlContentType ||
			!reflect.DeepEqual(plain.Header, unwrapped.Header) || !bytes.Equal(plainBody, unwrappedBody) {
			t.Fatalf("%s: plain response = %d %v, unwrapped = %d %v", path, plain.StatusCode, plain.Header, unwrapped.StatusCode, unwrapped.Header)
		}
		encoded, encodedBody := getGzipTestResponse(t, client, http.MethodGet, wrappedServer.URL+path, "gzip")
		if encoded.StatusCode != unwrapped.StatusCode || encoded.Header.Get("Content-Type") != htmlContentType ||
			encoded.Header.Get("Content-Encoding") != "gzip" || !bytes.Equal(decodeGzipBody(t, encodedBody), unwrappedBody) {
			t.Fatalf("%s: compressed HTML response = %d %v", path, encoded.StatusCode, encoded.Header)
		}
	}
}

func TestDexWebGzipPassesThroughMediaAndContentEncoding(t *testing.T) {
	for _, scenario := range []struct {
		contentType, encoding string
	}{
		{"image/png", ""},
		{"image/svg+xml", ""},
		{"font/woff2", ""},
		{"font/ttf", ""},
		{"text/plain", "br"},
	} {
		t.Run(scenario.contentType, func(t *testing.T) {
			body := strings.Repeat("response bytes", 100)
			handler := gzipresponse.Wrap(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				response.Header().Set("Content-Type", scenario.contentType)
				if scenario.encoding != "" {
					response.Header().Set("Content-Encoding", scenario.encoding)
				}
				_, _ = io.WriteString(response, body)
			}))
			request := httptest.NewRequest(http.MethodGet, "/", nil)
			request.Header.Set("Accept-Encoding", "gzip")
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusOK || response.Header().Get("Content-Encoding") != scenario.encoding ||
				response.Body.String() != body {
				t.Fatalf("passthrough response = %d %v (%d body bytes)", response.Code, response.Header(), response.Body.Len())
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

func decodeGzipBody(t *testing.T, body []byte) []byte {
	t.Helper()
	reader, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	decoded, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	return decoded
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
