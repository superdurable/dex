// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Command agent-session serves a scripted Dex Agents session Flow and starts one
// two-turn session, so Dex Web's Conversation tab has content. It keeps serving
// as a Worker until it is stopped.
//
// -approval-turn adds a refund turn that waits for approval. -key-file encrypts
// every session value. -message-window archives older messages early.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/agentstest"
	"github.com/superdurable/dex/agents/go/core/builtinloop"
	"github.com/superdurable/dex/sdk-go/dex"
	"github.com/superdurable/dex/web/scripts/local-demo/demoworker"
)

// demoAgentFlowType must match flow.name in the session graph that run.sh writes.
const demoAgentFlowType = "DemoAgent"

const (
	turnTimeout       = 60 * time.Second
	turnPollInterval  = 200 * time.Millisecond
	firstUserMessage  = "Hello, who are you?"
	secondUserMessage = "Where is my order?"
	refundUserMessage = "Please refund order 42"
)

func main() {
	if err := run(); err != nil {
		log.Fatal(err)
	}
}

func run() error {
	sessionID := flag.String("session-id", fmt.Sprintf("demo-agent-session-%d", time.Now().Unix()),
		"Flow ID of the session to start")
	blobCacheDir := flag.String("blob-cache-dir", "", "BlobCache directory; empty uses a temporary directory")
	keyFile := flag.String("key-file", "", "payload key file, as dexcli codec-server keygen writes it; empty stores plaintext")
	isApprovalTurn := flag.Bool("approval-turn", false, "after two turns, ask for a refund that waits for approval")
	messageWindow := flag.Int64("message-window", 0, "most messages in the AgentMessages window; 0 keeps the default")
	flag.Parse()

	encryption, err := payloadEncryption(*keyFile)
	if err != nil {
		return err
	}
	flow, err := newDemoAgentSessionFlow(*isApprovalTurn, *messageWindow)
	if err != nil {
		return err
	}
	registry, err := dex.NewRegistry([]dex.Flow{flow})
	if err != nil {
		return err
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	demo := demoSession{flow: flow, sessionID: *sessionID, isApprovalTurn: *isApprovalTurn}
	return demoworker.Serve(ctx, registry, *blobCacheDir, encryption, demo.start)
}

// demoSession starts the scripted session once the Worker serves its Flow.
type demoSession struct {
	flow           *dexagents.AgentSessionFlow
	sessionID      string
	isApprovalTurn bool
}

// start runs two turns, then the refund turn when isApprovalTurn is set.
func (demo demoSession) start(ctx context.Context, client *dex.Client) error {
	sessions := dexagents.NewAgentSessionClient(client, demo.flow)
	options := dex.StartFlowOptions{}
	if demo.isApprovalTurn {
		// The agent inbox finds a session by the Step it waits in.
		searchMode := dex.SearchActiveStepsWithWaitFor
		options.ConfigOverride = &dex.FlowConfig{ActiveStepSearchMode: &searchMode}
	}
	if err := startTwoTurnSession(ctx, sessions, demo.sessionID, options); err != nil {
		return err
	}
	if !demo.isApprovalTurn {
		return nil
	}
	return askForRefund(ctx, sessions, demo.sessionID)
}

// payloadEncryption encrypts with the keys in keyFile; an empty keyFile stores plaintext.
func payloadEncryption(keyFile string) (dex.PayloadEncryptionOptions, error) {
	if keyFile == "" {
		return dex.PayloadEncryptionOptions{}, nil
	}
	keys, err := dex.NewFilePayloadEncryptionKeyProvider(keyFile)
	if err != nil {
		return dex.PayloadEncryptionOptions{}, err
	}
	codec, err := dex.NewAESGCMPayloadCodec(keys, dex.AESGCMPayloadCodecOptions{})
	if err != nil {
		return dex.PayloadEncryptionOptions{}, err
	}
	return dex.PayloadEncryptionOptions{Codec: codec}, nil
}

// newDemoAgentSessionFlow builds a session Flow whose scripted model answers without a network call.
func newDemoAgentSessionFlow(isApprovalTurn bool, messageWindow int64) (*dexagents.AgentSessionFlow, error) {
	lookupOrder, err := builtinloop.NewFunctionTool(
		"lookup_order",
		"Look up an order by its ID.",
		json.RawMessage(`{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"]}`),
		dexagents.ToolEffectRead,
		func(_ context.Context, _ json.RawMessage, _ builtinloop.ToolCallContext) (string, error) {
			return "order 42: shipped, arrives Friday", nil
		})
	if err != nil {
		return nil, err
	}
	tools := []*builtinloop.FunctionTool{lookupOrder}
	respond := replyToLatestUserMessage
	if isApprovalTurn {
		issueRefund, err := newIssueRefundTool()
		if err != nil {
			return nil, err
		}
		tools = append(tools, issueRefund)
		respond = replyWithRefund
	}
	model := agentstest.NewScriptedModelClient(respond)
	definition, err := builtinloop.NewAgentDefinition("demo", "You are a demo agent.", model,
		builtinloop.WithFunctionTools(tools...))
	if err != nil {
		return nil, err
	}
	var sessionOptions []dexagents.AgentSessionOption
	if messageWindow > 0 {
		sessionOptions = append(sessionOptions,
			dexagents.WithMessageWindowSize(messageWindow), dexagents.WithMessageChunkSize(max(1, messageWindow/2)))
	}
	return builtinloop.NewBuiltinAgentSessionFlow(definition, demoAgentFlowType, sessionOptions...)
}

// newIssueRefundTool is a non-idempotent write, so each call waits for approval.
func newIssueRefundTool() (*builtinloop.FunctionTool, error) {
	return builtinloop.NewFunctionTool(
		"issue_refund",
		"Refund an order by its ID.",
		json.RawMessage(`{"type":"object","properties":{"order_id":{"type":"string"}},"required":["order_id"]}`),
		dexagents.ToolEffectNonIdempotentWrite,
		func(_ context.Context, _ json.RawMessage, _ builtinloop.ToolCallContext) (string, error) {
			return "order 42: refunded", nil
		})
}

// replyToLatestUserMessage calls lookup_order for an order question and echoes anything else.
func replyToLatestUserMessage(request builtinloop.ModelRequest) (agentstest.ScriptedModelReply, error) {
	userTexts := agentstest.UserTexts(request)
	if len(userTexts) == 0 {
		return agentstest.ScriptedModelReply{Text: "How can I help?"}, nil
	}
	latest := userTexts[len(userTexts)-1]
	if !strings.Contains(latest, "order") {
		return agentstest.ScriptedModelReply{Text: "You said: " + latest}, nil
	}
	toolResults := agentstest.ToolResults(request)
	if len(toolResults) == 0 {
		reasoning := "The user asks about an order; I will look it up."
		return agentstest.ScriptedModelReply{
			Reasoning: &reasoning,
			ToolCalls: []agentstest.ScriptedToolCall{{ToolName: "lookup_order", Arguments: `{"order_id": "42"}`}},
		}, nil
	}
	return agentstest.ScriptedModelReply{Text: "Your order is: " + toolResults[0].Output}, nil
}

// replyWithRefund calls issue_refund for a refund request and answers anything else as replyToLatestUserMessage.
func replyWithRefund(request builtinloop.ModelRequest) (agentstest.ScriptedModelReply, error) {
	userTexts := agentstest.UserTexts(request)
	if len(userTexts) == 0 || !strings.Contains(userTexts[len(userTexts)-1], "refund") {
		return replyToLatestUserMessage(request)
	}
	toolResults := agentstest.ToolResults(request)
	if len(toolResults) == 0 {
		return agentstest.ScriptedModelReply{
			ToolCalls: []agentstest.ScriptedToolCall{{ToolName: "issue_refund", Arguments: `{"order_id": "42"}`}},
		}, nil
	}
	return agentstest.ScriptedModelReply{Text: "Refund result: " + toolResults[0].Output}, nil
}

// startTwoTurnSession sends the second message only after the first turn finished, so each turn stays separate.
func startTwoTurnSession(
	ctx context.Context,
	sessions *dexagents.AgentSessionClient,
	sessionID string,
	options dex.StartFlowOptions,
) error {
	firstMessage := firstUserMessage
	runID, err := sessions.StartSession(ctx, sessionID, &firstMessage, options)
	if err != nil {
		return fmt.Errorf("start session %s: %w", sessionID, err)
	}
	fmt.Println("SESSION", sessionID, "RUN", runID)
	if err := waitForTurnCount(ctx, sessions, sessionID, 1); err != nil {
		return err
	}
	isQueued, err := sessions.SendUserMessage(ctx, sessionID, secondUserMessage)
	if err != nil {
		return fmt.Errorf("send second message to session %s: %w", sessionID, err)
	}
	if !isQueued {
		return fmt.Errorf("session %s did not queue the second message", sessionID)
	}
	if err := waitForTurnCount(ctx, sessions, sessionID, 2); err != nil {
		return err
	}
	fmt.Println("SESSION", sessionID, "finished two turns")
	return nil
}

// askForRefund starts a third turn whose issue_refund call waits for approval, and returns once it waits.
func askForRefund(ctx context.Context, sessions *dexagents.AgentSessionClient, sessionID string) error {
	isQueued, err := sessions.SendUserMessage(ctx, sessionID, refundUserMessage)
	if err != nil {
		return fmt.Errorf("send refund message to session %s: %w", sessionID, err)
	}
	if !isQueued {
		return fmt.Errorf("session %s did not queue the refund message", sessionID)
	}
	waitCtx, cancel := context.WithTimeout(ctx, turnTimeout)
	defer cancel()
	ticker := time.NewTicker(turnPollInterval)
	defer ticker.Stop()
	for {
		snapshot, err := sessions.GetAgentSnapshot(waitCtx, sessionID)
		if err != nil {
			return fmt.Errorf("read snapshot of session %s: %w", sessionID, err)
		}
		if len(snapshot.PendingInterrupts) > 0 {
			fmt.Println("SESSION", sessionID, "waits for approval")
			return nil
		}
		select {
		case <-waitCtx.Done():
			return fmt.Errorf("wait for the refund approval of session %s: %w", sessionID, waitCtx.Err())
		case <-ticker.C:
		}
	}
}

func waitForTurnCount(ctx context.Context, sessions *dexagents.AgentSessionClient, sessionID string, turnCount int64) error {
	waitCtx, cancel := context.WithTimeout(ctx, turnTimeout)
	defer cancel()
	ticker := time.NewTicker(turnPollInterval)
	defer ticker.Stop()
	for {
		snapshot, err := sessions.GetAgentSnapshot(waitCtx, sessionID)
		if err != nil {
			return fmt.Errorf("read snapshot of session %s: %w", sessionID, err)
		}
		if snapshot.State != nil && snapshot.State.TurnCount >= turnCount {
			return nil
		}
		select {
		case <-waitCtx.Done():
			return fmt.Errorf("wait for turn %d of session %s: %w", turnCount, sessionID, waitCtx.Err())
		case <-ticker.C:
		}
	}
}
