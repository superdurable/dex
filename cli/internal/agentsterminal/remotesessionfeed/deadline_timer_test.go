// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package remotesessionfeed

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/launchcontract"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
	"github.com/superdurable/dex/sdk-go/dex"
)

// snapshotScript answers snapshot reads in order, then blocks every later
// read until the test ends, as a hung server would.
type snapshotScript struct {
	mutex     sync.Mutex
	snapshots []dexagents.AgentSnapshot
	calls     int
	// isBlocked turns true once a read blocks.
	isBlocked atomic.Bool
	// blocked closes when the first read blocks.
	blocked chan struct{}
}

func newSnapshotScript(snapshots ...dexagents.AgentSnapshot) *snapshotScript {
	return &snapshotScript{snapshots: snapshots, blocked: make(chan struct{})}
}

func (script *snapshotScript) read(ctx context.Context) (dexagents.AgentSnapshot, error) {
	script.mutex.Lock()
	index := script.calls
	script.calls++
	script.mutex.Unlock()
	if index < len(script.snapshots) {
		return script.snapshots[index], nil
	}
	if script.isBlocked.CompareAndSwap(false, true) {
		close(script.blocked)
	}
	<-ctx.Done()
	return dexagents.AgentSnapshot{}, ctx.Err()
}

// runDeadlineFeed runs a feed whose snapshot reads hang far longer than
// every deadline under test.
func runDeadlineFeed(t *testing.T, sessions *fakeSessions) *RemoteSessionFeed {
	feed := NewRemoteSessionFeed(RemoteSessionFeedConfig{
		Sessions: sessions,
		Requests: noLocalRequests{},
		Launch: launchcontract.LaunchDocument{
			Command:      launchcontract.LaunchCommand{Name: "dex-agents-test", Harness: "test"},
			Session:      launchcontract.LaunchSession{FlowType: "Test", SessionID: "session-1"},
			Capabilities: launchcontract.LaunchCapabilities{HasTurnControl: true},
		},
		Timings: FeedTimings{
			SnapshotTimeout: time.Minute, RunningPoll: 20 * time.Millisecond, IdlePoll: 20 * time.Millisecond,
			LockConflictBudget: 200 * time.Millisecond, TurnEndEventWait: 150 * time.Millisecond,
		},
	})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = feed.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return feed
}

// waitForUpdate returns the first update that matches, failing after a few seconds.
func waitForUpdate(t *testing.T, feed *RemoteSessionFeed, matches func(sessionfeed.SessionUpdate) bool) sessionfeed.SessionUpdate {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		update, err := feed.NextSessionUpdate(ctx)
		require.NoError(t, err, "no matching update")
		if matches(update) {
			return update
		}
	}
}

func isInterruptResolved(update sessionfeed.SessionUpdate) bool {
	_, isResolved := update.(sessionfeed.InterruptResolved)
	return isResolved
}

// Record evidence settles a missed approval event while a snapshot read hangs.
func TestUndecidedApprovalSettlesWhileASnapshotReadHangs(t *testing.T) {
	script := newSnapshotScript(
		*foreignSnapshot(foreignRecord(dexagents.ToolCallStatusAwaitingApproval, ""), foreignApproval),
		*foreignSnapshot(foreignRecord(dexagents.ToolCallStatusApproved, "")))
	feed := runDeadlineFeed(t, &fakeSessions{getSnapshot: script.read})
	resolved := waitForUpdate(t, feed, isInterruptResolved)
	require.True(t, script.isBlocked.Load(), "the read still hangs")
	require.Equal(t, sessionfeed.InterruptResolved{InterruptID: "call-1", Resolution: sessionfeed.InterruptApproved, ResolvedBy: otherClientOrigin}, resolved)
}

// A known turn end closes an undecided approval at its deadline while snapshot reads hang.
func TestUndecidedApprovalClosesAfterItsTurnEndsWhileReadsHang(t *testing.T) {
	awaitingApproval := foreignRecord(dexagents.ToolCallStatusAwaitingApproval, "")
	script := newSnapshotScript(*foreignSnapshot(awaitingApproval, foreignApproval), *foreignSnapshot(awaitingApproval))
	var isEventSent atomic.Bool
	sessions := &fakeSessions{getSnapshot: script.read, readEvent: func(ctx context.Context) (dexagents.AgentEvent, dex.StreamMessage, error) {
		select {
		case <-script.blocked:
		case <-ctx.Done():
			return dexagents.AgentEvent{}, dex.StreamMessage{}, ctx.Err()
		}
		if isEventSent.CompareAndSwap(false, true) {
			return endEvent("turn-1", "turn_failed", `{"error":"boom"}`), dex.StreamMessage{}, nil
		}
		<-ctx.Done()
		return dexagents.AgentEvent{}, dex.StreamMessage{}, ctx.Err()
	}}
	feed := runDeadlineFeed(t, sessions)
	resolved := waitForUpdate(t, feed, isInterruptResolved)
	require.True(t, script.isBlocked.Load(), "the read still hangs")
	require.Equal(t, sessionfeed.InterruptResolved{InterruptID: "call-1", Resolution: sessionfeed.InterruptWithdrawn}, resolved)
}

// A next-turn snapshot held for a missed end event replays at the deadline while reads hang.
func TestHeldNextTurnReplaysAtTheTurnEndDeadlineWhileReadsHang(t *testing.T) {
	script := newSnapshotScript(
		snapshotOf(runningState("turn-1", 0), message(1, "turn-1", dexagents.MessageRoleUser, "a")),
		snapshotOf(runningState("turn-2", 1),
			message(1, "turn-1", dexagents.MessageRoleUser, "a"),
			message(2, "turn-2", dexagents.MessageRoleUser, "b")))
	feed := runDeadlineFeed(t, &fakeSessions{getSnapshot: script.read})
	waitForUpdate(t, feed, func(update sessionfeed.SessionUpdate) bool {
		started, isStarted := update.(sessionfeed.TurnStarted)
		return isStarted && started.TurnID == "turn-1"
	})
	waitForUpdate(t, feed, func(update sessionfeed.SessionUpdate) bool {
		ended, isEnded := update.(sessionfeed.TurnEnded)
		return isEnded && ended.TurnID == "turn-1"
	})
	waitForUpdate(t, feed, func(update sessionfeed.SessionUpdate) bool {
		started, isStarted := update.(sessionfeed.TurnStarted)
		return isStarted && started.TurnID == "turn-2"
	})
	require.True(t, script.isBlocked.Load(), "the read still hangs")
}
