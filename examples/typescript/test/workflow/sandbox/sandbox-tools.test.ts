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

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ToolExecutionError, type AgentEventWriter } from "@superdurable/dex-agents";
import type { FunctionTool, ToolCallContext } from "@superdurable/dex-agents/builtin-loop";

import {
  createSandboxTools,
  maxReadFileBytes,
  OutputTail,
  runCommandTimeoutSeconds,
} from "../../../src/products/agent-harnesses/sandbox/sandbox-tools.js";
import { InMemoryWorkspaces } from "./in-memory-workspaces.js";

function toolContext(flowId: string, cancellationSignal = new AbortController().signal): ToolCallContext {
  return {
    flowId,
    turnId: "turn-1",
    toolCallId: "call-1",
    idempotencyKey: `${flowId}/turn-1/call-1`,
    attempt: 1,
    events: {} as AgentEventWriter,
    cancellationSignal,
    deadline: undefined,
    inputAnswers: [],
    inputContinuation: null,
    heartbeat: async () => {},
  };
}

function sandboxTools(workspaces: InMemoryWorkspaces): Record<string, FunctionTool> {
  return Object.fromEntries(createSandboxTools(workspaces).map((tool) => [tool.name, tool]));
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("sandbox tools", () => {
  it("declare the effects and approvals of the docs table", () => {
    const policies = createSandboxTools(new InMemoryWorkspaces()).map((tool) => [
      tool.name,
      tool.effect,
      tool.requiresApproval,
    ]);
    assert.deepEqual(policies, [
      ["read_file", "read", undefined],
      ["list_files", "read", undefined],
      ["write_file", "idempotent_write", undefined],
      ["run_command", "non_idempotent_write", false],
      ["start_command", "non_idempotent_write", false],
      ["read_command_output", "read", undefined],
    ]);
  });

  it("reuse one sandbox per Flow ID across calls", async () => {
    const workspaces = new InMemoryWorkspaces();
    const tools = sandboxTools(workspaces);
    const context = toolContext("session-a");
    assert.deepEqual(await tools.write_file!.execute({ path: "src/hello.py", content: "print('hi')\n" }, context), {
      path: "src/hello.py",
      size_bytes: 12,
    });
    assert.deepEqual(await tools.read_file!.execute({ path: "./src/hello.py" }, context), {
      path: "src/hello.py",
      content: "print('hi')\n",
      truncated: false,
      size_bytes: 12,
    });
    assert.deepEqual(await tools.list_files!.execute({ path: "." }, context), {
      path: ".",
      entries: [{ name: "src", is_dir: true, size_bytes: 0 }],
    });
    await tools.run_command!.execute({ command: "echo ok" }, context);
    assert.deepEqual([...workspaces.sandboxes.keys()], ["session-a"]);
    assert.equal(workspaces.sandbox("session-a").openCount, 4);
  });

  it("give a second session a different sandbox", async () => {
    const workspaces = new InMemoryWorkspaces();
    const tools = sandboxTools(workspaces);
    await tools.write_file!.execute({ path: "notes.txt", content: "a" }, toolContext("session-a"));
    await assert.rejects(
      tools.read_file!.execute({ path: "notes.txt" }, toolContext("session-b")),
      (error) => error instanceof ToolExecutionError && /does not exist/.test(error.message),
    );
    assert.deepEqual([...workspaces.sandboxes.keys()], ["session-a", "session-b"]);
  });

  it("refuse paths outside the workspace and cut long files", async () => {
    const workspaces = new InMemoryWorkspaces();
    const tools = sandboxTools(workspaces);
    const context = toolContext("session-a");
    for (const path of ["/etc/passwd", "../secret", "src/../../secret"]) {
      await assert.rejects(tools.read_file!.execute({ path }, context), ToolExecutionError);
    }
    await tools.write_file!.execute({ path: "big.txt", content: "x".repeat(maxReadFileBytes + 10) }, context);
    const result = (await tools.read_file!.execute({ path: "big.txt" }, context)) as Record<string, unknown>;
    assert.equal((result.content as string).length, maxReadFileBytes);
    assert.equal(result.truncated, true);
    assert.equal(result.size_bytes, maxReadFileBytes + 10);
  });

  it("keep the last bytes of command output and mark the cut", () => {
    const tail = new OutputTail(8);
    tail.append("0123");
    assert.equal(tail.text(), "0123");
    tail.append("456789");
    assert.equal(tail.text(), "[earlier output truncated]\n23456789");
  });

  it("return a non-zero exit code as a result", async () => {
    const tools = sandboxTools(new InMemoryWorkspaces());
    const result = await tools.run_command!.execute({ command: "exit 3" }, toolContext("session-a"));
    assert.deepEqual(result, { exit_code: 3, timed_out: false, stdout: "", stderr: "exit 3\n" });
  });

  it("report a background command running, then finished", async () => {
    const workspaces = new InMemoryWorkspaces();
    const tools = sandboxTools(workspaces);
    const context = toolContext("session-a");
    const { command_id } = (await tools.start_command!.execute({ command: "hold" }, context)) as { command_id: string };
    assert.deepEqual(await tools.read_command_output!.execute({ command_id }, context), {
      command_id,
      running: true,
      exit_code: null,
      output_tail: "",
    });
    workspaces.sandbox("session-a").finishCommand(command_id, 0, "built\n");
    assert.deepEqual(await tools.read_command_output!.execute({ command_id }, context), {
      command_id,
      running: false,
      exit_code: 0,
      output_tail: "built\n",
    });
    await assert.rejects(tools.read_command_output!.execute({ command_id: "command-99" }, context), ToolExecutionError);
  });

  it("kill the command when Dex cancels run_command", async () => {
    const workspaces = new InMemoryWorkspaces();
    const tools = sandboxTools(workspaces);
    const cancellation = new AbortController();
    const running = tools.run_command!.execute({ command: "hold" }, toolContext("session-a", cancellation.signal));
    await waitUntil(() => workspaces.sandboxes.get("session-a")?.commands.size === 1);
    cancellation.abort(new Error("attempt cancelled"));
    await assert.rejects(running, /attempt cancelled/);
    const command = workspaces.sandbox("session-a").commands.get("command-1")!;
    assert.equal(command.killed, true);
    assert.ok(runCommandTimeoutSeconds < 2 * 60 * 60);
  });
});
