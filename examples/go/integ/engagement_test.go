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
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/examples/go/products/engagement"
	"github.com/superdurable/dex/examples/go/registry"
	"github.com/superdurable/dex/examples/go/shared/service"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/sdk-go/dex/ptr"
)

func TestEngagementStartChannelRPCAndSearch(t *testing.T) {
	ctx := integrationContext(t)
	flowID := newFlowID(t, "engagement")
	input := engagement.EngagementInput{
		EmployerID:  "employer-ci",
		JobSeekerID: "job-seeker-ci",
		Notes:       "created",
	}
	runID, err := integClient.StartFlow(
		ctx,
		registry.Engagement,
		flowID,
		input,
		dex.StartFlowOptions{},
	)
	require.NoError(t, err)
	require.NotEmpty(t, runID)
	var matchedStatus engagement.Status
	require.NoError(t, integClient.WaitForAttributeMatch(
		ctx,
		flowID,
		engagement.EngagementStatus,
		dex.AttributeMatchEqual(engagement.StatusInitiated),
		&matchedStatus,
		dex.WaitForAttributeOptions{},
	))
	require.Equal(t, engagement.StatusInitiated, matchedStatus)

	var description engagement.EngagementDescription
	require.NoError(t, integClient.InvokeRPC(
		ctx,
		flowID,
		registry.Engagement.Describe,
		nil,
		&description,
	))
	require.Equal(t, engagement.StatusInitiated, description.CurrentStatus)
	require.NoError(t, integClient.InvokeRPC(
		ctx,
		flowID,
		registry.Engagement.OptOut,
		nil,
		nil,
	))
	require.Eventually(t, func() bool {
		err = integClient.InvokeRPC(
			ctx,
			flowID,
			registry.Engagement.Describe,
			nil,
			&description,
		)
		return err == nil && strings.Contains(description.Notes, "user opted out of reminders")
	}, 20*time.Second, 200*time.Millisecond, "reminder opt-out failed: %v", err)

	var status engagement.Status
	require.NoError(t, integClient.InvokeRPC(
		ctx,
		flowID,
		registry.Engagement.Decline,
		"declined in integration test",
		&status,
	))
	require.Equal(t, engagement.StatusDeclined, status)
	require.NoError(t, integClient.WaitForAttributeMatch(
		ctx,
		flowID,
		engagement.EngagementStatus,
		dex.AttributeMatchEqual(engagement.StatusDeclined),
		&matchedStatus,
		dex.WaitForAttributeOptions{},
	))
	require.Equal(t, engagement.StatusDeclined, matchedStatus)
	require.NoError(t, integClient.InvokeRPC(
		ctx,
		flowID,
		registry.Engagement.Accept,
		"accepted in integration test",
		&status,
	))
	require.Equal(t, engagement.StatusAccepted, status)

	var searchPage dex.SearchFlowsPage
	require.Eventually(t, func() bool {
		searchPage, err = integClient.SearchFlows(
			ctx,
			"FlowType = 'EngagementFlow' AND "+engagement.StatusSearchKey+" = 'Accepted'",
			100,
			"",
		)
		if err != nil {
			return false
		}
		for _, entry := range searchPage.Flows {
			if entry.FlowID == flowID {
				return true
			}
		}
		return false
	}, 20*time.Second, 200*time.Millisecond, "SearchFlows failed: %v", err)

	result := waitForFlow(t, flowID)
	require.Equal(t, dex.FlowCompleted, result.Status)
	require.Len(t, result.Completions, 1)
	var output string
	require.NoError(t, result.Completions[0].Output.Decode(&output))
	require.Equal(t, "done", output)
}

func TestEngagementTimeoutStopsReminders(t *testing.T) {
	assertEngagementTimeout(t, engagement.StatusTimedOut)
}

func TestEngagementTimeoutPreservesDeclinedStatus(t *testing.T) {
	assertEngagementTimeout(t, engagement.StatusDeclined)
}

func assertEngagementTimeout(t *testing.T, expectedStatus engagement.Status) {
	t.Helper()
	ctx := integrationContext(t)
	flowID := newFlowID(t, "engagement-timeout")
	_, err := integClient.StartFlow(ctx, registry.Engagement, flowID, engagement.EngagementInput{
		EmployerID:  "timeout-employer",
		JobSeekerID: flowID,
	}, dex.StartFlowOptions{})
	require.NoError(t, err)
	require.NoError(t, integClient.WaitForStepCompletion(
		ctx,
		flowID,
		dex.StepExecutionID{StepType: "reminderStep"},
		dex.WaitForStepCompletionOptions{RequestTimeout: 20 * time.Second},
	))
	require.Equal(t, 1, engagementReminderEmails.countForRecipient(flowID))

	if expectedStatus == engagement.StatusDeclined {
		var status engagement.Status
		require.NoError(t, integClient.InvokeRPC(
			ctx, flowID, registry.Engagement.Decline, "declined in integration test", &status,
		))
		require.Equal(t, engagement.StatusDeclined, status)
	}

	require.Eventually(t, func() bool {
		return integClient.SkipTimer(
			ctx,
			flowID,
			dex.StepExecutionID{StepType: "processTimeout"},
			dex.TimerID{Index: ptr.Any(int32(0))},
		) == nil
	}, 10*time.Second, 50*time.Millisecond)
	completionContext, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	result, err := integClient.WaitForFlow(completionContext, flowID, dex.WaitForFlowOptions{NeedsResults: true})
	require.NoError(t, err)
	require.Equal(t, dex.FlowCompleted, result.Status)
	require.Len(t, result.Completions, 1)
	var output string
	require.NoError(t, result.Completions[0].Output.Decode(&output))
	require.Equal(t, "timeout", output)

	var description engagement.EngagementDescription
	require.NoError(t, integClient.InvokeRPC(ctx, flowID, registry.Engagement.Describe, nil, &description))
	require.Equal(t, expectedStatus, description.CurrentStatus)
	require.Equal(t, 1, engagementReminderEmails.countForRecipient(flowID))
}

type engagementReminderEmailRecorder struct {
	service.MyService
	mu                sync.Mutex
	countsByRecipient map[string]int
}

var engagementReminderEmails = &engagementReminderEmailRecorder{
	MyService:         service.NewMyService(),
	countsByRecipient: make(map[string]int),
}

func (recorder *engagementReminderEmailRecorder) SendEmail(recipient, subject, content string) {
	if subject == "Reminder: please respond" {
		recorder.mu.Lock()
		recorder.countsByRecipient[recipient]++
		recorder.mu.Unlock()
	}
	recorder.MyService.SendEmail(recipient, subject, content)
}

func (recorder *engagementReminderEmailRecorder) countForRecipient(recipient string) int {
	recorder.mu.Lock()
	defer recorder.mu.Unlock()
	return recorder.countsByRecipient[recipient]
}
