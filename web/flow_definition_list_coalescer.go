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
		if isContextError(call.err) && !isLeader && ctx.Err() == nil {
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

func isContextError(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

// flowDefinitionListCoalescers shares one coalescer per Flow definition cache identity across an embedded
// site's requests. The identity is the authorization scope, so only equal identities share a listing.
type flowDefinitionListCoalescers struct {
	mutex      sync.Mutex
	byIdentity map[string]*flowDefinitionListCoalescer
}

func newFlowDefinitionListCoalescers() *flowDefinitionListCoalescers {
	return &flowDefinitionListCoalescers{byIdentity: make(map[string]*flowDefinitionListCoalescer)}
}

// coalescerFor returns the shared coalescer of identity, or nil for an empty identity or nil coalescers.
func (coalescers *flowDefinitionListCoalescers) coalescerFor(identity string) *flowDefinitionListCoalescer {
	if coalescers == nil || identity == "" {
		return nil
	}
	coalescers.mutex.Lock()
	defer coalescers.mutex.Unlock()
	coalescer, ok := coalescers.byIdentity[identity]
	if !ok {
		coalescer = newFlowDefinitionListCoalescer()
		coalescers.byIdentity[identity] = coalescer
	}
	return coalescer
}
