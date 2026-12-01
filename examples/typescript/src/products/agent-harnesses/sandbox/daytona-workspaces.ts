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

import { createHash } from "node:crypto";
import { posix } from "node:path";

import type { DaytonaV2Client } from "@daytona/sdk";
import {
  BadRequestError,
  FileAccessDeniedError,
  FileNotFoundError,
  InvalidFilePathError,
  ProcessNotFoundError,
  ProcessTerminalError,
  type LifecyclePolicyOptions,
  type ProcessHandle,
  type ProcessInfo,
  type Sandbox,
} from "@daytona/sdk/v2";
import { ToolExecutionError } from "@superdurable/dex-agents";

import {
  commandOutputTailBytes,
  OutputTail,
  runCommandStreamTailBytes,
  type CommandStatus,
  type SandboxWorkspace,
  type SandboxWorkspaces,
  type WorkspaceEntry,
} from "./sandbox-tools.js";

// Daytona runs these; see the sandbox lifecycle settings in the Daytona dashboard and docs.
export const sandboxLifecyclePolicy: LifecyclePolicyOptions = {
  // A running command counts as activity, so only an idle sandbox stops.
  idleExpirySeconds: 15 * 60,
  onIdleTimeout: "stop",
  // Re-armed on every start and resume: the sandbox is deleted 30 days after its last start.
  timeoutSeconds: 30 * 24 * 60 * 60,
  onTimeout: "delete",
};
/** Disk and files survive stop and start. */
export const sandboxPersistent = true;

const maxLogPages = 1_000;
const sandboxStartTimeoutSeconds = 180;

/** Options of {@link DaytonaWorkspaces}. */
export interface DaytonaWorkspacesOptions {
  /** Registered Daytona image name; omitted boots the platform default image. */
  readonly image?: string;
  /** Absolute workspace directory in the sandbox; created on first use. */
  readonly workspaceRoot?: string;
}

/** Daytona sandboxes, one per session, each named after the session's Flow ID. */
export class DaytonaWorkspaces implements SandboxWorkspaces {
  private readonly image: string | undefined;
  private readonly workspaceRoot: string;

  /** Reads the API key from `DAYTONA_API_KEY` when `daytona` is `new Daytona().v2`. */
  constructor(
    private readonly daytona: DaytonaV2Client,
    options: DaytonaWorkspacesOptions = {},
  ) {
    this.image = options.image;
    this.workspaceRoot = options.workspaceRoot ?? "/home/daytona/workspace";
  }

  public async open(flowId: string): Promise<SandboxWorkspace> {
    // Newest first; deleted sandboxes are left out.
    const [existing] = await this.daytona.findByName(flowId);
    const sandbox = existing ?? (await this.createSandbox(flowId));
    // Reads the current state: starts a stopped sandbox, resumes a paused one, returns at once when started.
    await sandbox.start({ timeoutSeconds: sandboxStartTimeoutSeconds });
    if (existing === undefined) {
      await sandbox.process.run({ argv: ["mkdir", "-p", this.workspaceRoot] });
    }
    return new DaytonaWorkspace(sandbox, this.workspaceRoot);
  }

  private async createSandbox(flowId: string): Promise<Sandbox> {
    // Two racing Workers send the same key and get one sandbox. Hashing keeps the key printable ASCII.
    const idempotencyKey = `dex-flow:${createHash("sha256").update(flowId).digest("hex")}`;
    return await this.daytona.create(this.image, {
      name: flowId,
      idempotencyKey,
      persistent: sandboxPersistent,
      lifecyclePolicy: sandboxLifecyclePolicy,
    });
  }
}

class DaytonaWorkspace implements SandboxWorkspace {
  constructor(
    private readonly sandbox: Sandbox,
    private readonly workspaceRoot: string,
  ) {}

  public async readFile(path: string): Promise<string> {
    return await asToolError(path, () => this.sandbox.fs.readText(this.absolutePath(path)));
  }

  public async listFiles(path: string): Promise<readonly WorkspaceEntry[]> {
    const page = await asToolError(path, () => this.sandbox.fs.list(this.absolutePath(path)));
    return page.items.map((file) => ({ name: file.name, isDirectory: file.isDir, sizeBytes: file.size }));
  }

  public async writeFile(path: string, content: string): Promise<void> {
    const absolutePath = this.absolutePath(path);
    await this.sandbox.process.run({ argv: ["mkdir", "-p", posix.dirname(absolutePath)] });
    await asToolError(path, () => this.sandbox.fs.writeText(absolutePath, content));
  }

  public async startCommand(
    command: string,
    options: { readonly timeoutSeconds: number; readonly keepOutput: boolean },
  ): Promise<string> {
    const handle = await this.sandbox.process.start(command, {
      cwd: this.workspaceRoot,
      shell: "sh",
      executionTimeoutSeconds: options.timeoutSeconds,
      // Background output is read later, possibly by another Worker.
      keepLogs: options.keepOutput ? "until_cleanup" : "on_exit_ttl",
    });
    return handle.id;
  }

  public async waitForCommand(commandId: string, timeoutSeconds: number): Promise<CommandStatus> {
    const handle = this.sandbox.process.connect(commandId);
    await handle.wait({ timeoutSeconds });
    return await describeCommand(handle, await handle.get());
  }

  public async readCommand(commandId: string): Promise<CommandStatus> {
    try {
      const handle = this.sandbox.process.connect(commandId);
      return await describeCommand(handle, await handle.get());
    } catch (error) {
      if (error instanceof ProcessNotFoundError || error instanceof BadRequestError) {
        throw new ToolExecutionError(`no command with ID ${commandId} in this workspace`, { cause: error });
      }
      throw error;
    }
  }

  public async killCommand(commandId: string): Promise<void> {
    try {
      await this.sandbox.process.connect(commandId).kill({ signal: "TERM", escalateAfterSeconds: 5 });
    } catch (error) {
      if (!(error instanceof ProcessTerminalError)) {
        throw error;
      }
    }
  }

  private absolutePath(path: string): string {
    return posix.join(this.workspaceRoot, path);
  }
}

/** Runs a file operation, turning a definite refusal into an error the model sees. */
async function asToolError<T>(path: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof FileNotFoundError) {
      throw new ToolExecutionError(`${path} does not exist`, { cause: error });
    }
    if (error instanceof InvalidFilePathError || error instanceof FileAccessDeniedError) {
      throw new ToolExecutionError(`cannot use ${path}: ${error.message}`, { cause: error });
    }
    if (error instanceof TypeError) {
      throw new ToolExecutionError(`${path} is not UTF-8 text`, { cause: error });
    }
    throw error;
  }
}

async function describeCommand(handle: ProcessHandle, info: ProcessInfo): Promise<CommandStatus> {
  const ended = info.state === "terminal";
  const stdout = new OutputTail(runCommandStreamTailBytes);
  const stderr = new OutputTail(runCommandStreamTailBytes);
  const output = new OutputTail(commandOutputTailBytes);
  let cursor: string | undefined;
  for (let page = 0; page < maxLogPages; page++) {
    const logs = await handle.logs(cursor === undefined ? {} : { cursor });
    for (const frame of logs.items) {
      if (frame.channel === "stdout" || frame.channel === "stderr") {
        (frame.channel === "stdout" ? stdout : stderr).append(frame.data);
        output.append(frame.data);
      }
    }
    if (logs.eof || logs.items.length === 0 || logs.nextCursor === cursor) {
      break;
    }
    cursor = logs.nextCursor;
  }
  return {
    running: !ended,
    exitCode: ended && info.exitCode !== undefined ? info.exitCode : null,
    timedOut: ended && info.reason === "timed_out",
    stdout: stdout.text(),
    stderr: stderr.text(),
    outputTail: output.text(),
  };
}
