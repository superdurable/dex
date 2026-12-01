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
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"go.daytona.com/sdk/v2"
)

// Lifecycle of every session sandbox, set at create. See Daytona's sandbox lifecycle policy settings.
const (
	// Running commands count as activity, so only an idle sandbox stops.
	sandboxIdleStopAfter = 15 * time.Minute
	// The timeout re-arms at every start, so the sandbox is deleted 30 days after its last start.
	sandboxDeleteAfter  = 30 * 24 * time.Hour
	sandboxStartTimeout = 2 * time.Minute

	commandWaitSlack    = 30 * time.Second
	commandLogPageLimit = 1000
	maxCommandLogPages  = 100
)

// DaytonaWorkspaces opens one persistent Daytona sandbox per agent session.
type DaytonaWorkspaces struct {
	client *daytona.Client
}

// NewDaytonaWorkspaces returns workspaces on client, such as daytona.New(), which reads DAYTONA_API_KEY.
func NewDaytonaWorkspaces(client *daytona.Client) *DaytonaWorkspaces {
	return &DaytonaWorkspaces{client: client}
}

// OpenWorkspace finds the newest live sandbox named flowID, or creates it, and starts it when the provider stopped it.
//
// It returns an error when Daytona cannot find, create, or start the sandbox.
func (workspaces *DaytonaWorkspaces) OpenWorkspace(ctx context.Context, flowID string) (SandboxWorkspace, error) {
	sandbox, err := workspaces.findNewestLiveSandbox(ctx, flowID)
	if err != nil {
		return nil, err
	}
	isCreated := false
	if sandbox == nil {
		sandbox, err = workspaces.createSandbox(ctx, flowID)
		if err != nil {
			return nil, err
		}
		isCreated = true
	}
	// Start resumes a stopped or paused sandbox; it only reads one that already runs.
	if err := sandbox.Start(ctx, &daytona.LifecycleWaitOptions{Timeout: sandboxStartTimeout}); err != nil {
		return nil, fmt.Errorf("start sandbox %s: %w", sandbox.ID(), err)
	}
	if isCreated {
		if err := createWorkspaceRoot(ctx, sandbox); err != nil {
			return nil, err
		}
	}
	return &daytonaWorkspace{sandbox: sandbox}, nil
}

func (workspaces *DaytonaWorkspaces) findNewestLiveSandbox(ctx context.Context, flowID string) (*daytona.Sandbox, error) {
	sandboxes, err := workspaces.client.FindByName(ctx, flowID, nil)
	if err != nil {
		return nil, fmt.Errorf("find the sandbox of %s: %w", flowID, err)
	}
	var newest *daytona.Sandbox
	for _, sandbox := range sandboxes {
		switch sandbox.State() {
		case daytona.SandboxStateDestroying, daytona.SandboxStateDestroyed, daytona.SandboxStateError:
			continue
		}
		if newest == nil || sandbox.Info().CreatedAt.After(newest.Info().CreatedAt) {
			newest = sandbox
		}
	}
	return newest, nil
}

func (workspaces *DaytonaWorkspaces) createSandbox(ctx context.Context, flowID string) (*daytona.Sandbox, error) {
	isPersistent := true
	sandbox, err := workspaces.client.Create(ctx, "", &daytona.CreateOptions{
		Name: flowID,
		// Two Workers racing on one session send the same key and get one sandbox.
		IdempotencyKey: sandboxIdempotencyKey(flowID),
		Persistent:     &isPersistent,
		LifecyclePolicy: &daytona.LifecyclePolicyOptions{
			IdleExpiry:    sandboxIdleStopAfter,
			OnIdleTimeout: daytona.LifecycleActionStop,
			Timeout:       sandboxDeleteAfter,
			OnTimeout:     daytona.LifecycleActionDelete,
		},
	})
	if err != nil {
		return nil, fmt.Errorf("create the sandbox of %s: %w", flowID, err)
	}
	return sandbox, nil
}

// sandboxIdempotencyKey hashes the Flow ID because Daytona keys are printable ASCII of at most 256 bytes.
func sandboxIdempotencyKey(flowID string) string {
	digest := sha256.Sum256([]byte(flowID))
	return "dex-session-sandbox:" + hex.EncodeToString(digest[:])
}

func createWorkspaceRoot(ctx context.Context, sandbox *daytona.Sandbox) error {
	return createDirectory(ctx, sandbox, WorkspaceRoot)
}

// createDirectory runs mkdir -p, which also succeeds when a racing Worker made the directory first.
func createDirectory(ctx context.Context, sandbox *daytona.Sandbox, directory string) error {
	result, err := sandbox.ExecArgs(ctx, []string{"mkdir", "-p", "--", directory}, nil)
	if err != nil {
		return fmt.Errorf("create %s: %w", directory, err)
	}
	if result.ExitCode == nil || *result.ExitCode != 0 {
		return fmt.Errorf("%w: create %s: %s", ErrSandboxRequestRejected, directory, strings.TrimSpace(result.Stderr))
	}
	return nil
}

type daytonaWorkspace struct {
	sandbox *daytona.Sandbox
}

func (workspace *daytonaWorkspace) ReadFile(ctx context.Context, path string, maxBytes int64) ([]byte, error) {
	content, err := workspace.sandbox.FS().ReadFile(ctx, path, &daytona.ReadFileOptions{MaxResponseBytes: maxBytes})
	return content, rejectedByModel(err)
}

func (workspace *daytonaWorkspace) ListFiles(ctx context.Context, path string) ([]WorkspaceEntry, error) {
	page, err := workspace.sandbox.FS().List(ctx, path, nil)
	if err != nil {
		return nil, rejectedByModel(err)
	}
	entries := make([]WorkspaceEntry, 0, len(page.Items))
	for _, file := range page.Items {
		entries = append(entries, WorkspaceEntry{Name: file.Name, IsDir: file.IsDir, Size: file.Size})
	}
	return entries, nil
}

func (workspace *daytonaWorkspace) WriteFile(ctx context.Context, filePath string, content []byte) error {
	if err := createDirectory(ctx, workspace.sandbox, path.Dir(filePath)); err != nil {
		return err
	}
	return rejectedByModel(workspace.sandbox.FS().WriteFile(ctx, filePath, content, &daytona.WriteFileOptions{Atomic: true}))
}

func (workspace *daytonaWorkspace) RunCommand(ctx context.Context, request CommandRequest) (CommandResult, error) {
	result, err := workspace.sandbox.Exec(ctx, request.Command, &daytona.ExecOptions{
		Cwd:   WorkspaceRoot,
		Shell: "sh",
		Tag:   request.Tag,
		// The sandbox kills the process tree at ExecutionTimeout; the wait lasts a little longer to see it.
		ExecutionTimeout: request.Timeout,
		Timeout:          request.Timeout + commandWaitSlack,
	})
	if err != nil {
		return CommandResult{}, err
	}
	return CommandResult{
		ExitCode: result.ExitCode, Stdout: result.Stdout, Stderr: result.Stderr,
		IsTimedOut: result.Reason == daytona.ProcessReasonTimedOut,
	}, nil
}

func (workspace *daytonaWorkspace) KillCommands(ctx context.Context, tag string) error {
	_, err := workspace.sandbox.Process().KillAll(ctx, tag, nil)
	return err
}

func (workspace *daytonaWorkspace) StartCommand(ctx context.Context, command string, timeout time.Duration) (string, error) {
	handle, err := workspace.sandbox.Process().Start(ctx, command, &daytona.ProcessStartOptions{
		Cwd: WorkspaceRoot, Shell: "sh", ExecutionTimeout: timeout,
	})
	if err != nil {
		return "", rejectedByModel(err)
	}
	return handle.ID(), nil
}

func (workspace *daytonaWorkspace) ReadCommand(ctx context.Context, commandID string, tailBytes int) (CommandStatus, error) {
	info, err := workspace.sandbox.Process().Get(ctx, commandID)
	if err != nil {
		return CommandStatus{}, rejectedByModel(err)
	}
	handle, err := workspace.sandbox.Process().Connect(commandID)
	if err != nil {
		return CommandStatus{}, rejectedByModel(err)
	}
	status := CommandStatus{IsRunning: info.State != daytona.ProcessStateTerminal}
	if !status.IsRunning {
		status.ExitCode = info.ExitCode
	}
	var output strings.Builder
	cursor := ""
	isAtEnd := false
	// Daytona pages logs from the oldest retained frame, so the tail is the last page read.
	for range maxCommandLogPages {
		page, err := handle.LogPage(ctx, &daytona.ProcessLogsOptions{Cursor: cursor, Limit: commandLogPageLimit})
		if err != nil {
			return CommandStatus{}, rejectedByModel(err)
		}
		status.IsOutputTruncated = status.IsOutputTruncated || page.TruncatedHead
		for _, frame := range page.Items {
			switch frame.Channel {
			case daytona.LogChannelStdout, daytona.LogChannelStderr, daytona.LogChannelPTY:
				output.WriteString(frame.Data)
			}
		}
		if text := output.String(); len(text) > tailBytes {
			output.Reset()
			output.WriteString(text[len(text)-tailBytes:])
			status.IsOutputTruncated = true
		}
		if page.EOF || page.NextCursor == "" || len(page.Items) == 0 {
			isAtEnd = true
			break
		}
		cursor = page.NextCursor
	}
	status.IsOutputTruncated = status.IsOutputTruncated || !isAtEnd
	status.Output = output.String()
	return status, nil
}

// rejectedByModel marks the Daytona errors that the model can fix, so the tool reports them to it.
func rejectedByModel(err error) error {
	if err == nil {
		return nil
	}
	for _, fixable := range []error{
		daytona.ErrNotFound, daytona.ErrBadRequest, daytona.ErrFileAccessDenied, daytona.ErrPayloadTooLarge,
	} {
		if errors.Is(err, fixable) {
			return fmt.Errorf("%w: %w", ErrSandboxRequestRejected, err)
		}
	}
	return err
}
