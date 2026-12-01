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

package sandboxagent_test

import (
	"context"
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/superdurable/dex/examples/go/agent-harnesses/sandboxagent"
)

// InMemoryWorkspaces is a fake SandboxWorkspaces: one in-memory sandbox per Flow ID, and no Daytona account.
//
// Commands understand only "exit <code>", "echo <text>", and "sleep", which waits until cancelled.
type InMemoryWorkspaces struct {
	mutex      sync.Mutex
	workspaces map[string]*inMemoryWorkspace
	// sleepStarted receives the tag of each "sleep" command once it runs.
	sleepStarted chan string
}

func NewInMemoryWorkspaces() *InMemoryWorkspaces {
	return &InMemoryWorkspaces{workspaces: map[string]*inMemoryWorkspace{}, sleepStarted: make(chan string, 8)}
}

func (workspaces *InMemoryWorkspaces) OpenWorkspace(_ context.Context, flowID string) (sandboxagent.SandboxWorkspace, error) {
	workspaces.mutex.Lock()
	defer workspaces.mutex.Unlock()
	workspace, isFound := workspaces.workspaces[flowID]
	if !isFound {
		workspace = &inMemoryWorkspace{
			sandboxID: fmt.Sprintf("sandbox-%d", len(workspaces.workspaces)+1), files: map[string]string{},
			commands: map[string]*inMemoryCommand{}, sleepStarted: workspaces.sleepStarted,
		}
		workspaces.workspaces[flowID] = workspace
	}
	workspace.opens++
	return workspace, nil
}

// SandboxNames returns the name of every sandbox created, which is its Flow ID, sorted.
func (workspaces *InMemoryWorkspaces) SandboxNames() []string {
	workspaces.mutex.Lock()
	defer workspaces.mutex.Unlock()
	names := []string{}
	for name := range workspaces.workspaces {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func (workspaces *InMemoryWorkspaces) workspace(flowID string) *inMemoryWorkspace {
	workspaces.mutex.Lock()
	defer workspaces.mutex.Unlock()
	return workspaces.workspaces[flowID]
}

type inMemoryCommand struct {
	command  string
	isDone   bool
	exitCode int
	output   string
}

type inMemoryWorkspace struct {
	mutex        sync.Mutex
	sandboxID    string
	opens        int
	files        map[string]string
	commands     map[string]*inMemoryCommand
	killedTags   []string
	sleepStarted chan string
}

func (workspace *inMemoryWorkspace) ReadFile(_ context.Context, filePath string, maxBytes int64) ([]byte, error) {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	content, isFound := workspace.files[filePath]
	if !isFound {
		return nil, fmt.Errorf("%w: no file %s", sandboxagent.ErrSandboxRequestRejected, filePath)
	}
	if int64(len(content)) > maxBytes {
		return nil, fmt.Errorf("%w: %s is too large", sandboxagent.ErrSandboxRequestRejected, filePath)
	}
	return []byte(content), nil
}

func (workspace *inMemoryWorkspace) ListFiles(_ context.Context, directory string) ([]sandboxagent.WorkspaceEntry, error) {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	entries := []sandboxagent.WorkspaceEntry{}
	for filePath, content := range workspace.files {
		if path.Dir(filePath) == directory {
			entries = append(entries, sandboxagent.WorkspaceEntry{Name: path.Base(filePath), Size: int64(len(content))})
		}
	}
	sort.Slice(entries, func(left, right int) bool { return entries[left].Name < entries[right].Name })
	return entries, nil
}

func (workspace *inMemoryWorkspace) WriteFile(_ context.Context, filePath string, content []byte) error {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	workspace.files[filePath] = string(content)
	return nil
}

func (workspace *inMemoryWorkspace) RunCommand(
	ctx context.Context, request sandboxagent.CommandRequest,
) (sandboxagent.CommandResult, error) {
	switch {
	case request.Command == "sleep":
		workspace.sleepStarted <- request.Tag
		<-ctx.Done()
		return sandboxagent.CommandResult{}, ctx.Err()
	case strings.HasPrefix(request.Command, "exit "):
		code, err := strconv.Atoi(strings.TrimPrefix(request.Command, "exit "))
		if err != nil {
			return sandboxagent.CommandResult{}, err
		}
		return sandboxagent.CommandResult{ExitCode: &code, Stderr: "failed\n"}, nil
	case strings.HasPrefix(request.Command, "echo "):
		code := 0
		return sandboxagent.CommandResult{ExitCode: &code, Stdout: strings.TrimPrefix(request.Command, "echo ") + "\n"}, nil
	default:
		code := 127
		return sandboxagent.CommandResult{ExitCode: &code, Stderr: "command not found\n"}, nil
	}
}

func (workspace *inMemoryWorkspace) KillCommands(_ context.Context, tag string) error {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	workspace.killedTags = append(workspace.killedTags, tag)
	return nil
}

func (workspace *inMemoryWorkspace) StartCommand(_ context.Context, command string, _ time.Duration) (string, error) {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	commandID := fmt.Sprintf("process-%d", len(workspace.commands)+1)
	workspace.commands[commandID] = &inMemoryCommand{command: command, output: "building\n"}
	return commandID, nil
}

// finishCommand ends a started command, as the sandbox would when it exits.
func (workspace *inMemoryWorkspace) finishCommand(commandID string, exitCode int, output string) {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	command := workspace.commands[commandID]
	command.isDone, command.exitCode = true, exitCode
	command.output += output
}

func (workspace *inMemoryWorkspace) ReadCommand(
	_ context.Context, commandID string, _ int,
) (sandboxagent.CommandStatus, error) {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	command, isFound := workspace.commands[commandID]
	if !isFound {
		return sandboxagent.CommandStatus{}, fmt.Errorf("%w: no command %s", sandboxagent.ErrSandboxRequestRejected, commandID)
	}
	status := sandboxagent.CommandStatus{IsRunning: !command.isDone, Output: command.output}
	if command.isDone {
		exitCode := command.exitCode
		status.ExitCode = &exitCode
	}
	return status, nil
}

func (workspace *inMemoryWorkspace) killed() []string {
	workspace.mutex.Lock()
	defer workspace.mutex.Unlock()
	return append([]string(nil), workspace.killedTags...)
}
