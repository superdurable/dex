// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

package integ

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	exampleserver "github.com/superdurable/dex/examples/go/cmd/server/dex"
	"github.com/superdurable/dex/examples/go/registry"
	"github.com/superdurable/dex/examples/go/shared/service"
	"github.com/superdurable/dex/sdk-go/dex"
)

var (
	integClient    *dex.Client
	examplesAPIURL string
	dexcliPath     string
	flowCounter    atomic.Int64
	// workerClientWithheld makes the Flows' Client provider return nil, so Client-calling Steps retry.
	workerClientWithheld atomic.Bool
	// sharedRefundLedgerDir is the ledger behind the example server's refund routes.
	sharedRefundLedgerDir string
)

type integrationEnvironment struct {
	cache    *blobcache.Cache
	cacheDir string
	// refundLedgerDir backs the shared Worker's manager-approval refund ledger.
	refundLedgerDir string
	client          *dex.Client
	apiServer       *httptest.Server
	worker          *dex.Worker
	workerResult    chan error
}

func newIntegrationEnvironment() (_ *integrationEnvironment, constructionErr error) {
	var client *dex.Client
	refundLedgerDir, err := os.MkdirTemp("", "dex-go-examples-refund-ledger-")
	if err != nil {
		return nil, err
	}
	ledgerOwnedByEnvironment := false
	defer func() {
		if constructionErr != nil && !ledgerOwnedByEnvironment {
			constructionErr = errors.Join(constructionErr, os.RemoveAll(refundLedgerDir))
		}
	}()
	getClient := func() *dex.Client {
		if workerClientWithheld.Load() {
			return nil
		}
		return client
	}
	flows := registry.NewWithRefundLedgerDirectory(service.NewMyService(), getClient, refundLedgerDir)
	flows = append(flows, conditionOrderProbeFlows()...)
	flows = append(flows, &OfferResponseWindowProbeFlow{}, &OfferResponseDoubleReplyProbeFlow{}, &ClaimDecisionProbeFlow{})
	registry, err := dex.NewRegistry(flows)
	if err != nil {
		return nil, err
	}
	cacheDir, err := os.MkdirTemp("", "dex-go-examples-integ-")
	if err != nil {
		return nil, err
	}
	cache, err := blobcache.New(&blobcache.Config{Dir: cacheDir, MaxBytes: 64 << 20})
	if err != nil {
		return nil, errors.Join(err, os.RemoveAll(cacheDir))
	}
	worker, err := dex.NewWorker(registry, cache, integrationWorkerOptions())
	if err != nil {
		return nil, errors.Join(err, cache.Close(), os.RemoveAll(cacheDir))
	}
	workerResult := make(chan error, 1)
	go func() {
		workerResult <- worker.Start()
	}()
	client, err = dex.NewClient(registry, cache, dex.ClientOptions{
		FlowServiceAddress: flowServiceAddress(),
	})
	if err != nil {
		stopCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return nil, errors.Join(err, worker.Stop(stopCtx), cache.Close(), os.RemoveAll(cacheDir))
	}
	apiServer := httptest.NewServer(exampleserver.NewRouter(client))
	environment := &integrationEnvironment{
		cache:           cache,
		cacheDir:        cacheDir,
		refundLedgerDir: refundLedgerDir,
		client:          client,
		apiServer:       apiServer,
		worker:          worker,
		workerResult:    workerResult,
	}
	ledgerOwnedByEnvironment = true
	integClient = client
	sharedRefundLedgerDir = refundLedgerDir
	if err := environment.waitUntilReady(); err != nil {
		return nil, errors.Join(err, environment.Close())
	}
	return environment, nil
}

func (environment *integrationEnvironment) waitUntilReady() error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return environment.worker.WaitPullRegistered(ctx)
}

func integrationWorkerOptions() dex.WorkerOptions {
	return dex.WorkerOptions{
		FlowServiceAddress: flowServiceAddress(),
		Pull:               &dex.PullWorkerOptions{MaxConcurrentTasks: 64},
	}
}

func (environment *integrationEnvironment) Close() error {
	environment.apiServer.Close()
	clientErr := environment.client.Close()
	stopCtx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	stopErr := environment.worker.Stop(stopCtx)
	workerErr := <-environment.workerResult
	cacheErr := environment.cache.Close()
	removeErr := os.RemoveAll(environment.cacheDir)
	removeLedgerErr := os.RemoveAll(environment.refundLedgerDir)
	return errors.Join(clientErr, stopErr, workerErr, cacheErr, removeErr, removeLedgerErr)
}

func TestMain(tests *testing.M) {
	environment, err := newIntegrationEnvironment()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	integClient = environment.client
	examplesAPIURL = environment.apiServer.URL
	exitCode := tests.Run()
	if err := environment.Close(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		exitCode = 1
	}
	os.Exit(exitCode)
}

func integrationContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	t.Cleanup(cancel)
	return ctx
}

func newFlowID(t *testing.T, prefix string) string {
	t.Helper()
	sequence := flowCounter.Add(1)
	return prefix + "-" + strconv.FormatInt(time.Now().UnixNano(), 10) + "-" + strconv.FormatInt(sequence, 10)
}

func waitForFlow(t *testing.T, flowID string) dex.FlowResult {
	t.Helper()
	result, err := integClient.WaitForFlow(
		integrationContext(t),
		flowID,
		dex.WaitForFlowOptions{NeedsResults: true},
	)
	require.NoError(t, err)
	return result
}

func flowServiceAddress() string {
	if address := os.Getenv("DEX_FLOW_SERVICE_ADDRESS"); address != "" {
		return address
	}
	return "127.0.0.1:8801"
}
