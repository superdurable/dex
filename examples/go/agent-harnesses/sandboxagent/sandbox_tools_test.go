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

// The tool tests need no server. TestSandboxCodingAgentSessions runs against the
// Dex server at DEX_FLOW_SERVICE_ADDRESS, and fails without one unless
// DEX_EXAMPLES_ALLOW_SKIP=1. No test needs a Daytona account.
package sandboxagent_test

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/agentstest"
	"github.com/superdurable/dex/agents/go/core/builtinloop"
	"github.com/superdurable/dex/sdk-go/dex"

	"github.com/superdurable/dex/examples/go/agent-harnesses/quickstart"
	"github.com/superdurable/dex/examples/go/agent-harnesses/sandboxagent"
)

const turnTimeout = 90 * time.Second

func TestToolsReuseOneSandboxPerFlowID(t *testing.T) {
	workspaces := NewInMemoryWorkspaces()
	tools := sandboxTools(t, workspaces)

	invoke(t, tools, sandboxagent.WriteFileToolName, `{"path": "src/hello.py", "content": "print(1)"}`, toolCall("session-a", "1"))
	read := invoke(t, tools, sandboxagent.ReadFileToolName, `{"path": "src/hello.py"}`, toolCall("session-a", "2"))
	if read["content"] != "print(1)" || read["truncated"] != false || read["size_bytes"] != float64(8) {
		t.Fatalf("read_file = %v, want the written file", read)
	}
	listed := invoke(t, tools, sandboxagent.ListFilesToolName, `{"path": "src"}`, toolCall("session-a", "3"))
	if entries, _ := json.Marshal(listed["entries"]); !strings.Contains(string(entries), `"name":"hello.py"`) {
		t.Fatalf("list_files = %v, want hello.py", listed)
	}
	if opens := workspaces.workspace("session-a").opens; opens != 3 {
		t.Fatalf("session-a opened its sandbox %d times, want 3", opens)
	}

	_, err := tools[sandboxagent.ReadFileToolName].Invoke(context.Background(), `{"path": "src/hello.py"}`, toolCall("session-b", "1"))
	var toolError *dexagents.ToolExecutionError
	if !errors.As(err, &toolError) {
		t.Fatalf("session-b read_file error = %v, want a missing file the model sees", err)
	}
	if names := workspaces.SandboxNames(); !slices.Equal(names, []string{"session-a", "session-b"}) {
		t.Fatalf("sandboxes = %q, want one per Flow ID", names)
	}
}

func TestReadFileRefusesAbsolutePathsAndEscapes(t *testing.T) {
	tools := sandboxTools(t, NewInMemoryWorkspaces())
	for _, filePath := range []string{"../../../etc/passwd", "/home/daytona/workspace/notes.txt"} {
		_, err := tools[sandboxagent.ReadFileToolName].Invoke(context.Background(), `{"path": "`+filePath+`"}`, toolCall("session-a", "1"))
		var toolError *dexagents.ToolExecutionError
		if !errors.As(err, &toolError) || !strings.Contains(toolError.Message, "relative to the workspace root") {
			t.Fatalf("%s error = %v, want a relative path error", filePath, err)
		}
	}
}

func TestRunCommandKeepsTheLastBytesOfLongOutput(t *testing.T) {
	tools := sandboxTools(t, NewInMemoryWorkspaces())
	long := strings.Repeat("x", sandboxagent.MaxCommandStreamBytes) + "end"
	result := invoke(t, tools, sandboxagent.RunCommandToolName, `{"command": "echo `+long+`"}`, toolCall("session-a", "1"))
	stdout, _ := result["stdout"].(string)
	if !strings.HasPrefix(stdout, sandboxagent.TruncatedOutputPrefix) || !strings.HasSuffix(stdout, "end\n") ||
		len(stdout) != len(sandboxagent.TruncatedOutputPrefix)+sandboxagent.MaxCommandStreamBytes {
		t.Fatalf("stdout starts %q and has %d bytes, want the last 32 KiB after the prefix", stdout[:40], len(stdout))
	}
}

func TestToolSchemasRefuseUnknownArguments(t *testing.T) {
	tools := sandboxTools(t, NewInMemoryWorkspaces())
	for name, tool := range tools {
		var schema struct {
			AdditionalProperties *bool `json:"additionalProperties"`
		}
		if err := json.Unmarshal(tool.Definition().Parameters, &schema); err != nil {
			t.Fatal(err)
		}
		if schema.AdditionalProperties == nil || *schema.AdditionalProperties {
			t.Errorf("%s schema allows unknown arguments", name)
		}
	}
	_, err := tools[sandboxagent.ReadFileToolName].Invoke(context.Background(), `{"path": "a", "mode": "x"}`, toolCall("session-a", "1"))
	var toolError *dexagents.ToolExecutionError
	if !errors.As(err, &toolError) {
		t.Fatalf("unknown argument error = %v, want one the model sees", err)
	}
}

func TestRunCommandReturnsANonZeroExitCodeAsAResult(t *testing.T) {
	tools := sandboxTools(t, NewInMemoryWorkspaces())
	result := invoke(t, tools, sandboxagent.RunCommandToolName, `{"command": "exit 3"}`, toolCall("session-a", "1"))
	if result["exit_code"] != float64(3) || result["stderr"] != "failed\n" || result["timed_out"] != false {
		t.Fatalf("run_command = %v, want exit code 3", result)
	}
}

func TestStartCommandThenReadCommandOutputReportsRunningThenFinished(t *testing.T) {
	workspaces := NewInMemoryWorkspaces()
	tools := sandboxTools(t, workspaces)
	started := invoke(t, tools, sandboxagent.StartCommandToolName, `{"command": "make build"}`, toolCall("session-a", "1"))
	commandID, _ := started["command_id"].(string)
	if commandID == "" {
		t.Fatalf("start_command = %v, want a command ID", started)
	}
	arguments := `{"command_id": "` + commandID + `"}`
	running := invoke(t, tools, sandboxagent.ReadCommandOutputToolName, arguments, toolCall("session-a", "2"))
	if running["running"] != true || running["exit_code"] != nil || running["command_id"] != commandID {
		t.Fatalf("read_command_output = %v, want running", running)
	}
	workspaces.workspace("session-a").finishCommand(commandID, 0, "done\n")
	finished := invoke(t, tools, sandboxagent.ReadCommandOutputToolName, arguments, toolCall("session-a", "3"))
	if finished["running"] != false || finished["exit_code"] != float64(0) || finished["output_tail"] != "building\ndone\n" {
		t.Fatalf("read_command_output = %v, want finished with exit code 0", finished)
	}
	_, err := tools[sandboxagent.ReadCommandOutputToolName].Invoke(context.Background(), `{"command_id": "unknown"}`, toolCall("session-a", "4"))
	var toolError *dexagents.ToolExecutionError
	if !errors.As(err, &toolError) {
		t.Fatalf("unknown command ID error = %v, want one the model sees", err)
	}
}

func TestRunCommandKillsTheCommandWhenCancelled(t *testing.T) {
	workspaces := NewInMemoryWorkspaces()
	tools := sandboxTools(t, workspaces)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() {
		_, err := tools[sandboxagent.RunCommandToolName].Invoke(ctx, `{"command": "sleep"}`, toolCall("session-a", "1"))
		result <- err
	}()
	tag := <-workspaces.sleepStarted
	cancel()
	if err := <-result; !errors.Is(err, context.Canceled) {
		t.Fatalf("run_command error = %v, want the cancellation", err)
	}
	if killed := workspaces.workspace("session-a").killed(); !slices.Equal(killed, []string{tag}) {
		t.Fatalf("killed tags = %q, want %q", killed, tag)
	}
}

func TestToolPoliciesNeedNoApproval(t *testing.T) {
	tools := sandboxTools(t, NewInMemoryWorkspaces())
	want := map[string]dexagents.ToolEffect{
		sandboxagent.ReadFileToolName:          dexagents.ToolEffectRead,
		sandboxagent.ListFilesToolName:         dexagents.ToolEffectRead,
		sandboxagent.WriteFileToolName:         dexagents.ToolEffectIdempotentWrite,
		sandboxagent.RunCommandToolName:        dexagents.ToolEffectNonIdempotentWrite,
		sandboxagent.StartCommandToolName:      dexagents.ToolEffectNonIdempotentWrite,
		sandboxagent.ReadCommandOutputToolName: dexagents.ToolEffectRead,
	}
	for name, effect := range want {
		policy := tools[name].Policy()
		if policy.Effect != effect || policy.IsApprovalRequired() {
			t.Errorf("%s policy = %+v, want %s without approval", name, policy, effect)
		}
	}
}

func TestSandboxCodingAgentSessions(t *testing.T) {
	address := os.Getenv("DEX_FLOW_SERVICE_ADDRESS")
	if address == "" {
		if os.Getenv("DEX_EXAMPLES_ALLOW_SKIP") == "1" {
			t.Skip("DEX_FLOW_SERVICE_ADDRESS is not set")
		}
		t.Fatal("set DEX_FLOW_SERVICE_ADDRESS to a running Dex server, or DEX_EXAMPLES_ALLOW_SKIP=1")
	}
	workspaces := NewInMemoryWorkspaces()
	sessionFlow, err := sandboxagent.NewSandboxCodingAgentFlow(workspaces, agentstest.NewScriptedModelClient(writeThenFailScript))
	if err != nil {
		t.Fatal(err)
	}
	app, err := quickstart.StartQuickStartApp(context.Background(), sessionFlow, address, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := app.Stop(ctx); err != nil {
			t.Errorf("stop the app: %v", err)
		}
	})
	suffix := time.Now().Format("150405.000000")
	sessionIDs := []string{"sandbox-test-a-" + suffix, "sandbox-test-b-" + suffix}
	for _, sessionID := range sessionIDs {
		if _, err := app.Sessions.StartSession(context.Background(), sessionID, nil, dex.StartFlowOptions{}); err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), turnTimeout)
		message := "Write notes.txt, then run exit 3"
		replies, err := quickstart.RunTurn(ctx, app.Sessions, sessionID, &message,
			func(context.Context, dexagents.AgentInterrupt) (bool, error) {
				return false, errors.New("no sandbox tool asks for approval")
			})
		cancel()
		if err != nil {
			t.Fatal(err)
		}
		if len(replies) != 1 || !strings.Contains(replies[0], `"exit_code": 3`) {
			t.Fatalf("replies = %q, want the exit code 3 result", replies)
		}
		if opens := workspaces.workspace(sessionID).opens; opens != 2 {
			t.Fatalf("%s opened its sandbox %d times, want 2", sessionID, opens)
		}
	}
	slices.Sort(sessionIDs)
	if names := workspaces.SandboxNames(); !slices.Equal(names, sessionIDs) {
		t.Fatalf("sandboxes = %q, want one named after each session's Flow ID", names)
	}
}

// writeThenFailScript writes a file, runs a failing command, then answers with its result.
func writeThenFailScript(request builtinloop.ModelRequest) (agentstest.ScriptedModelReply, error) {
	results := agentstest.ToolResults(request)
	switch len(results) {
	case 0:
		return agentstest.ScriptedModelReply{ToolCalls: []agentstest.ScriptedToolCall{
			{ToolName: sandboxagent.WriteFileToolName, Arguments: `{"path": "notes.txt", "content": "hello"}`},
		}}, nil
	case 1:
		return agentstest.ScriptedModelReply{ToolCalls: []agentstest.ScriptedToolCall{
			{ToolName: sandboxagent.RunCommandToolName, Arguments: `{"command": "exit 3"}`},
		}}, nil
	default:
		return agentstest.ScriptedModelReply{Text: results[len(results)-1].Output}, nil
	}
}

func sandboxTools(t *testing.T, workspaces sandboxagent.SandboxWorkspaces) map[string]*builtinloop.FunctionTool {
	t.Helper()
	functionTools, err := sandboxagent.NewSandboxTools(workspaces).FunctionTools()
	if err != nil {
		t.Fatal(err)
	}
	tools := map[string]*builtinloop.FunctionTool{}
	for _, tool := range functionTools {
		tools[tool.Name()] = tool
	}
	return tools
}

func toolCall(flowID string, toolCallID string) builtinloop.ToolCallContext {
	return builtinloop.ToolCallContext{
		FlowID: flowID, TurnID: "turn-1", ToolCallID: toolCallID,
		IdempotencyKey: flowID + "/turn-1/" + toolCallID, Attempt: 1,
	}
}

func invoke(
	t *testing.T, tools map[string]*builtinloop.FunctionTool, name string, arguments string, call builtinloop.ToolCallContext,
) map[string]any {
	t.Helper()
	output, err := tools[name].Invoke(context.Background(), arguments, call)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(output), &result); err != nil {
		t.Fatalf("%s output %q: %v", name, output, err)
	}
	return result
}
