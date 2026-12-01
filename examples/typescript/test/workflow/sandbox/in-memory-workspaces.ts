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

// In-memory sandboxes for tests, with no Daytona account. Commands are a tiny script language:
//   "exit <n>"   ends at once with exit code n and writes "exit <n>" to stderr
//   "echo <text>" writes text to stdout and exits 0
//   "hold"       runs until finishCommand or killCommand

import { ToolExecutionError } from "@superdurable/dex-agents";

import type {
  CommandStatus,
  SandboxWorkspace,
  SandboxWorkspaces,
  WorkspaceEntry,
} from "../../../src/products/agent-harnesses/sandbox/sandbox-tools.js";

interface InMemoryCommand {
  readonly command: string;
  exitCode: number | null;
  killed: boolean;
  stdout: string;
  stderr: string;
  readonly ended: Promise<void>;
  end(): void;
}

/** One sandbox: files keyed by workspace path, and the commands started in it. */
export class InMemoryWorkspace implements SandboxWorkspace {
  public readonly files = new Map<string, string>();
  public readonly commands = new Map<string, InMemoryCommand>();
  public openCount = 0;

  constructor(public readonly sandboxName: string) {}

  public async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new ToolExecutionError(`${path} does not exist`);
    }
    return content;
  }

  public async listFiles(path: string): Promise<readonly WorkspaceEntry[]> {
    const prefix = path === "." ? "" : `${path}/`;
    const names = new Map<string, WorkspaceEntry>();
    for (const [filePath, content] of this.files) {
      if (!filePath.startsWith(prefix)) {
        continue;
      }
      const [name, ...rest] = filePath.slice(prefix.length).split("/");
      names.set(name!, { name: name!, isDirectory: rest.length > 0, sizeBytes: rest.length > 0 ? 0 : content.length });
    }
    return [...names.values()];
  }

  public async writeFile(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }

  public async startCommand(command: string): Promise<string> {
    let end!: () => void;
    const ended = new Promise<void>((resolve) => (end = resolve));
    const started: InMemoryCommand = { command, exitCode: null, killed: false, stdout: "", stderr: "", ended, end };
    const [verb, ...words] = command.split(" ");
    if (verb === "exit") {
      started.exitCode = Number(words[0]);
      started.stderr = `${command}\n`;
      end();
    } else if (verb === "echo") {
      started.exitCode = 0;
      started.stdout = `${words.join(" ")}\n`;
      end();
    }
    const commandId = `command-${this.commands.size + 1}`;
    this.commands.set(commandId, started);
    return commandId;
  }

  public async waitForCommand(commandId: string, timeoutSeconds: number): Promise<CommandStatus> {
    const command = this.requireCommand(commandId);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutSeconds * 1000)));
    await Promise.race([command.ended, timedOut]);
    clearTimeout(timer);
    return this.describe(command);
  }

  public async readCommand(commandId: string): Promise<CommandStatus> {
    return this.describe(this.requireCommand(commandId));
  }

  public async killCommand(commandId: string): Promise<void> {
    const command = this.requireCommand(commandId);
    if (!this.isRunning(command)) {
      return;
    }
    command.killed = true;
    command.end();
  }

  /** Ends a "hold" command with an exit code and stdout. */
  public finishCommand(commandId: string, exitCode: number, stdout: string): void {
    const command = this.requireCommand(commandId);
    command.exitCode = exitCode;
    command.stdout += stdout;
    command.end();
  }

  public isRunning(command: InMemoryCommand): boolean {
    return command.exitCode === null && !command.killed;
  }

  private requireCommand(commandId: string): InMemoryCommand {
    const command = this.commands.get(commandId);
    if (command === undefined) {
      throw new ToolExecutionError(`no command with ID ${commandId} in this workspace`);
    }
    return command;
  }

  private describe(command: InMemoryCommand): CommandStatus {
    return {
      running: this.isRunning(command),
      exitCode: command.exitCode,
      timedOut: false,
      stdout: command.stdout,
      stderr: command.stderr,
      outputTail: command.stdout + command.stderr,
    };
  }
}

/** Sandboxes keyed by name, which the tools set to the Flow ID. */
export class InMemoryWorkspaces implements SandboxWorkspaces {
  public readonly sandboxes = new Map<string, InMemoryWorkspace>();

  public async open(flowId: string): Promise<SandboxWorkspace> {
    let sandbox = this.sandboxes.get(flowId);
    if (sandbox === undefined) {
      sandbox = new InMemoryWorkspace(flowId);
      this.sandboxes.set(flowId, sandbox);
    }
    sandbox.openCount += 1;
    return sandbox;
  }

  public sandbox(flowId: string): InMemoryWorkspace {
    const sandbox = this.sandboxes.get(flowId);
    if (sandbox === undefined) {
      throw new Error(`no sandbox named ${flowId}`);
    }
    return sandbox;
  }
}
