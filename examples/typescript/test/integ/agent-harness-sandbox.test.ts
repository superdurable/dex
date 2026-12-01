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

// The sandbox coding agent on a real Dex server, with a scripted model and in-memory sandboxes.
// Each user message is a JSON list of tool calls; the scripted answer lists the tool outputs.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { startAgentSession } from "@superdurable/dex-agents";
import { ScriptedModelClient, type ScriptedToolCall } from "@superdurable/dex-agents/builtin-loop";

import { createSandboxCodingAgentFlow } from "../../src/products/agent-harnesses/sandbox/sandbox-coding-agent-flow.js";
import { QuickStartApp, runTurn } from "../../src/products/agent-harnesses/quick-start/quick-start-session.js";
import { InMemoryWorkspaces } from "../workflow/sandbox/in-memory-workspaces.js";

const serverAddress = process.env.DEX_FLOW_SERVICE_ADDRESS ?? "127.0.0.1:8801";
const stateDirectory = mkdtempSync(join(tmpdir(), "dex-typescript-sandbox-agent-"));

const scriptedModel = new ScriptedModelClient((request) => {
  const results = ScriptedModelClient.toolResults(request);
  if (results.length > 0) {
    return { text: JSON.stringify(results.map((result) => result.output)) };
  }
  const calls = JSON.parse(ScriptedModelClient.userTexts(request).at(-1)!) as ScriptedToolCall[];
  return { toolCalls: calls };
});

describe("Sandbox coding agent", () => {
  const workspaces = new InMemoryWorkspaces();
  let app: QuickStartApp;

  before(async () => {
    const flow = createSandboxCodingAgentFlow(workspaces, scriptedModel);
    app = await QuickStartApp.start(flow, serverAddress, join(stateDirectory, "blobs"));
  });

  after(async () => {
    await app.close();
    rmSync(stateDirectory, { recursive: true, force: true });
  });

  async function ask(sessionId: string, calls: ScriptedToolCall[]): Promise<string[]> {
    const replies = await runTurn(app, sessionId, JSON.stringify(calls), async () => {
      throw new Error("no sandbox tool waits for approval");
    });
    return JSON.parse(replies.at(-1)!) as string[];
  }

  test("tools share the session's sandbox, and a second session gets its own", async () => {
    const first = `sandbox-test-${randomUUID()}`;
    const second = `sandbox-test-${randomUUID()}`;
    await startAgentSession(app.client, app.flow, first, {});
    await startAgentSession(app.client, app.flow, second, {});

    await ask(first, [{ toolName: "write_file", arguments: { path: "hello.txt", content: "hello" } }]);
    const [file, failed] = await ask(first, [
      { toolName: "read_file", arguments: { path: "hello.txt" } },
      { toolName: "run_command", arguments: { command: "exit 3" } },
    ]);
    assert.deepEqual(JSON.parse(file!), { path: "hello.txt", content: "hello", truncated: false, size_bytes: 5 });
    assert.deepEqual(JSON.parse(failed!), { exit_code: 3, timed_out: false, stdout: "", stderr: "exit 3\n" });

    const [missing] = await ask(second, [{ toolName: "read_file", arguments: { path: "hello.txt" } }]);
    assert.match(missing!, /hello\.txt does not exist/);
    assert.deepEqual([...workspaces.sandboxes.keys()].sort(), [first, second].sort());
    assert.equal(workspaces.sandbox(first).openCount, 3);
  });

  test("a background command reads as running, then finished", async () => {
    const sessionId = `sandbox-test-${randomUUID()}`;
    await startAgentSession(app.client, app.flow, sessionId, {});
    const [started] = await ask(sessionId, [{ toolName: "start_command", arguments: { command: "hold" } }]);
    const { command_id } = JSON.parse(started!) as { command_id: string };

    const [running] = await ask(sessionId, [{ toolName: "read_command_output", arguments: { command_id } }]);
    assert.deepEqual(JSON.parse(running!), { command_id, running: true, exit_code: null, output_tail: "" });

    workspaces.sandbox(sessionId).finishCommand(command_id, 0, "tests passed\n");
    const [finished] = await ask(sessionId, [{ toolName: "read_command_output", arguments: { command_id } }]);
    assert.deepEqual(JSON.parse(finished!), {
      command_id,
      running: false,
      exit_code: 0,
      output_tail: "tests passed\n",
    });
  });
});
