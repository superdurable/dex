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

// Command sandbox-coding-agent runs one turn of the sandbox coding agent, whose tools run in a Daytona sandbox.
//
//	DAYTONA_API_KEY=... OPENAI_API_KEY=... go run ./cmd/sandbox-coding-agent "Write hello.py and run it"
//	go run ./cmd/sandbox-coding-agent --session-id ID "Now add a test"
//
// The second form continues a session in the same sandbox, which the session's
// Flow ID names. DEX_SANDBOX_AGENT_MODEL picks the OpenAI model (gpt-5-mini).
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/openai/openai-go/v3"
	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/openaimodel"
	"github.com/superdurable/dex/sdk-go/dex"
	"go.daytona.com/sdk/v2"

	"github.com/superdurable/dex/examples/go/agent-harnesses/harnessconfig"
	"github.com/superdurable/dex/examples/go/agent-harnesses/quickstart"
	"github.com/superdurable/dex/examples/go/agent-harnesses/sandboxagent"
)

const (
	defaultModel = "gpt-5-mini"
	// The time a running tool call gets to finish after Ctrl+C.
	workerDrainTimeout = 30 * time.Second
)

func main() {
	flags := flag.NewFlagSet("sandbox-coding-agent", flag.ExitOnError)
	sessionID := flags.String("session-id", "", "continue this session instead of starting one")
	_ = flags.Parse(os.Args[1:])
	if flags.NArg() != 1 {
		fmt.Fprintln(os.Stderr, `usage: sandbox-coding-agent [--session-id ID] "message"`)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, *sessionID, flags.Arg(0)); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, sessionID string, message string) (err error) {
	config, err := harnessconfig.ConfigFromEnvironment()
	if err != nil {
		return err
	}
	if os.Getenv("OPENAI_API_KEY") == "" {
		return errors.New("set OPENAI_API_KEY for the model and DAYTONA_API_KEY for the sandbox")
	}
	daytonaClient, err := daytona.New()
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, daytonaClient.Close()) }()
	model := os.Getenv("DEX_SANDBOX_AGENT_MODEL")
	if model == "" {
		model = defaultModel
	}
	sessionFlow, err := sandboxagent.NewSandboxCodingAgentFlow(
		sandboxagent.NewDaytonaWorkspaces(daytonaClient),
		openaimodel.NewResponsesModelClient(openai.NewClient(), model),
	)
	if err != nil {
		return err
	}
	app, err := quickstart.StartQuickStartApp(ctx, sessionFlow, config.FlowServiceAddress, config.BlobCacheDir)
	if err != nil {
		return err
	}
	defer func() {
		drainContext, cancel := context.WithTimeout(context.Background(), workerDrainTimeout)
		defer cancel()
		err = errors.Join(err, app.Stop(drainContext))
	}()
	if sessionID == "" {
		sessionID = "sandbox-coding-agent-" + randomHex()
		if _, err := app.Sessions.StartSession(ctx, sessionID, nil, dex.StartFlowOptions{}); err != nil {
			return err
		}
	}
	fmt.Println("Session " + sessionID)
	replies, err := quickstart.RunTurn(ctx, app.Sessions, sessionID, &message, rejectApproval)
	if err != nil {
		return err
	}
	for _, reply := range replies {
		fmt.Println("Agent: " + reply)
	}
	return nil
}

// rejectApproval answers an approval that never comes: every sandbox tool runs without one.
func rejectApproval(_ context.Context, _ dexagents.AgentInterrupt) (bool, error) {
	return false, nil
}

func randomHex() string {
	buffer := make([]byte, 4)
	_, _ = rand.Read(buffer)
	return hex.EncodeToString(buffer)
}
