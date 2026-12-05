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
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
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

// heldListService answers ListFlowDefinitions as a gRPC client does. Its first call waits for release or for
// the request to end, and a request that ends gets a Canceled status, not a context error.
type heldListService struct {
	dexpb.FlowServiceClient
	mutex   sync.Mutex
	calls   int
	started chan struct{}
	release chan struct{}
	// firstFailure is the error the released first call returns.
	firstFailure error
}

func newHeldListService(firstFailure error) *heldListService {
	return &heldListService{started: make(chan struct{}), release: make(chan struct{}), firstFailure: firstFailure}
}

func (service *heldListService) ListFlowDefinitions(
	ctx context.Context, _ *dexpb.ListFlowDefinitionsRequest, _ ...grpc.CallOption,
) (*dexpb.ListFlowDefinitionsResponse, error) {
	service.mutex.Lock()
	service.calls++
	call := service.calls
	service.mutex.Unlock()
	if call == 1 {
		close(service.started)
		select {
		case <-ctx.Done():
			return nil, status.Error(codes.Canceled, "context canceled")
		case <-service.release:
			return nil, service.firstFailure
		}
	}
	return &dexpb.ListFlowDefinitionsResponse{FlowTypes: []string{"OrderFlow"}}, nil
}

func (service *heldListService) callCount() int {
	service.mutex.Lock()
	defer service.mutex.Unlock()
	return service.calls
}

type listResult struct {
	listed []listedFlowDefinition
	err    error
}

// startHeldListing starts a leader listing with ctx and a waiter with a live context, both through one
// coalescer, and returns their results once the waiter waits on the leader's listing.
func startHeldListing(
	t *testing.T, ctx context.Context, service *heldListService,
) (leader <-chan listResult, waiter <-chan listResult) {
	t.Helper()
	coalescer, _ := newTestListCoalescer()
	source := newServerFlowDefinitionSource(service, nil, coalescer)
	leaderResult := make(chan listResult, 1)
	go func() {
		listed, err := source.listFlowTypes(ctx)
		leaderResult <- listResult{listed, err}
	}()
	<-service.started
	waiterResult := make(chan listResult, 1)
	go func() {
		listed, err := source.listFlowTypes(context.Background())
		waiterResult <- listResult{listed, err}
	}()
	time.Sleep(10 * time.Millisecond)
	return leaderResult, waiterResult
}

func TestFlowDefinitionListWaiterListsAgainWhenTheLeaderRequestEndsWithACanceledStatus(t *testing.T) {
	service := newHeldListService(nil)
	leaderContext, cancelLeader := context.WithCancel(context.Background())
	leader, waiter := startHeldListing(t, leaderContext, service)
	cancelLeader()
	// The leader gets its RPC's Canceled status or its own context error, whichever it sees first.
	if result := <-leader; status.Code(result.err) != codes.Canceled && !errors.Is(result.err, context.Canceled) {
		t.Fatalf("leader error = %v; want Canceled", result.err)
	}
	result := <-waiter
	if result.err != nil || len(result.listed) != 1 || result.listed[0].flowType != "OrderFlow" {
		t.Fatalf("waiter listed %v, %v; want its own listing of OrderFlow", result.listed, result.err)
	}
	if calls := service.callCount(); calls != 2 {
		t.Fatalf("ListFlowDefinitions calls = %d; want the leader's and the waiter's own", calls)
	}
}

func TestFlowDefinitionListGivesAnUpstreamErrorToItsWaitersWithoutReusingIt(t *testing.T) {
	// Dex Server itself answered Canceled while every request was live, so no request lists again.
	upstream := status.Error(codes.Canceled, "Dex Server canceled the listing")
	service := newHeldListService(upstream)
	leader, waiter := startHeldListing(t, context.Background(), service)
	close(service.release)
	for _, results := range []<-chan listResult{leader, waiter} {
		if result := <-results; status.Code(result.err) != codes.Canceled {
			t.Fatalf("error = %v; want the upstream Canceled status", result.err)
		}
	}
	if calls := service.callCount(); calls != 1 {
		t.Fatalf("ListFlowDefinitions calls = %d; want the one shared listing", calls)
	}
}

func TestEmbeddedSiteSharesListingsOnlyWithinOneCacheIdentity(t *testing.T) {
	coalescers := newFlowDefinitionListCoalescers()
	if coalescers.listsFor("") != nil {
		t.Fatal("an empty identity shares a listing; want each request to list for itself")
	}
	service := newRevisionedFakeService(2)
	listWith := func(lists flowDefinitionListSharing) {
		t.Helper()
		sources, err := newFlowDefinitionSources("", service, nil, nil, lists)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := sources.listFlowTypes(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	for range 3 {
		listWith(coalescers.listsFor("cluster-a/tenant-7"))
	}
	if calls := listCallsOf(service); calls != 1 {
		t.Fatalf("ListFlowDefinitions calls for three requests of one identity = %d; want 1", calls)
	}
	listWith(coalescers.listsFor("cluster-a/tenant-8"))
	if calls := listCallsOf(service); calls != 2 {
		t.Fatalf("ListFlowDefinitions calls after another identity = %d; want 2", calls)
	}
	for range 2 {
		listWith(coalescers.listsFor(""))
	}
	if calls := listCallsOf(service); calls != 4 {
		t.Fatalf("ListFlowDefinitions calls after two requests without identity = %d; want 4", calls)
	}
}

func newTestListCoalescers() (*flowDefinitionListCoalescers, *testListClock) {
	clock := &testListClock{current: time.Unix(1_000, 0)}
	coalescers := newFlowDefinitionListCoalescers()
	coalescers.currentTime = clock.now
	return coalescers, clock
}

func keptIdentities(coalescers *flowDefinitionListCoalescers) []string {
	coalescers.mutex.Lock()
	defer coalescers.mutex.Unlock()
	identities := make([]string, 0, len(coalescers.byIdentity))
	for identity := range coalescers.byIdentity {
		identities = append(identities, identity)
	}
	slices.Sort(identities)
	return identities
}

func listOrderFlow(context.Context) ([]listedFlowDefinition, error) {
	return []listedFlowDefinition{{flowType: "OrderFlow"}}, nil
}

func TestFlowDefinitionListKeepsAnIdentityOnlyWhileItsListingMayBeReused(t *testing.T) {
	coalescers, clock := newTestListCoalescers()
	lists := coalescers.listsFor("tenant-1")
	if identities := keptIdentities(coalescers); len(identities) != 0 {
		t.Fatalf("identities before any listing = %v; want none", identities)
	}
	if _, err := lists.listFlowTypes(context.Background(), listOrderFlow); err != nil {
		t.Fatal(err)
	}
	if identities := keptIdentities(coalescers); !slices.Equal(identities, []string{"tenant-1"}) {
		t.Fatalf("identities after a listing = %v; want tenant-1", identities)
	}
	clock.advance(flowDefinitionListReuseDuration)
	if _, err := coalescers.listsFor("tenant-2").listFlowTypes(context.Background(), listOrderFlow); err != nil {
		t.Fatal(err)
	}
	if identities := keptIdentities(coalescers); !slices.Equal(identities, []string{"tenant-2"}) {
		t.Fatalf("identities once tenant-1's listing expired = %v; want only tenant-2", identities)
	}
}

func TestFlowDefinitionListCapsIdentitiesAndNeverDropsOneThatIsListing(t *testing.T) {
	coalescers, clock := newTestListCoalescers()
	// tenant-0 lists until the test ends, so it is the oldest identity yet stays.
	release := make(chan struct{})
	started := make(chan struct{})
	listing := make(chan error, 1)
	go func() {
		_, err := coalescers.listsFor("tenant-0").listFlowTypes(context.Background(), func(context.Context) ([]listedFlowDefinition, error) {
			close(started)
			<-release
			return nil, nil
		})
		listing <- err
	}()
	<-started
	for index := 1; index < flowDefinitionListIdentityLimit+1; index++ {
		clock.advance(time.Millisecond)
		if _, err := coalescers.listsFor(fmt.Sprintf("tenant-%d", index)).listFlowTypes(context.Background(), listOrderFlow); err != nil {
			t.Fatal(err)
		}
	}
	identities := keptIdentities(coalescers)
	if len(identities) != flowDefinitionListIdentityLimit {
		t.Fatalf("kept %d identities; want the cap of %d", len(identities), flowDefinitionListIdentityLimit)
	}
	// tenant-1 was the least recently used idle identity, so it went; tenant-0 is listing and stays.
	if !slices.Contains(identities, "tenant-0") || slices.Contains(identities, "tenant-1") {
		t.Fatalf("kept identities %v; want tenant-0 and not tenant-1", identities)
	}
	close(release)
	if err := <-listing; err != nil {
		t.Fatal(err)
	}
}
