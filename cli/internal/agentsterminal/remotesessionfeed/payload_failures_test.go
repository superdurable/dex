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
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/cli/internal/agentsterminal/launchcontract"
	"github.com/superdurable/dex/cli/internal/agentsterminal/sessionfeed"
	"github.com/superdurable/dex/sdk-go/dex"
)

const (
	wrongKeyGuidance = "the payload key file cannot decrypt or encrypt a session value " +
		"(authentication_failed, key ID k1). Use the key file that encrypted the session; " +
		"dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it"
	wrongKeyNotice      = "Cannot read the session: " + wrongKeyGuidance + "."
	liveOutputOffNotice = "Live output is off: an event cannot be decrypted. The chat updates from the session record."
)

func wrongKeyError() error {
	return fmt.Errorf("read the snapshot: %w", &dex.PayloadDecodeError{Category: dex.PayloadErrorAuthenticationFailed, KeyID: "k1"})
}

// newEncryptedLoop is a loop over a harness whose launch names a key file.
func newEncryptedLoop(t *testing.T, harness *modelHarness) *sessionLoop {
	harness.feed.launch.Dex.PayloadCodec = &launchcontract.DexPayloadCodec{KeyFile: "/home/user/.dex/payload-keys.json"}
	loop := newSessionLoop(harness.feed)
	loop.ctx = context.Background()
	loop.refreshTimer = time.NewTimer(time.Hour)
	t.Cleanup(func() { loop.refreshTimer.Stop() })
	loop.model = newSessionModel(harness.feed, "session-1", 0, false)
	return loop
}

// After a timeout notice, an undecryptable value still shows its guidance once, without the path.
func TestUndecryptableSnapshotAfterATimeoutShowsTheGuidanceOnce(t *testing.T) {
	harness := newModelHarness(t)
	loop := newEncryptedLoop(t, harness)
	loop.applyFetchFailure(context.DeadlineExceeded)
	loop.applyFetchFailure(wrongKeyError())
	loop.applyFetchFailure(wrongKeyError())
	notices := updatesOfType[sessionfeed.NoticeRaised](harness.drain())
	require.Equal(t, []string{
		"Session not loaded yet: the Worker is busy or unreachable. Retrying.",
		wrongKeyNotice,
	}, noticeTexts(notices))
	require.Equal(t, sessionfeed.NoticeSeverityError, notices[1].Severity)
	require.NotContains(t, notices[1].Text, "payload-keys.json")
}

// A loaded session whose remote values change key shows the guidance once.
func TestUndecryptableSnapshotAfterTheSessionLoadedShowsTheGuidanceOnce(t *testing.T) {
	harness := newModelHarness(t)
	loop := newEncryptedLoop(t, harness)
	loop.model.isLoaded = true
	loop.applyFetchFailure(wrongKeyError())
	loop.applyFetchFailure(wrongKeyError())
	require.Equal(t, []string{wrongKeyNotice}, noticeTexts(updatesOfType[sessionfeed.NoticeRaised](harness.drain())))
}

// An undecryptable event stops live output and shows the guidance once, not silent retries.
func TestUndecryptableEventStopsLiveOutputWithTheGuidance(t *testing.T) {
	sessions := &fakeSessions{listEvents: func(int32, string) (dex.StreamMessagesPage[dexagents.AgentEvent], error) {
		return dex.StreamMessagesPage[dexagents.AgentEvent]{}, wrongKeyError()
	}}
	feed := followEventsFeed(sessions)
	feed.launch.Dex.PayloadCodec = &launchcontract.DexPayloadCodec{KeyFile: "/home/user/.dex/payload-keys.json"}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	go followAgentEvents(ctx, feed, "session-1", 1)
	var input loopInput
	select {
	case input = <-feed.inputs:
	case <-ctx.Done():
		t.Fatal("the undecryptable event was retried silently")
	}
	undecryptable, isUndecryptable := input.(eventsUndecryptable)
	require.True(t, isUndecryptable, "got %T", input)
	require.Equal(t, wrongKeyGuidance, undecryptable.failure)
}

// Undecryptable events with a readable snapshot name live output, not the
// session, and say live output is off.
func TestUndecryptableEventsWithAReadableSnapshot(t *testing.T) {
	harness := newModelHarness(t)
	loop := newEncryptedLoop(t, harness)
	loop.model.isLoaded = true
	loop.handleInput(eventsUndecryptable{epoch: loop.model.epoch, failure: wrongKeyGuidance})
	require.False(t, loop.model.isEventsAvailable)
	require.Equal(t, []string{"Cannot read live output: " + wrongKeyGuidance + ".", liveOutputOffNotice},
		noticeTexts(updatesOfType[sessionfeed.NoticeRaised](harness.drain())))
	// A later undecryptable snapshot repeats no guidance.
	loop.applyFetchFailure(wrongKeyError())
	require.Empty(t, updatesOfType[sessionfeed.NoticeRaised](harness.drain()))
}

// After the snapshot showed the guidance, undecryptable events still say live output is off.
func TestUndecryptableEventsAfterTheSnapshotGuidance(t *testing.T) {
	harness := newModelHarness(t)
	loop := newEncryptedLoop(t, harness)
	loop.model.isLoaded = true
	loop.applyFetchFailure(wrongKeyError())
	loop.handleInput(eventsUndecryptable{epoch: loop.model.epoch, failure: wrongKeyGuidance})
	require.False(t, loop.model.isEventsAvailable)
	require.Equal(t, []string{wrongKeyNotice, liveOutputOffNotice}, noticeTexts(updatesOfType[sessionfeed.NoticeRaised](harness.drain())))
}
