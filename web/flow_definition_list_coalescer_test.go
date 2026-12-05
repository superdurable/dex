// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// testListClock is a clock that a test moves by hand.
type testListClock struct {
	mutex   sync.Mutex
	current time.Time
}

func (clock *testListClock) now() time.Time {
	clock.mutex.Lock()
	defer clock.mutex.Unlock()
	return clock.current
}

func (clock *testListClock) advance(duration time.Duration) {
	clock.mutex.Lock()
	defer clock.mutex.Unlock()
	clock.current = clock.current.Add(duration)
}

func newTestListCoalescer() (*flowDefinitionListCoalescer, *testListClock) {
	clock := &testListClock{current: time.Unix(1_000, 0)}
	coalescer := newFlowDefinitionListCoalescer()
	coalescer.currentTime = clock.now
	return coalescer, clock
}

// newSteppingFlowDefinitionListCoalescer moves its clock past the reuse window on every reading, so each load
// lists again as a later page load would.
func newSteppingFlowDefinitionListCoalescer() *flowDefinitionListCoalescer {
	coalescer, clock := newTestListCoalescer()
	coalescer.currentTime = func() time.Time {
		clock.advance(2 * flowDefinitionListReuseDuration)
		return clock.now()
	}
	return coalescer
}

func newListedTestSources(t *testing.T, service *fakeDefinitionFlowService, lists *flowDefinitionListCoalescer) flowDefinitionSources {
	t.Helper()
	sources, err := newFlowDefinitionSources("", service, nil, nil, lists)
	if err != nil {
		t.Fatal(err)
	}
	return sources
}

func listCallsOf(service *fakeDefinitionFlowService) int {
	service.mu.Lock()
	defer service.mu.Unlock()
	return service.listCalls
}

func TestFlowDefinitionListCoalescesConcurrentRequestsIntoOneRPC(t *testing.T) {
	coalescer, _ := newTestListCoalescer()
	release := make(chan struct{})
	started := make(chan struct{}, 1)
	var calls int
	var callsMutex sync.Mutex
	list := func(context.Context) ([]listedFlowDefinition, error) {
		callsMutex.Lock()
		calls++
		callsMutex.Unlock()
		started <- struct{}{}
		<-release
		return []listedFlowDefinition{{flowType: "OrderFlow", revision: "r1"}}, nil
	}
	const requests = 8
	results := make(chan []listedFlowDefinition, requests)
	var waitGroup sync.WaitGroup
	for range requests {
		waitGroup.Add(1)
		go func() {
			defer waitGroup.Done()
			listed, err := coalescer.listFlowTypes(context.Background(), list)
			if err != nil {
				t.Errorf("list: %v", err)
			}
			results <- listed
		}()
	}
	<-started
	// Every request is waiting on the one listing in flight before it ends.
	waitUntil(t, func() bool { return coalescerWaiters(coalescer) })
	time.Sleep(10 * time.Millisecond)
	close(release)
	waitGroup.Wait()
	close(results)
	for listed := range results {
		if len(listed) != 1 || listed[0].flowType != "OrderFlow" || listed[0].revision != "r1" {
			t.Fatalf("listed %v; want OrderFlow at r1", listed)
		}
	}
	if calls != 1 {
		t.Fatalf("ListFlowDefinitions listings = %d; want 1 for %d concurrent requests", calls, requests)
	}
}

func coalescerWaiters(coalescer *flowDefinitionListCoalescer) bool {
	coalescer.mutex.Lock()
	defer coalescer.mutex.Unlock()
	return coalescer.inFlight != nil
}

func waitUntil(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition did not hold within 5s")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestFlowDefinitionListReusesASuccessForOneSecond(t *testing.T) {
	service := newRevisionedFakeService(3)
	coalescer, clock := newTestListCoalescer()
	sources := newListedTestSources(t, service, coalescer)
	ctx := context.Background()

	for range 3 {
		list, err := sources.listFlowTypes(ctx)
		if err != nil || len(list.FlowTypes) != 3 {
			t.Fatalf("list = %v, %v; want 3 Flow types", list, err)
		}
		clock.advance(300 * time.Millisecond)
	}
	if calls := listCallsOf(service); calls != 1 {
		t.Fatalf("ListFlowDefinitions calls within one second = %d; want 1", calls)
	}

	clock.advance(flowDefinitionListReuseDuration)
	if _, err := sources.listFlowTypes(ctx); err != nil {
		t.Fatal(err)
	}
	if calls := listCallsOf(service); calls != 2 {
		t.Fatalf("ListFlowDefinitions calls after one second = %d; want 2", calls)
	}
}

func TestFlowDefinitionListNeverReusesAFailure(t *testing.T) {
	service := newRevisionedFakeService(2)
	coalescer, _ := newTestListCoalescer()
	sources := newListedTestSources(t, service, coalescer)
	ctx := context.Background()

	service.mu.Lock()
	service.failure = status.Error(codes.Unavailable, "store unavailable")
	service.mu.Unlock()
	for range 2 {
		list, err := sources.listFlowTypes(ctx)
		if err != nil || len(list.SourceErrors) != 1 {
			t.Fatalf("list = %v, %v; want one source error", list, err)
		}
	}
	if calls := listCallsOf(service); calls != 2 {
		t.Fatalf("ListFlowDefinitions calls after failures = %d; want one per request", calls)
	}

	service.mu.Lock()
	service.failure = nil
	service.mu.Unlock()
	list, err := sources.listFlowTypes(ctx)
	if err != nil || len(list.SourceErrors) != 0 || len(list.FlowTypes) != 2 {
		t.Fatalf("list after recovery = %v, %v; want 2 Flow types and no source error", list, err)
	}
	if calls := listCallsOf(service); calls != 3 {
		t.Fatalf("ListFlowDefinitions calls after recovery = %d; want 3", calls)
	}
}

func TestFlowDefinitionListWaiterListsAgainWhenTheLeaderIsCanceled(t *testing.T) {
	coalescer, _ := newTestListCoalescer()
	leaderStarted := make(chan struct{})
	var calls int
	var callsMutex sync.Mutex
	list := func(ctx context.Context) ([]listedFlowDefinition, error) {
		callsMutex.Lock()
		calls++
		call := calls
		callsMutex.Unlock()
		if call == 1 {
			close(leaderStarted)
			<-ctx.Done()
			return nil, ctx.Err()
		}
		return []listedFlowDefinition{{flowType: "OrderFlow"}}, nil
	}
	leaderContext, cancelLeader := context.WithCancel(context.Background())
	leaderDone := make(chan error, 1)
	go func() {
		_, err := coalescer.listFlowTypes(leaderContext, list)
		leaderDone <- err
	}()
	<-leaderStarted
	waiterDone := make(chan []listedFlowDefinition, 1)
	waiterErr := make(chan error, 1)
	go func() {
		listed, err := coalescer.listFlowTypes(context.Background(), list)
		waiterDone <- listed
		waiterErr <- err
	}()
	time.Sleep(10 * time.Millisecond)
	cancelLeader()
	if err := <-leaderDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("leader error = %v; want context.Canceled", err)
	}
	listed, err := <-waiterDone, <-waiterErr
	if err != nil || len(listed) != 1 {
		t.Fatalf("waiter listed %v, %v; want its own listing", listed, err)
	}
}

func TestEmbeddedSiteSharesListingsOnlyWithinOneCacheIdentity(t *testing.T) {
	coalescers := newFlowDefinitionListCoalescers()
	if coalescers.coalescerFor("") != nil {
		t.Fatal("an empty identity shares a listing; want each request to list for itself")
	}
	clusterA := coalescers.coalescerFor("cluster-a/tenant-7")
	if clusterA != coalescers.coalescerFor("cluster-a/tenant-7") {
		t.Fatal("equal identities use different coalescers")
	}
	if clusterA == coalescers.coalescerFor("cluster-a/tenant-8") {
		t.Fatal("different identities share a coalescer")
	}

	service := newRevisionedFakeService(2)
	for range 3 {
		sources := newListedTestSources(t, service, coalescers.coalescerFor("cluster-a/tenant-7"))
		if _, err := sources.listFlowTypes(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if calls := listCallsOf(service); calls != 1 {
		t.Fatalf("ListFlowDefinitions calls for three requests of one identity = %d; want 1", calls)
	}
	for range 2 {
		if _, err := newListedTestSources(t, service, coalescers.coalescerFor("")).listFlowTypes(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if calls := listCallsOf(service); calls != 3 {
		t.Fatalf("ListFlowDefinitions calls after two requests without identity = %d; want 3", calls)
	}
}
