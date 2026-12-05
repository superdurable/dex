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
	"slices"
	"sync"
	"time"
)

// flowDefinitionListReuseDuration is how long a successful list answers later requests without a new RPC.
const flowDefinitionListReuseDuration = time.Second

// flowDefinitionListCoalescer shares one ListFlowDefinitions listing between concurrent requests and reuses a
// successful one for flowDefinitionListReuseDuration. A failed listing is never reused.
type flowDefinitionListCoalescer struct {
	mutex    sync.Mutex
	inFlight *flowDefinitionListCall
	// reusable is the last successful listing; nil when none succeeded or the last one failed.
	reusable    []listedFlowDefinition
	reusableAt  time.Time
	currentTime func() time.Time
}

type flowDefinitionListCall struct {
	done   chan struct{}
	listed []listedFlowDefinition
	err    error
	// hasLeaderRequestEnded is true when the leader's request ended before its listing answered, so err may
	// come from that end, whatever status the RPC reported.
	hasLeaderRequestEnded bool
}

// flowDefinitionListSharing lists Flow types through list, sharing the listing with other requests where it may.
type flowDefinitionListSharing interface {
	listFlowTypes(ctx context.Context, list func(context.Context) ([]listedFlowDefinition, error)) ([]listedFlowDefinition, error)
}

func newFlowDefinitionListCoalescer() *flowDefinitionListCoalescer {
	return &flowDefinitionListCoalescer{currentTime: time.Now}
}

// listFlowTypes returns a listing that started at most flowDefinitionListReuseDuration ago, calling list when
// none did. Callers must not modify the returned slice's elements; each gets its own slice.
func (coalescer *flowDefinitionListCoalescer) listFlowTypes(
	ctx context.Context, list func(context.Context) ([]listedFlowDefinition, error),
) ([]listedFlowDefinition, error) {
	for {
		call, isLeader, reused := coalescer.join()
		if reused != nil {
			return slices.Clone(reused), nil
		}
		if isLeader {
			coalescer.run(ctx, call, list)
		}
		select {
		case <-call.done:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		// The leader's request ended, not the listing; a caller still waiting lists again for itself.
		if call.err != nil && call.hasLeaderRequestEnded && !isLeader && ctx.Err() == nil {
			continue
		}
		return slices.Clone(call.listed), call.err
	}
}

// join returns a reusable listing, or the call in flight, or a new call that the caller leads.
func (coalescer *flowDefinitionListCoalescer) join() (*flowDefinitionListCall, bool, []listedFlowDefinition) {
	coalescer.mutex.Lock()
	defer coalescer.mutex.Unlock()
	if coalescer.reusable != nil && coalescer.currentTime().Sub(coalescer.reusableAt) < flowDefinitionListReuseDuration {
		return nil, false, coalescer.reusable
	}
	if coalescer.inFlight != nil {
		return coalescer.inFlight, false, nil
	}
	call := &flowDefinitionListCall{done: make(chan struct{})}
	coalescer.inFlight = call
	return call, true, nil
}

func (coalescer *flowDefinitionListCoalescer) run(
	ctx context.Context, call *flowDefinitionListCall, list func(context.Context) ([]listedFlowDefinition, error),
) {
	startedAt := coalescer.currentTime()
	defer close(call.done)
	call.listed, call.err = list(ctx)
	call.hasLeaderRequestEnded = ctx.Err() != nil
	coalescer.mutex.Lock()
	defer coalescer.mutex.Unlock()
	coalescer.inFlight = nil
	coalescer.reusable = nil
	if call.err == nil {
		// Reuse counts from the start, so no answer is older than the window when it is served.
		coalescer.reusable = slices.Clone(call.listed)
		if coalescer.reusable == nil {
			coalescer.reusable = []listedFlowDefinition{}
		}
		coalescer.reusableAt = startedAt
	}
}

// flowDefinitionListIdentityLimit caps how many cache identities keep a coalescer at once.
const flowDefinitionListIdentityLimit = 256

// flowDefinitionListCoalescers shares one coalescer per Flow definition cache identity across an embedded
// site's requests. The identity is the authorization scope, so only equal identities share a listing.
// A coalescer is created on an identity's first listing. Cleanup runs only on a later acquire: it drops idle
// identities a reuse window after their last request ended, and past flowDefinitionListIdentityLimit the least
// recently used idle one. Until then up to that many idle identities and their last listings stay in memory.
type flowDefinitionListCoalescers struct {
	mutex       sync.Mutex
	byIdentity  map[string]*flowDefinitionListIdentity
	currentTime func() time.Time
}

type flowDefinitionListIdentity struct {
	coalescer      *flowDefinitionListCoalescer
	activeRequests int
	lastUsedAt     time.Time
}

func newFlowDefinitionListCoalescers() *flowDefinitionListCoalescers {
	return &flowDefinitionListCoalescers{
		byIdentity:  make(map[string]*flowDefinitionListIdentity),
		currentTime: time.Now,
	}
}

// identityFlowDefinitionLists shares listings between the requests of one cache identity.
type identityFlowDefinitionLists struct {
	coalescers *flowDefinitionListCoalescers
	identity   string
}

func (lists identityFlowDefinitionLists) listFlowTypes(
	ctx context.Context, list func(context.Context) ([]listedFlowDefinition, error),
) ([]listedFlowDefinition, error) {
	coalescer, release := lists.coalescers.acquire(lists.identity)
	defer release()
	return coalescer.listFlowTypes(ctx, list)
}

// listsFor returns the listing sharing of identity, or nil for an empty identity or nil coalescers. It creates
// nothing until a request lists.
func (coalescers *flowDefinitionListCoalescers) listsFor(identity string) flowDefinitionListSharing {
	if coalescers == nil || identity == "" {
		return nil
	}
	return identityFlowDefinitionLists{coalescers: coalescers, identity: identity}
}

// acquire returns the coalescer of identity and a release to call once the listing returns. When every kept
// identity is listing at the cap, it returns a private coalescer instead.
func (coalescers *flowDefinitionListCoalescers) acquire(identity string) (*flowDefinitionListCoalescer, func()) {
	coalescers.mutex.Lock()
	defer coalescers.mutex.Unlock()
	now := coalescers.currentTime()
	coalescers.dropExpiredIdentities(now)
	entry, ok := coalescers.byIdentity[identity]
	if !ok {
		if len(coalescers.byIdentity) >= flowDefinitionListIdentityLimit && !coalescers.dropLeastRecentlyUsedIdleIdentity() {
			return newFlowDefinitionListCoalescer(), func() {}
		}
		coalescer := newFlowDefinitionListCoalescer()
		coalescer.currentTime = coalescers.currentTime
		entry = &flowDefinitionListIdentity{coalescer: coalescer, lastUsedAt: now}
		coalescers.byIdentity[identity] = entry
	}
	entry.activeRequests++
	return entry.coalescer, func() {
		coalescers.mutex.Lock()
		defer coalescers.mutex.Unlock()
		entry.activeRequests--
		entry.lastUsedAt = coalescers.currentTime()
	}
}

// dropExpiredIdentities drops identities idle for a reuse window since their last request ended. Their listing
// started before that request, so it can no longer be reused.
func (coalescers *flowDefinitionListCoalescers) dropExpiredIdentities(now time.Time) {
	for identity, entry := range coalescers.byIdentity {
		if entry.activeRequests == 0 && now.Sub(entry.lastUsedAt) >= flowDefinitionListReuseDuration {
			delete(coalescers.byIdentity, identity)
		}
	}
}

// dropLeastRecentlyUsedIdleIdentity reports whether it dropped an identity; one listing now is never dropped.
func (coalescers *flowDefinitionListCoalescers) dropLeastRecentlyUsedIdleIdentity() bool {
	oldest := ""
	for identity, entry := range coalescers.byIdentity {
		if entry.activeRequests == 0 && (oldest == "" || entry.lastUsedAt.Before(coalescers.byIdentity[oldest].lastUsedAt)) {
			oldest = identity
		}
	}
	if oldest == "" {
		return false
	}
	delete(coalescers.byIdentity, oldest)
	return true
}
