// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Command simproxy is a counting reverse proxy for the Dex OSS latency simulation.
//
// Mode "oss" sits in front of s3local: it adds a fixed delay per request, rewrites
// virtual-hosted requests (<bucket>.<suffix>) to path style, and counts requests by type.
// Mode "web" sits between the browser and Dex Web and counts requests by path.
// GET /__stats on the control address returns the counters; POST /__reset clears them.
package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/net/http2"
	"golang.org/x/net/http2/h2c"
)

type counters struct {
	mu     sync.Mutex
	counts map[string]int64
	logger *log.Logger
}

func (c *counters) add(keys ...string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range keys {
		c.counts[key]++
	}
}

func (c *counters) snapshot() map[string]int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make(map[string]int64, len(c.counts))
	for key, value := range c.counts {
		out[key] = value
	}
	return out
}

func (c *counters) reset() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.counts = map[string]int64{}
}

// classifyStorageRequest names the S3 operation type and the key area of a path-style request.
func classifyStorageRequest(r *http.Request, key string) (string, string) {
	query := r.URL.Query()
	operation := r.Method
	switch r.Method {
	case http.MethodGet:
		switch {
		case key == "" && (query.Has("list-type") || query.Has("prefix") || query.Has("delimiter")):
			operation = "LIST"
		case key == "" && query.Has("versions"):
			operation = "LIST_VERSIONS"
		case key == "":
			operation = "GET_BUCKET"
		case r.Header.Get("Range") != "":
			operation = "GET_RANGED"
		default:
			operation = "GET"
		}
	}
	subject := key
	if operation == "LIST" || operation == "LIST_VERSIONS" {
		subject = query.Get("prefix")
	}
	area := "other"
	switch {
	case strings.Contains(subject, "registry/flow-definitions"):
		area = "flowdef"
	case strings.Contains(subject, "lease"):
		area = "lease"
	case strings.Contains(subject, "log"):
		area = "log"
	}
	return operation, area
}

func main() {
	mode := flag.String("mode", "oss", "oss or web")
	listen := flag.String("listen", "127.0.0.1:9100", "comma-separated listen addresses")
	control := flag.String("control", "127.0.0.1:9101", "control listen address")
	target := flag.String("target", "http://127.0.0.1:9000", "upstream base URL")
	hostSuffix := flag.String("host-suffix", ".oss.localhost", "virtual-host suffix after the bucket name")
	delay := flag.Duration("delay", 40*time.Millisecond, "fixed delay added before forwarding each request")
	requestLog := flag.String("request-log", "", "file that receives one line per request")
	flag.Parse()

	upstream, err := url.Parse(*target)
	if err != nil {
		log.Fatal(err)
	}
	stats := &counters{counts: map[string]int64{}}
	if *requestLog != "" {
		file, err := os.OpenFile(*requestLog, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			log.Fatal(err)
		}
		stats.logger = log.New(file, "", 0)
	}
	var currentDelay atomic.Int64
	currentDelay.Store(int64(*delay))

	proxy := httputil.NewSingleHostReverseProxy(upstream)
	proxy.FlushInterval = -1
	if *mode == "grpc" {
		proxy.Transport = &http2.Transport{
			AllowHTTP: true,
			DialTLSContext: func(ctx context.Context, network, address string, _ *tls.Config) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, network, address)
			},
		}
	}
	baseDirector := proxy.Director
	proxy.Director = func(r *http.Request) {
		baseDirector(r)
		if *mode == "oss" {
			r.Host = upstream.Host
		}
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		var operation, area string
		if *mode == "oss" {
			host := r.Host
			if index := strings.LastIndex(host, ":"); index >= 0 && !strings.HasSuffix(host, "]") {
				host = host[:index]
			}
			key := strings.TrimPrefix(r.URL.Path, "/")
			if strings.HasSuffix(host, *hostSuffix) && len(host) > len(*hostSuffix) {
				bucket := strings.TrimSuffix(host, *hostSuffix)
				r.URL.Path = "/" + bucket + r.URL.Path
				r.URL.RawPath = ""
			} else if slash := strings.Index(key, "/"); slash >= 0 {
				key = key[slash+1:]
			} else {
				key = ""
			}
			operation, area = classifyStorageRequest(r, key)
			stats.add("op:"+operation, "op:"+operation+":"+area, "total")
			time.Sleep(time.Duration(currentDelay.Load()))
		} else if *mode == "grpc" {
			operation = "rpc " + r.URL.Path
			stats.add(operation, "total")
		} else {
			path := r.URL.Path
			if strings.HasPrefix(path, "/api/") {
				operation = r.Method + " " + path
			} else if strings.HasPrefix(path, "/assets/") {
				operation = "asset"
			} else {
				operation = "page " + r.Method
			}
			stats.add(operation, "total")
		}
		recorder := &statusRecorder{ResponseWriter: w, status: 200}
		proxy.ServeHTTP(recorder, r)
		if stats.logger != nil {
			line, _ := json.Marshal(map[string]any{
				"startMs": float64(start.UnixMicro()) / 1000,
				"endMs":   float64(time.Now().UnixMicro()) / 1000,
				"op":      operation,
				"area":    area,
				"method":  r.Method,
				"path":    r.URL.Path,
				"query":   r.URL.RawQuery,
				"status":  recorder.status,
			})
			stats.logger.Print(string(line))
		}
	})

	controlMux := http.NewServeMux()
	controlMux.HandleFunc("/__stats", func(w http.ResponseWriter, r *http.Request) {
		snapshot := stats.snapshot()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(snapshot)
	})
	controlMux.HandleFunc("/__reset", func(w http.ResponseWriter, r *http.Request) {
		stats.reset()
		fmt.Fprintln(w, "reset")
	})
	controlMux.HandleFunc("/__delay", func(w http.ResponseWriter, r *http.Request) {
		if value := r.URL.Query().Get("value"); value != "" {
			parsed, err := time.ParseDuration(value)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			currentDelay.Store(int64(parsed))
		}
		fmt.Fprintln(w, time.Duration(currentDelay.Load()))
	})
	go func() { log.Fatal(http.ListenAndServe(*control, controlMux)) }()

	var wait sync.WaitGroup
	for _, address := range strings.Split(*listen, ",") {
		listener, err := net.Listen("tcp", address)
		if err != nil {
			log.Fatal(err)
		}
		wait.Add(1)
		var served http.Handler = handler
		if *mode == "grpc" {
			served = h2c.NewHandler(handler, &http2.Server{})
		}
		go func() {
			defer wait.Done()
			log.Fatal(http.Serve(listener, served))
		}()
	}
	log.Printf("simproxy mode=%s listen=%s target=%s delay=%s", *mode, *listen, *target, *delay)
	wait.Wait()
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Flush() {
	if flusher, ok := r.ResponseWriter.(http.Flusher); ok {
		flusher.Flush()
	}
}
