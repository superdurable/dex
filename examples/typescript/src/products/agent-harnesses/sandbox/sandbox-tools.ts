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

import { posix } from "node:path";

import { ToolExecutionError } from "@superdurable/dex-agents";
import { functionTool, type FunctionTool } from "@superdurable/dex-agents/builtin-loop";

/** Most UTF-8 bytes of a file that `read_file` returns. */
export const maxReadFileBytes = 64 * 1024;
/** Last bytes of stdout and of stderr that `run_command` returns. */
export const runCommandStreamTailBytes = 32 * 1024;
/** Last bytes of interleaved output that `read_command_output` returns. */
export const commandOutputTailBytes = 64 * 1024;
/** Prefix of a command output tail that lost its beginning. */
export const truncatedOutputPrefix = "[earlier output truncated]\n";
/** `run_command` deadline, well under the tool Step's 2-hour method timeout. */
export const runCommandTimeoutSeconds = 10 * 60;
/** `start_command` deadline: a running command counts as activity, so a runaway one keeps the sandbox awake. */
export const backgroundCommandTimeoutSeconds = 4 * 60 * 60;

/** One entry of a workspace directory. */
export interface WorkspaceEntry {
  readonly name: string;
  readonly isDirectory: boolean;
  readonly sizeBytes: number;
}

/** A sandbox command's state, with the end of its output. */
export interface CommandStatus {
  readonly running: boolean;
  /** Exit code once the command exited, or `null` while it runs or when a signal ended it. */
  readonly exitCode: number | null;
  /** Whether the command's deadline ended it. */
  readonly timedOut: boolean;
  /** Last {@link runCommandStreamTailBytes} of stdout, with {@link truncatedOutputPrefix} when cut. */
  readonly stdout: string;
  /** Last {@link runCommandStreamTailBytes} of stderr, with {@link truncatedOutputPrefix} when cut. */
  readonly stderr: string;
  /** Last {@link commandOutputTailBytes} of stdout and stderr interleaved, with {@link truncatedOutputPrefix} when cut. */
  readonly outputTail: string;
}

/** The sandbox of one session. Paths are relative to the workspace directory. */
export interface SandboxWorkspace {
  /** Returns the whole file text. */
  readFile(path: string): Promise<string>;
  listFiles(path: string): Promise<readonly WorkspaceEntry[]>;
  /** Replaces the file, creating missing parent directories. */
  writeFile(path: string, content: string): Promise<void>;
  /** Starts a shell command in the workspace and returns its command ID at once. */
  startCommand(command: string, options: { readonly timeoutSeconds: number; readonly keepOutput: boolean }): Promise<string>;
  /** Waits up to `timeoutSeconds` for the command to end. */
  waitForCommand(commandId: string, timeoutSeconds: number): Promise<CommandStatus>;
  readCommand(commandId: string): Promise<CommandStatus>;
  killCommand(commandId: string): Promise<void>;
}

/** Opens the sandbox of a session, named after its Flow ID. */
export interface SandboxWorkspaces {
  open(flowId: string): Promise<SandboxWorkspace>;
}

const pathProperty = { type: "string", description: "Path relative to the workspace root." } as const;
const commandProperty = { type: "string", description: "A shell command, run with sh -c in the workspace root." } as const;
const pathParameters = {
  type: "object",
  properties: { path: pathProperty },
  required: ["path"],
  additionalProperties: false,
} as const;
const writeFileParameters = {
  type: "object",
  properties: { path: pathProperty, content: { type: "string", description: "The complete file content." } },
  required: ["path", "content"],
  additionalProperties: false,
} as const;
const commandParameters = {
  type: "object",
  properties: { command: commandProperty },
  required: ["command"],
  additionalProperties: false,
} as const;
const commandIdParameters = {
  type: "object",
  properties: { command_id: { type: "string", description: "The ID that start_command returned." } },
  required: ["command_id"],
  additionalProperties: false,
} as const;

/** Returns the six sandbox tools. Every call works in the sandbox named after the session's Flow ID. */
export function createSandboxTools(workspaces: SandboxWorkspaces): FunctionTool[] {
  const readFile = functionTool<{ path: string }>({
    name: "read_file",
    description: "Read a UTF-8 text file in the workspace.",
    parameters: pathParameters,
    effect: "read",
    execute: async ({ path }, context) => {
      const relativePath = workspacePath(path);
      const workspace = await workspaces.open(context.flowId);
      const bytes = Buffer.from(await workspace.readFile(relativePath), "utf8");
      const truncated = bytes.length > maxReadFileBytes;
      const content = truncated ? decodeUtf8Head(bytes.subarray(0, maxReadFileBytes)) : bytes.toString("utf8");
      return { path: relativePath, content, truncated, size_bytes: bytes.length };
    },
  });
  const listFiles = functionTool<{ path: string }>({
    name: "list_files",
    description: "List the entries of a directory in the workspace.",
    parameters: pathParameters,
    effect: "read",
    execute: async ({ path }, context) => {
      const relativePath = workspacePath(path);
      const workspace = await workspaces.open(context.flowId);
      const entries = await workspace.listFiles(relativePath);
      return {
        path: relativePath,
        entries: entries.map((entry) => ({ name: entry.name, is_dir: entry.isDirectory, size_bytes: entry.sizeBytes })),
      };
    },
  });
  const writeFile = functionTool<{ path: string; content: string }>({
    name: "write_file",
    description:
      "Write a whole UTF-8 text file in the workspace, replacing any content and creating missing parent directories.",
    parameters: writeFileParameters,
    effect: "idempotent_write",
    execute: async ({ path, content }, context) => {
      const relativePath = workspacePath(path);
      const workspace = await workspaces.open(context.flowId);
      await workspace.writeFile(relativePath, content);
      return { path: relativePath, size_bytes: Buffer.byteLength(content, "utf8") };
    },
  });
  const runCommand = functionTool<{ command: string }>({
    name: "run_command",
    description: "Run a shell command in the workspace, wait up to 10 minutes, and return its exit code and output.",
    parameters: commandParameters,
    effect: "non_idempotent_write",
    // The command only touches this session's sandbox, so it runs without approval.
    requiresApproval: false,
    execute: async ({ command }, context) => {
      const signal = context.cancellationSignal;
      const workspace = await workspaces.open(context.flowId);
      signal.throwIfAborted();
      const commandId = await workspace.startCommand(command, {
        timeoutSeconds: runCommandTimeoutSeconds,
        keepOutput: false,
      });
      try {
        // A little longer than the deadline, so the sandbox's own kill decides first.
        const status = await untilAborted(workspace.waitForCommand(commandId, runCommandTimeoutSeconds + 30), signal);
        if (status.running) {
          await workspace.killCommand(commandId);
        }
        return {
          exit_code: status.exitCode,
          timed_out: status.timedOut || status.running,
          stdout: status.stdout,
          stderr: status.stderr,
        };
      } catch (error) {
        if (signal.aborted) {
          // Dex cancelled this attempt: stop the command so nothing keeps running unseen.
          await workspace.killCommand(commandId);
        }
        throw error;
      }
    },
  });
  const startCommand = functionTool<{ command: string }>({
    name: "start_command",
    description:
      "Start a long shell command in the background and return its command ID at once. The command stops after 4 hours.",
    parameters: commandParameters,
    effect: "non_idempotent_write",
    requiresApproval: false,
    execute: async ({ command }, context) => {
      const workspace = await workspaces.open(context.flowId);
      const commandId = await workspace.startCommand(command, {
        timeoutSeconds: backgroundCommandTimeoutSeconds,
        keepOutput: true,
      });
      return { command_id: commandId };
    },
  });
  const readCommandOutput = functionTool<{ command_id: string }>({
    name: "read_command_output",
    description:
      "Report whether a background command still runs, its exit code once it ends, and the end of its output.",
    parameters: commandIdParameters,
    effect: "read",
    execute: async ({ command_id }, context) => {
      const workspace = await workspaces.open(context.flowId);
      const status = await workspace.readCommand(command_id);
      return { command_id, running: status.running, exit_code: status.exitCode, output_tail: status.outputTail };
    },
  });
  return [readFile, listFiles, writeFile, runCommand, startCommand, readCommandOutput];
}

/** Normalizes a model path to one relative to the workspace, refusing paths that leave it. */
export function workspacePath(path: string): string {
  const normalized = posix.normalize(path.trim() === "" ? "." : path);
  if (posix.isAbsolute(normalized) || normalized === ".." || normalized.startsWith("../")) {
    throw new ToolExecutionError(`${path} is outside the workspace; use a path relative to the workspace directory`);
  }
  return normalized;
}

/** Decodes a UTF-8 prefix, dropping a character the cut split. */
function decodeUtf8Head(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes).replace(/\uFFFD$/u, "");
}

/** Keeps the last `maxBytes` UTF-8 bytes written, prefixed with {@link truncatedOutputPrefix} when cut. */
export class OutputTail {
  private kept: Buffer = Buffer.alloc(0);
  private cut = false;

  constructor(private readonly maxBytes: number) {}

  public append(data: string): void {
    this.kept = Buffer.concat([this.kept, Buffer.from(data, "utf8")]);
    if (this.kept.length > this.maxBytes) {
      this.kept = this.kept.subarray(this.kept.length - this.maxBytes);
      this.cut = true;
    }
  }

  public text(): string {
    // A cut can split a character; drop its leftover bytes.
    const text = new TextDecoder().decode(this.kept).replace(/^\uFFFD+/u, "");
    return this.cut ? truncatedOutputPrefix + text : text;
  }
}

/** Settles like `work`, or rejects with the abort reason as soon as `signal` aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
