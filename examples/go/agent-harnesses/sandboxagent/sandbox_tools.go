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

package sandboxagent

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"
	"unicode/utf8"

	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/builtinloop"
)

// Tool names. The Python and TypeScript examples use the same names and JSON Schemas.
const (
	ReadFileToolName          = "read_file"
	ListFilesToolName         = "list_files"
	WriteFileToolName         = "write_file"
	RunCommandToolName        = "run_command"
	StartCommandToolName      = "start_command"
	ReadCommandOutputToolName = "read_command_output"
)

const (
	// RunCommandTimeout stays well under the tool Step's 2-hour method timeout.
	RunCommandTimeout = 10 * time.Minute
	// StartCommandTimeout stops a runaway background command, which would keep the sandbox awake.
	StartCommandTimeout = 4 * time.Hour
	// MaxReadFileTextBytes caps the content read_file returns.
	MaxReadFileTextBytes = 64 << 10
	// MaxCommandStreamBytes caps each of run_command's stdout and stderr.
	MaxCommandStreamBytes = 32 << 10
	// MaxCommandOutputTailBytes caps read_command_output's output_tail.
	MaxCommandOutputTailBytes = 64 << 10
	// TruncatedOutputPrefix starts command output whose beginning was cut.
	TruncatedOutputPrefix = "[earlier output truncated]\n"

	maxReadFileBytes   = 8 << 20
	commandKillTimeout = 30 * time.Second
)

var (
	pathParameters      = json.RawMessage(`{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the workspace root."}},"required":["path"],"additionalProperties":false}`)
	writeParameters     = json.RawMessage(`{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the workspace root."},"content":{"type":"string","description":"The complete file content."}},"required":["path","content"],"additionalProperties":false}`)
	commandParameters   = json.RawMessage(`{"type":"object","properties":{"command":{"type":"string","description":"A shell command, run with sh -c in the workspace root."}},"required":["command"],"additionalProperties":false}`)
	commandIDParameters = json.RawMessage(`{"type":"object","properties":{"command_id":{"type":"string","description":"The ID that start_command returned."}},"required":["command_id"],"additionalProperties":false}`)
)

type pathArguments struct {
	Path string `json:"path"`
}

type writeFileArguments struct {
	Path    string `json:"path"`
	Content string `json:"content"`
}

type commandArguments struct {
	Command string `json:"command"`
}

type commandIDArguments struct {
	CommandID string `json:"command_id"`
}

type readFileResult struct {
	Path        string `json:"path"`
	Content     string `json:"content"`
	IsTruncated bool   `json:"truncated"`
	SizeBytes   int    `json:"size_bytes"`
}

type listFilesResult struct {
	Path    string           `json:"path"`
	Entries []WorkspaceEntry `json:"entries"`
}

type writeFileResult struct {
	Path      string `json:"path"`
	SizeBytes int    `json:"size_bytes"`
}

type runCommandResult struct {
	ExitCode   *int   `json:"exit_code"`
	IsTimedOut bool   `json:"timed_out"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
}

type startCommandResult struct {
	CommandID string `json:"command_id"`
}

type readCommandOutputResult struct {
	CommandID  string `json:"command_id"`
	IsRunning  bool   `json:"running"`
	ExitCode   *int   `json:"exit_code"`
	OutputTail string `json:"output_tail"`
}

// SandboxTools is the six sandbox tools of one agent, on the sandbox of each call's session.
type SandboxTools struct {
	workspaces SandboxWorkspaces
}

// NewSandboxTools returns the tools on workspaces.
func NewSandboxTools(workspaces SandboxWorkspaces) *SandboxTools {
	return &SandboxTools{workspaces: workspaces}
}

// FunctionTools returns read_file, list_files, write_file, run_command, start_command, and read_command_output.
//
// It returns an error when a tool cannot be built.
func (tools *SandboxTools) FunctionTools() ([]*builtinloop.FunctionTool, error) {
	var errs []error
	build := func(tool *builtinloop.FunctionTool, err error) *builtinloop.FunctionTool {
		errs = append(errs, err)
		return tool
	}
	functionTools := []*builtinloop.FunctionTool{
		build(builtinloop.NewTypedFunctionTool(ReadFileToolName,
			"Read a UTF-8 text file in the workspace.",
			pathParameters, dexagents.ToolEffectRead, tools.readFile)),
		build(builtinloop.NewTypedFunctionTool(ListFilesToolName,
			"List the entries of a directory in the workspace.",
			pathParameters, dexagents.ToolEffectRead, tools.listFiles)),
		build(builtinloop.NewTypedFunctionTool(WriteFileToolName,
			"Write a whole UTF-8 text file in the workspace, replacing any content and creating missing parent directories.",
			writeParameters, dexagents.ToolEffectIdempotentWrite, tools.writeFile)),
		// Commands run at most once; the sandbox, not a person, bounds what they can do.
		build(builtinloop.NewTypedFunctionTool(RunCommandToolName,
			"Run a shell command in the workspace, wait up to 10 minutes, and return its exit code and output.",
			commandParameters, dexagents.ToolEffectNonIdempotentWrite, tools.runCommand,
			builtinloop.WithRequiresApproval(false))),
		build(builtinloop.NewTypedFunctionTool(StartCommandToolName,
			"Start a long shell command in the background and return its command ID at once. The command stops after 4 hours.",
			commandParameters, dexagents.ToolEffectNonIdempotentWrite, tools.startCommand,
			builtinloop.WithRequiresApproval(false))),
		build(builtinloop.NewTypedFunctionTool(ReadCommandOutputToolName,
			"Report whether a background command still runs, its exit code once it ends, and the end of its output.",
			commandIDParameters, dexagents.ToolEffectRead, tools.readCommandOutput)),
	}
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	return functionTools, nil
}

func (tools *SandboxTools) readFile(
	ctx context.Context, arguments pathArguments, call builtinloop.ToolCallContext,
) (readFileResult, error) {
	filePath, err := resolveWorkspacePath(arguments.Path)
	if err != nil {
		return readFileResult{}, err
	}
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return readFileResult{}, err
	}
	content, err := workspace.ReadFile(ctx, filePath, maxReadFileBytes)
	if err != nil {
		return readFileResult{}, visibleToModel(err)
	}
	if !utf8.Valid(content) {
		return readFileResult{}, &dexagents.ToolExecutionError{Message: arguments.Path + " is not UTF-8 text"}
	}
	text, isTruncated := keepHead(string(content), MaxReadFileTextBytes)
	return readFileResult{Path: arguments.Path, Content: text, IsTruncated: isTruncated, SizeBytes: len(content)}, nil
}

func (tools *SandboxTools) listFiles(
	ctx context.Context, arguments pathArguments, call builtinloop.ToolCallContext,
) (listFilesResult, error) {
	directory, err := resolveWorkspacePath(arguments.Path)
	if err != nil {
		return listFilesResult{}, err
	}
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return listFilesResult{}, err
	}
	entries, err := workspace.ListFiles(ctx, directory)
	if err != nil {
		return listFilesResult{}, visibleToModel(err)
	}
	return listFilesResult{Path: arguments.Path, Entries: entries}, nil
}

func (tools *SandboxTools) writeFile(
	ctx context.Context, arguments writeFileArguments, call builtinloop.ToolCallContext,
) (writeFileResult, error) {
	filePath, err := resolveWorkspacePath(arguments.Path)
	if err != nil {
		return writeFileResult{}, err
	}
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return writeFileResult{}, err
	}
	if err := workspace.WriteFile(ctx, filePath, []byte(arguments.Content)); err != nil {
		return writeFileResult{}, visibleToModel(err)
	}
	return writeFileResult{Path: arguments.Path, SizeBytes: len(arguments.Content)}, nil
}

func (tools *SandboxTools) runCommand(
	ctx context.Context, arguments commandArguments, call builtinloop.ToolCallContext,
) (runCommandResult, error) {
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return runCommandResult{}, err
	}
	// The tag finds the command even when cancellation lands before Daytona returns its ID.
	tag := commandTag(call.IdempotencyKey)
	result, err := workspace.RunCommand(ctx, CommandRequest{Command: arguments.Command, Tag: tag, Timeout: RunCommandTimeout})
	if ctx.Err() != nil {
		killContext, cancel := context.WithTimeout(context.Background(), commandKillTimeout)
		defer cancel()
		return runCommandResult{}, errors.Join(ctx.Err(), workspace.KillCommands(killContext, tag))
	}
	if err != nil {
		return runCommandResult{}, visibleToModel(err)
	}
	return runCommandResult{
		ExitCode: result.ExitCode, IsTimedOut: result.IsTimedOut,
		Stdout: keepTail(result.Stdout, false, MaxCommandStreamBytes),
		Stderr: keepTail(result.Stderr, false, MaxCommandStreamBytes),
	}, nil
}

func (tools *SandboxTools) startCommand(
	ctx context.Context, arguments commandArguments, call builtinloop.ToolCallContext,
) (startCommandResult, error) {
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return startCommandResult{}, err
	}
	commandID, err := workspace.StartCommand(ctx, arguments.Command, StartCommandTimeout)
	if err != nil {
		return startCommandResult{}, visibleToModel(err)
	}
	return startCommandResult{CommandID: commandID}, nil
}

func (tools *SandboxTools) readCommandOutput(
	ctx context.Context, arguments commandIDArguments, call builtinloop.ToolCallContext,
) (readCommandOutputResult, error) {
	workspace, err := tools.workspaces.OpenWorkspace(ctx, call.FlowID)
	if err != nil {
		return readCommandOutputResult{}, err
	}
	status, err := workspace.ReadCommand(ctx, arguments.CommandID, MaxCommandOutputTailBytes)
	if err != nil {
		return readCommandOutputResult{}, visibleToModel(err)
	}
	return readCommandOutputResult{
		CommandID: arguments.CommandID, IsRunning: status.IsRunning, ExitCode: status.ExitCode,
		OutputTail: keepTail(status.Output, status.IsOutputTruncated, MaxCommandOutputTailBytes),
	}, nil
}

// resolveWorkspacePath returns the absolute sandbox path of a path relative to WorkspaceRoot.
//
// It returns a *dexagents.ToolExecutionError for an absolute path or one that leaves WorkspaceRoot.
func resolveWorkspacePath(relativePath string) (string, error) {
	resolved := path.Join(WorkspaceRoot, relativePath)
	if path.IsAbs(relativePath) || (resolved != WorkspaceRoot && !strings.HasPrefix(resolved, WorkspaceRoot+"/")) {
		return "", &dexagents.ToolExecutionError{
			Message: fmt.Sprintf("%s must be a path relative to the workspace root, inside it", relativePath),
		}
	}
	return resolved, nil
}

// commandTag derives a Daytona process tag (letters, digits, '-') from the tool call's idempotency key.
func commandTag(idempotencyKey string) string {
	digest := sha256.Sum256([]byte(idempotencyKey))
	return "dex-run-" + hex.EncodeToString(digest[:16])
}

func visibleToModel(err error) error {
	if errors.Is(err, ErrSandboxRequestRejected) {
		return &dexagents.ToolExecutionError{Message: err.Error()}
	}
	return err
}

// keepHead returns at most maxBytes from the start of text, cut at a character boundary, and whether it cut.
func keepHead(text string, maxBytes int) (string, bool) {
	if len(text) <= maxBytes {
		return text, false
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return text[:cut], true
}

// keepTail returns the last maxBytes of text, cut at a character boundary, with TruncatedOutputPrefix when cut.
//
// isAlreadyCut marks text that the sandbox already cut at its start.
func keepTail(text string, isAlreadyCut bool, maxBytes int) string {
	if len(text) > maxBytes {
		text, isAlreadyCut = text[len(text)-maxBytes:], true
	}
	text = strings.ToValidUTF8(text, "")
	if isAlreadyCut {
		return TruncatedOutputPrefix + text
	}
	return text
}
