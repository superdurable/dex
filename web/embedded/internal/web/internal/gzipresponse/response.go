// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Package gzipresponse negotiates gzip for Dex Web.
// HEAD responses are uncompressed, so their headers can differ from GET.
package gzipresponse

import (
	"bufio"
	"compress/gzip"
	"context"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
)

const MinimumCompressedBodyBytes = 1024

var (
	dynamicGzipWriters = sync.Pool{New: newDynamicGzipWriter}
	assetGzipWriters   = sync.Pool{New: func() any { return gzip.NewWriter(io.Discard) }}
)

type responseWriter struct {
	http.ResponseWriter
	gzipAllowed bool
	status      int
	sent        bool
	hijacked    bool
	header      http.Header
	bodyPrefix  []byte
	compressor  *gzip.Writer
}

type gzipResponseContextKey struct{}

// Wrap applies gzip negotiation once, including when a handler delegates to another wrapped entry point.
func Wrap(next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		Serve(response, request, next)
	})
}

func Serve(response http.ResponseWriter, request *http.Request, next http.Handler) {
	_, wrapped := response.(*responseWriter)
	if wrapped || request.Context().Value(gzipResponseContextKey{}) != nil {
		next.ServeHTTP(response, request)
		return
	}
	writer := &responseWriter{ResponseWriter: response, gzipAllowed: AcceptsGzip(request)}
	defer writer.releaseCompressor()
	next.ServeHTTP(writer, request.WithContext(context.WithValue(request.Context(), gzipResponseContextKey{}, true)))
	if !writer.hijacked && !writer.sent {
		_ = writer.sendPending(false, nil)
	}
	if writer.compressor != nil {
		_ = writer.compressor.Close()
	}
}

func (writer *responseWriter) WriteHeader(status int) {
	if writer.sent || writer.status != 0 {
		return
	}
	if status >= 100 && status < 200 && status != http.StatusSwitchingProtocols {
		writer.ResponseWriter.WriteHeader(status)
		return
	}
	writer.status = status
	header := writer.Header()
	contentType := header.Get("Content-Type")
	compressible := IsCompressible(contentType)
	if contentType == "" || compressible {
		AddVary(header)
	}
	if status == http.StatusNotModified && writer.gzipAllowed {
		weakenETag(header)
	}
	contentLength, err := strconv.ParseInt(header.Get("Content-Length"), 10, 64)
	if status < 200 || status == http.StatusNoContent || status == http.StatusResetContent ||
		status == http.StatusNotModified || status == http.StatusPartialContent ||
		header.Get("Content-Encoding") != "" || header.Get("Content-Range") != "" ||
		header.Get("Trailer") != "" || !writer.gzipAllowed || (contentType != "" && !compressible) ||
		(err == nil && contentLength < MinimumCompressedBodyBytes) {
		writer.ResponseWriter.WriteHeader(status)
		writer.sent = true
		return
	}
	writer.header = header.Clone()
}

func (writer *responseWriter) Write(body []byte) (int, error) {
	if writer.status == 0 && !writer.sent {
		writer.WriteHeader(http.StatusOK)
	}
	if !writer.sent {
		remaining := MinimumCompressedBodyBytes - len(writer.bodyPrefix)
		if writer.gzipAllowed && len(body) < remaining {
			writer.bodyPrefix = append(writer.bodyPrefix, body...)
			return len(body), nil
		}
		if err := writer.sendPending(writer.gzipAllowed, body); err != nil {
			return 0, err
		}
	}
	if writer.compressor != nil {
		return writer.compressor.Write(body)
	}
	return writer.ResponseWriter.Write(body)
}

func (writer *responseWriter) Flush() {
	_ = writer.FlushError()
}

func (writer *responseWriter) FlushError() error {
	writer.gzipAllowed = false
	if err := writer.sendPending(false, nil); err != nil {
		return err
	}
	if writer.compressor != nil {
		if err := writer.compressor.Flush(); err != nil {
			return err
		}
	}
	return http.NewResponseController(writer.ResponseWriter).Flush()
}

func (writer *responseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if writer.status != 0 && !writer.sent {
		if err := writer.sendPending(false, nil); err != nil {
			return nil, nil, err
		}
	}
	connection, buffered, err := http.NewResponseController(writer.ResponseWriter).Hijack()
	if err == nil {
		writer.hijacked = true
	}
	return connection, buffered, err
}

func (writer *responseWriter) Unwrap() http.ResponseWriter {
	return writer.ResponseWriter
}

func (writer *responseWriter) sendPending(tryGzip bool, nextBody []byte) error {
	if writer.sent {
		return nil
	}
	if writer.status == 0 {
		writer.WriteHeader(http.StatusOK)
		if writer.sent {
			return nil
		}
	}
	header := writer.header
	destination := io.Writer(writer.ResponseWriter)
	if tryGzip {
		contentType := header.Get("Content-Type")
		_, declared := header["Content-Type"]
		if !declared {
			var sniff [512]byte
			length := copy(sniff[:], writer.bodyPrefix)
			length += copy(sniff[length:], nextBody)
			contentType = http.DetectContentType(sniff[:length])
		}
		if IsCompressible(contentType) {
			if !declared {
				header.Set("Content-Type", contentType)
			}
			SetGzipHeaders(header)
			writer.compressor = dynamicGzipWriters.Get().(*gzip.Writer)
			writer.compressor.Reset(destination)
			destination = writer.compressor
		}
	}
	responseHeader := writer.ResponseWriter.Header()
	clear(responseHeader)
	for name, values := range header {
		responseHeader[name] = values
	}
	writer.ResponseWriter.WriteHeader(writer.status)
	writer.sent = true
	if len(writer.bodyPrefix) != 0 {
		_, err := destination.Write(writer.bodyPrefix)
		writer.bodyPrefix = nil
		return err
	}
	return nil
}

func (writer *responseWriter) releaseCompressor() {
	if writer.compressor != nil {
		writer.compressor.Reset(io.Discard)
		dynamicGzipWriters.Put(writer.compressor)
	}
}

func AcceptsGzip(request *http.Request) bool {
	if request.Method == http.MethodHead || request.Header.Get("Range") != "" {
		return false
	}
	var gzipListed, gzipAllowed, wildcardAllowed bool
	for _, value := range request.Header.Values("Accept-Encoding") {
		for _, encoding := range strings.Split(value, ",") {
			name, parameters, _ := strings.Cut(encoding, ";")
			allowed := true
			for _, parameter := range strings.Split(parameters, ";") {
				key, quality, present := strings.Cut(parameter, "=")
				if present && strings.EqualFold(strings.TrimSpace(key), "q") {
					weight, err := strconv.ParseFloat(strings.TrimSpace(quality), 64)
					allowed = err == nil && weight > 0 && weight <= 1
				}
			}
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "gzip":
				gzipListed = true
				gzipAllowed = gzipAllowed || allowed
			case "*":
				wildcardAllowed = wildcardAllowed || allowed
			}
		}
	}
	if gzipListed {
		return gzipAllowed
	}
	return wildcardAllowed
}

func IsCompressible(contentType string) bool {
	mediaType, _, err := mime.ParseMediaType(contentType)
	if err != nil || mediaType == "text/event-stream" ||
		strings.HasPrefix(mediaType, "image/") || strings.HasPrefix(mediaType, "font/") {
		return false
	}
	if strings.HasPrefix(mediaType, "text/") || strings.HasSuffix(mediaType, "+json") ||
		strings.HasSuffix(mediaType, "+xml") {
		return true
	}
	switch mediaType {
	case "application/json", "application/javascript", "application/ecmascript", "application/xml",
		"application/x-javascript", "application/wasm":
		return true
	default:
		return false
	}
}

func AddVary(header http.Header) {
	for _, value := range header.Values("Vary") {
		for _, field := range strings.Split(value, ",") {
			if name := strings.TrimSpace(field); name == "*" || strings.EqualFold(name, "Accept-Encoding") {
				return
			}
		}
	}
	header.Add("Vary", "Accept-Encoding")
}

func SetGzipHeaders(header http.Header) {
	// A nil value also suppresses net/http's automatic Content-Length.
	header["Content-Length"] = nil
	header.Set("Content-Encoding", "gzip")
	weakenETag(header)
}

func weakenETag(header http.Header) {
	if etag := header.Get("ETag"); strings.HasPrefix(etag, `"`) {
		header.Set("ETag", "W/"+etag)
	}
}

func CompressAsset(destination io.Writer, source io.Reader) error {
	writer := assetGzipWriters.Get().(*gzip.Writer)
	writer.Reset(destination)
	_, writeErr := io.Copy(writer, source)
	closeErr := writer.Close()
	writer.Reset(io.Discard)
	assetGzipWriters.Put(writer)
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}

func newDynamicGzipWriter() any {
	writer, err := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
	if err != nil {
		panic(err)
	}
	return writer
}
