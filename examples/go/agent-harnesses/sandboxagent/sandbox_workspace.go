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

// Package sandboxagent is a built-in loop coding agent whose tools run in one sandbox per session.
//
// The sandbox is named after the session's Flow ID, so every tool call of a
// session, on any Worker and after any crash, finds the same sandbox. The
// provider stops idle sandboxes; the next tool call starts them again.
// Results go back to the session as tool results, so nothing the agent needs
// later lives only in the sandbox.
package sandboxagent

import (
	"context"
	"errors"
	"time"
)

// WorkspaceRoot is the sandbox directory that the tools read, write, and run commands in.
const WorkspaceRoot = "/home/daytona/workspace"

// ErrSandboxRequestRejected marks a failure the model can fix, such as a missing file or an unknown command ID.
var ErrSandboxRequestRejected = errors.New("the sandbox rejected the request")

// SandboxWorkspaces opens the sandbox of one agent session.
type SandboxWorkspaces interface {
	// OpenWorkspace returns the running sandbox named after flowID, creating or starting it first.
	OpenWorkspace(ctx context.Context, flowID string) (SandboxWorkspace, error)
}

// SandboxWorkspace is one session's sandbox. Paths are absolute paths under WorkspaceRoot.
//
// Errors that wrap ErrSandboxRequestRejected reach the model; any other error
// fails the tool call's Step attempt.
type SandboxWorkspace interface {
	// ReadFile returns the bytes of a file of at most maxBytes.
	ReadFile(ctx context.Context, path string, maxBytes int64) ([]byte, error)
	// ListFiles returns the entries of a directory.
	ListFiles(ctx context.Context, path string) ([]WorkspaceEntry, error)
	// WriteFile replaces the whole file at path with content, creating missing parent directories.
	WriteFile(ctx context.Context, path string, content []byte) error
	// RunCommand runs a shell command in WorkspaceRoot and waits for it.
	RunCommand(ctx context.Context, request CommandRequest) (CommandResult, error)
	// KillCommands stops every command started with tag, and their child processes.
	KillCommands(ctx context.Context, tag string) error
	// StartCommand starts a shell command in WorkspaceRoot in the background and returns its command ID.
	// The sandbox stops the command after timeout.
	StartCommand(ctx context.Context, command string, timeout time.Duration) (string, error)
	// ReadCommand returns whether a command still runs, its exit code when done, and its last tailBytes of output.
	ReadCommand(ctx context.Context, commandID string, tailBytes int) (CommandStatus, error)
}

// WorkspaceEntry is one entry of a directory listing.
type WorkspaceEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
	Size  int64  `json:"size_bytes"`
}

// CommandRequest is one shell command that RunCommand waits for.
type CommandRequest struct {
	// Command is the shell command text.
	Command string
	// Tag groups the command's processes, so KillCommands can stop them.
	Tag string
	// Timeout stops the command when it runs longer.
	Timeout time.Duration
}

// CommandResult is how a command that RunCommand waited for ended.
type CommandResult struct {
	// ExitCode is nil when the sandbox reported none, such as after a signal.
	ExitCode *int
	Stdout   string
	Stderr   string
	// IsTimedOut reports that the command ran past CommandRequest.Timeout.
	IsTimedOut bool
}

// CommandStatus is what ReadCommand reports about a background command.
type CommandStatus struct {
	IsRunning bool
	// ExitCode is nil while the command runs, or when the sandbox reported none.
	ExitCode *int
	// Output is the end of the command's stdout and stderr, interleaved.
	Output string
	// IsOutputTruncated reports that Output does not start at the command's first output.
	IsOutputTruncated bool
}
