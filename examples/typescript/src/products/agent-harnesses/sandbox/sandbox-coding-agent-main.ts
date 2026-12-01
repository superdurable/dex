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

// Runs one turn of a sandbox coding agent session from the command line:
//   DAYTONA_API_KEY=... OPENAI_API_KEY=... npm run sandbox-coding-agent -- "Write hello.py and run it"
//   DAYTONA_API_KEY=... OPENAI_API_KEY=... npm run sandbox-coding-agent -- "Now add a test" --session-id ID
// The second form continues a session in the same sandbox.

import { openai } from "@ai-sdk/openai";
import { Daytona } from "@daytona/sdk";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import { startAgentSession } from "@superdurable/dex-agents";
import { createAiSdkModelClient } from "@superdurable/dex-agents/ai-sdk";

import { environmentOr } from "../../../config/env.js";
import { QuickStartApp, runTurn } from "../quick-start/quick-start-session.js";
import { DaytonaWorkspaces } from "./daytona-workspaces.js";
import { createSandboxCodingAgentFlow } from "./sandbox-coding-agent-flow.js";

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { "session-id": { type: "string" } } });
  const [message] = positionals;
  if (message === undefined) {
    throw new Error('usage: sandbox-coding-agent "<message>" [--session-id ID]');
  }
  // Both clients read their keys from the Worker's environment, never from Flow state.
  const daytona = new Daytona();
  const model = createAiSdkModelClient(openai(environmentOr("DEX_SANDBOX_AGENT_MODEL", "gpt-5-mini")));
  const workspaces = new DaytonaWorkspaces(daytona.v2, { image: process.env.DEX_SANDBOX_IMAGE });
  const app = await QuickStartApp.start(
    createSandboxCodingAgentFlow(workspaces, model),
    environmentOr("DEX_FLOW_SERVICE_ADDRESS", "127.0.0.1:8801"),
    environmentOr("DEX_BLOB_CACHE_DIR", "/tmp/dex-sandbox-coding-agent-blob-cache"),
  );
  try {
    let sessionId = values["session-id"];
    if (sessionId === undefined) {
      sessionId = `sandbox-coding-agent-${randomUUID().slice(0, 8)}`;
      await startAgentSession(app.client, app.flow, sessionId, {});
    }
    console.log(`Session ${sessionId}`);
    // No sandbox tool waits for approval.
    for (const reply of await runTurn(app, sessionId, message, async () => true)) {
      console.log(`Agent: ${reply}`);
    }
  } finally {
    await app.close();
    await daytona.close();
  }
}

await main();
