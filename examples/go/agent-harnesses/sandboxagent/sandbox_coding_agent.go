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
	dexagents "github.com/superdurable/dex/agents/go/core"
	"github.com/superdurable/dex/agents/go/core/builtinloop"
)

// SandboxCodingAgentFlowType is the session Flow type of the sandbox coding agent.
const SandboxCodingAgentFlowType = "SandboxCodingAgent"

const sandboxCodingAgentInstructions = "You are a coding agent with a Linux sandbox. " +
	"Use the tools to read, write, and run code in the workspace directory. " +
	"Use start_command and read_command_output for commands that take more than a few minutes. " +
	"Report what you ran and what it printed."

// NewSandboxCodingAgentFlow builds the built-in loop session Flow of the sandbox coding agent.
//
// Every tool call opens the sandbox named after the session's Flow ID through
// workspaces. It returns an error when the tools or the Flow cannot be built.
func NewSandboxCodingAgentFlow(
	workspaces SandboxWorkspaces, model builtinloop.ModelClient,
) (*dexagents.AgentSessionFlow, error) {
	tools, err := NewSandboxTools(workspaces).FunctionTools()
	if err != nil {
		return nil, err
	}
	definition, err := builtinloop.NewAgentDefinition(
		"sandbox_coding_agent", sandboxCodingAgentInstructions, model, builtinloop.WithFunctionTools(tools...),
	)
	if err != nil {
		return nil, err
	}
	return builtinloop.NewBuiltinAgentSessionFlow(definition, SandboxCodingAgentFlowType)
}
