/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import type { AgentSessionFlow } from "@superdurable/dex-agents";
import {
  createBuiltinAgentSessionFlow,
  type BuiltinLoopAgentRunner,
  type ModelClient,
} from "@superdurable/dex-agents/builtin-loop";

import { createSandboxTools, type SandboxWorkspaces } from "./sandbox-tools.js";

/** Flow type of the sandbox coding agent session. */
export const sandboxCodingAgentFlowType = "SandboxCodingAgent";

export const sandboxCodingAgentInstructions =
  "You are a coding agent with a private Linux workspace. Read and write files with the file tools. " +
  "Run short commands with run_command. Start builds, test suites, and servers with start_command, " +
  "then check on them with read_command_output. A non-zero exit code is a result to read, not a failure.";

/**
 * Builds the sandbox coding agent session Flow. Dex runs the agent loop: each model call and each tool call is its
 * own Step. Every tool works in the sandbox named after the session's Flow ID.
 */
export function createSandboxCodingAgentFlow(
  workspaces: SandboxWorkspaces,
  model: ModelClient,
): AgentSessionFlow<BuiltinLoopAgentRunner> {
  return createBuiltinAgentSessionFlow(
    {
      name: "sandbox-coding-agent",
      instructions: sandboxCodingAgentInstructions,
      model,
      tools: createSandboxTools(workspaces),
    },
    sandboxCodingAgentFlowType,
  );
}
