// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rename, symlink, unlink } from "node:fs/promises";
import { setImmediate as setImmediatePromise } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { describe, mock, test } from "node:test";

import { ToolExecutionError, type AgentTurnContext, type DeferredToolExecution, type ToolPolicy } from "@superdurable/dex-agents";

import {
  LocalToolSource,
  TurnConfigResolver,
  namespaceSessionFlowType,
  resolveConfig,
  resolveTurnToolPolicy,
  workspaceFileWriteTag,
} from "../../src/index.js";
import { WorkspaceFileRefusedError, WorkspaceFiles } from "../../src/local-tools/workspace-files.js";

function newWorkspace(): { root: string; workspace: string; files: WorkspaceFiles } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dex-agents-boundary-")));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(root, "outside.txt"), "outside secret");
  mkdirSync(join(root, "outside-dir"));
  return { root, workspace, files: new WorkspaceFiles(workspace) };
}

describe("the workspace boundary of the file tools", () => {
  test("an approval preview reads only the file a write would replace, never through a link", async () => {
    const { root, workspace, files } = newWorkspace();
    mkdirSync(join(workspace, "notes"));
    writeFileSync(join(workspace, "notes", "a.txt"), "inside");
    writeFileSync(join(root, "outside-dir", "a.txt"), "outside secret");
    symlinkSync(join(workspace, "notes", "a.txt"), join(workspace, "link.txt"));
    symlinkSync(join(root, "outside-dir"), join(workspace, "outside-link"));
    symlinkSync(join(workspace, "notes"), join(workspace, "notes-link"));

    assert.deepEqual(files.readTextForPreview("notes/a.txt", 1024), { displayPath: "notes/a.txt", text: "inside" });
    // The write refuses a final link, so the preview reads nothing through one.
    assert.equal(files.readTextForPreview("link.txt", 1024), undefined);
    await assert.rejects(files.writeFile("link.txt", "x"), /symbolic link/);
    assert.equal(files.readTextForPreview("outside-link/a.txt", 1024), undefined);
    assert.equal(files.readTextForPreview("../outside.txt", 1024), undefined);
    assert.equal(files.readTextForPreview(join(root, "outside.txt"), 1024), undefined);
    // A directory link that stays inside works, as it does for the write.
    assert.deepEqual(files.readTextForPreview("notes-link/a.txt", 1024), { displayPath: "notes/a.txt", text: "inside" });
    assert.deepEqual(files.readTextForPreview("notes/new/b.txt", 1024), { displayPath: "notes/new/b.txt", text: null });
    assert.equal(files.readTextForPreview("outside-link/new/b.txt", 1024), undefined);
    assert.equal(files.readTextForPreview("notes/a.txt", 3), undefined);
  });

  test("an approval preview gives no text when a directory is swapped for an outside link during the open", () => {
    const { root, workspace, files } = newWorkspace();
    mkdirSync(join(workspace, "notes"));
    writeFileSync(join(workspace, "notes", "a.txt"), "inside");
    writeFileSync(join(root, "outside-dir", "a.txt"), "outside secret");
    const originalOpenSync = fs.openSync;
    const swapped = mock.method(fs, "openSync", (...openArguments: Parameters<typeof fs.openSync>) => {
      renameSync(join(workspace, "notes"), join(workspace, "notes-real"));
      symlinkSync(join(root, "outside-dir"), join(workspace, "notes"));
      try {
        return originalOpenSync(...openArguments);
      } finally {
        unlinkSync(join(workspace, "notes"));
        renameSync(join(workspace, "notes-real"), join(workspace, "notes"));
      }
    });
    syncBuiltinESMExports();
    try {
      assert.equal(files.readTextForPreview("notes/a.txt", 1024), undefined);
      assert.equal(swapped.mock.callCount(), 1);
    } finally {
      swapped.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(files.readTextForPreview("notes/a.txt", 1024), { displayPath: "notes/a.txt", text: "inside" });
  });

  test("a hard link to an outside file is refused for reads, writes, and edits", async () => {
    const { root, workspace, files } = newWorkspace();
    linkSync(join(root, "outside.txt"), join(workspace, "linked.txt"));
    await assert.rejects(files.readFile("linked.txt"), /has 2 hard links/);
    await assert.rejects(files.writeFile("linked.txt", "changed"), /has 2 hard links/);
    await assert.rejects(files.editFile("linked.txt", "secret", "public"), /has 2 hard links/);
    assert.equal(readFileSync(join(root, "outside.txt"), "utf8"), "outside secret");
    assert.equal(await files.searchFiles("secret", "."), "no matches");
  });

  test("a directory swapped for a link to the outside is refused on the next call", async () => {
    const { root, workspace, files } = newWorkspace();
    mkdirSync(join(workspace, "notes"));
    assert.equal(await files.writeFile("notes/a.txt", "first"), "wrote 5 bytes to notes/a.txt");
    renameSync(join(workspace, "notes"), join(workspace, "notes-old"));
    symlinkSync(join(root, "outside-dir"), join(workspace, "notes"));
    await assert.rejects(files.writeFile("notes/a.txt", "second"), /outside the workspace/);
    await assert.rejects(files.readFile("notes/a.txt"), /outside the workspace/);
    await assert.rejects(files.listDirectory("notes"), /outside the workspace/);
    assert.equal(existsSync(join(root, "outside-dir", "a.txt")), false);
  });

  test("a file swapped for a link is refused, and writing never follows a link", async () => {
    const { root, workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "data.txt"), "inside");
    assert.equal(await files.readFile("data.txt"), "inside");
    renameSync(join(workspace, "data.txt"), join(workspace, "data-old.txt"));
    symlinkSync(join(root, "outside.txt"), join(workspace, "data.txt"));
    await assert.rejects(files.readFile("data.txt"), /outside the workspace/);
    await assert.rejects(files.writeFile("data.txt", "overwrite"), /symbolic link/);
    assert.equal(readFileSync(join(root, "outside.txt"), "utf8"), "outside secret");
  });

  test("case variants resolve by the file system on a case-insensitive file system", async (context) => {
    const { root, workspace, files } = newWorkspace();
    if (!existsSync(workspace.toUpperCase())) {
      context.skip("the file system is case-sensitive");
      return;
    }
    writeFileSync(join(workspace, "Notes.txt"), "inside");
    assert.equal(await files.readFile(join(workspace.toUpperCase(), "NOTES.TXT")), "inside");
    await assert.rejects(files.readFile("../OUTSIDE.TXT"), /outside the workspace/);
    await assert.rejects(files.readFile(join(root.toUpperCase(), "OUTSIDE.TXT")), /outside the workspace/);
  });

  test("a search never returns outside content while a directory is swapped concurrently", async () => {
    const { root, workspace, files } = newWorkspace();
    writeFileSync(join(root, "outside-dir", "secret.txt"), "outside secret");
    mkdirSync(join(workspace, "notes"));
    writeFileSync(join(workspace, "notes", "secret.txt"), "inside note");
    let isSwapping = true;
    const swapper = (async () => {
      while (isSwapping) {
        await rename(join(workspace, "notes"), join(workspace, "notes-real"));
        await symlink(join(root, "outside-dir"), join(workspace, "notes"));
        await setImmediatePromise();
        await unlink(join(workspace, "notes"));
        await rename(join(workspace, "notes-real"), join(workspace, "notes"));
        await setImmediatePromise();
      }
    })();
    try {
      for (let iteration = 0; iteration < 300; iteration += 1) {
        const result = await files.searchFiles("secret", ".").catch((error: unknown) => String(error));
        assert.doesNotMatch(result, /outside secret/, `iteration ${iteration}`);
        const read = await files.readFile("notes/secret.txt").catch((error: unknown) => String(error));
        assert.doesNotMatch(read, /outside secret/, `iteration ${iteration}`);
      }
    } finally {
      isSwapping = false;
      await swapper;
    }
  });

  test("edit_file refuses to replace a file that changed after it was read", async () => {
    const { workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "draft.txt"), "first version\n");
    const replaceFile = (files as unknown as { replaceFile: (...parameters: unknown[]) => Promise<string> }).replaceFile.bind(files);
    (files as unknown as { replaceFile: (...parameters: unknown[]) => Promise<string> }).replaceFile = async (
      ...parameters: unknown[]
    ) => {
      writeFileSync(join(workspace, "draft.txt"), "first version, edited by the user meanwhile\n");
      return replaceFile(...parameters);
    };
    await assert.rejects(files.editFile("draft.txt", "first", "second"), /changed after edit_file read it; read the file again/);
    assert.equal(readFileSync(join(workspace, "draft.txt"), "utf8"), "first version, edited by the user meanwhile\n");
  });

  test("edit_file replaces exactly one occurrence", async () => {
    const { workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "todo.txt"), "buy milk\nbuy bread\n");
    await assert.rejects(files.editFile("todo.txt", "buy", "sell"), /occurs 2 times/);
    await assert.rejects(files.editFile("todo.txt", "eggs", "ham"), /does not occur/);
    await assert.rejects(files.editFile("missing.txt", "a", "b"), /does not exist/);
    assert.equal(await files.editFile("todo.txt", "milk", "oat milk $&"), "edited todo.txt: replaced 1 occurrence");
    assert.equal(readFileSync(join(workspace, "todo.txt"), "utf8"), "buy oat milk $&\nbuy bread\n");
  });

  test("the byte, stat, and listing methods refuse outside links and hard links", async () => {
    const { root, workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "notes.txt"), "inside");
    symlinkSync(join(root, "outside.txt"), join(workspace, "secret.txt"));
    symlinkSync(join(root, "outside-dir"), join(workspace, "secret-dir"));
    linkSync(join(root, "outside.txt"), join(workspace, "linked.txt"));
    assert.equal((await files.readFileWithVersion("notes.txt")).bytes.toString("utf8"), "inside");
    assert.equal((await files.readFileWithVersion("notes.txt", 6)).bytes.length, 6);
    await assert.rejects(files.readFileWithVersion("notes.txt", 5), /larger than 5 bytes/);
    for (const invalidLimit of [Number.NaN, -1, 1.5, 64 * 1024 * 1024 + 1]) {
      await assert.rejects(files.readFileWithVersion("notes.txt", invalidLimit), TypeError);
    }
    await assert.rejects(files.readFileWithVersion("secret.txt"), /outside the workspace/);
    await assert.rejects(files.readFileWithVersion(join(workspace, "linked.txt")), /has 2 hard links/);
    await assert.rejects(files.statExisting("secret.txt"), /outside the workspace/);
    await assert.rejects(files.readDirectoryEntries("secret-dir"), /outside the workspace/);
    assert.ok((await files.statExisting(".")).isDirectory());
    assert.deepEqual(
      (await files.readDirectoryEntries(".")).map((entry) => [entry.name, entry.isDirectory, entry.isSymbolicLink]),
      [
        ["linked.txt", false, false],
        ["notes.txt", false, false],
        ["secret-dir", false, true],
        ["secret.txt", false, true],
      ],
    );
  });

  test("the byte, stat, and listing methods refuse a path swapped for an outside link after a check", async () => {
    const { root, workspace, files } = newWorkspace();
    mkdirSync(join(workspace, "notes"));
    writeFileSync(join(workspace, "notes", "a.txt"), "inside");
    assert.ok((await files.statExisting("notes/a.txt")).isFile());
    assert.equal((await files.readDirectoryEntries("notes")).length, 1);
    renameSync(join(workspace, "notes"), join(workspace, "notes-old"));
    symlinkSync(join(root, "outside-dir"), join(workspace, "notes"));
    writeFileSync(join(root, "outside-dir", "a.txt"), "outside secret");
    await assert.rejects(files.statExisting("notes/a.txt"), /outside the workspace/);
    await assert.rejects(files.readDirectoryEntries("notes"), /outside the workspace/);
    await assert.rejects(files.readFileWithVersion("notes/a.txt"), /outside the workspace/);
  });

  test("a FIFO in the workspace is refused at once, never blocking a read or a search", async () => {
    const { workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "notes.txt"), "inside");
    const fifoCreation = spawnSync("mkfifo", [join(workspace, "pipe")]);
    assert.equal(fifoCreation.status, 0, String(fifoCreation.stderr));
    const startedAt = Date.now();
    await assert.rejects(files.readFile("pipe"), (error: unknown) => error instanceof WorkspaceFileRefusedError && /not a regular file/.test(error.message));
    await assert.rejects(files.readFileWithVersion("pipe"), /not a regular file/);
    assert.equal(await files.searchFiles("inside", "."), "notes.txt:1: inside");
    assert.ok(Date.now() - startedAt < 5_000, "nothing blocked on the FIFO");
    const pipeEntry = (await files.readDirectoryEntries(".")).find((entry) => entry.name === "pipe");
    assert.deepEqual([pipeEntry?.isFile, pipeEntry?.isDirectory, pipeEntry?.isSymbolicLink], [false, false, false]);
  });

  test("refusals are WorkspaceFileRefusedError, and a failure after the rename is not", async () => {
    const { root, workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "draft.txt"), "before");
    symlinkSync(join(root, "outside.txt"), join(workspace, "secret.txt"));
    linkSync(join(root, "outside.txt"), join(workspace, "linked.txt"));
    const isRefusal = (error: unknown): boolean => error instanceof WorkspaceFileRefusedError;
    await assert.rejects(files.readFileWithVersion("secret.txt"), isRefusal);
    await assert.rejects(files.writeFile("linked.txt", "x"), isRefusal);
    await assert.rejects(files.writeFile("secret.txt", "x"), isRefusal);
    await assert.rejects(files.readDirectoryEntries("draft.txt"), (error: unknown) => isRefusal(error) && /is not a directory/.test(String(error)));
    const { version } = await files.readFileWithVersion("draft.txt");
    writeFileSync(join(workspace, "draft.txt"), "changed");
    await assert.rejects(files.replaceFileIfUnchanged("draft.txt", "after", version), isRefusal);

    // The post-rename check fails as if the directory had been swapped right after the rename.
    (files as unknown as { isOpenedFileAt: () => Promise<boolean> }).isOpenedFileAt = () => Promise.resolve(false);
    await assert.rejects(
      files.writeFile("draft.txt", "after"),
      (error: unknown) => error instanceof ToolExecutionError && !isRefusal(error) && /changed while it was written/.test(error.message),
    );
  });

  test("replaceFileIfUnchanged writes the read version and refuses a changed file, a link, or a hard link", async () => {
    const { root, workspace, files } = newWorkspace();
    writeFileSync(join(workspace, "draft.txt"), "first\n");
    const { version } = await files.readFileWithVersion("draft.txt");
    assert.equal(await files.replaceFileIfUnchanged("draft.txt", "second\n", version), "wrote 7 bytes to draft.txt");
    assert.equal(readFileSync(join(workspace, "draft.txt"), "utf8"), "second\n");

    const { version: secondVersion } = await files.readFileWithVersion("draft.txt");
    writeFileSync(join(workspace, "draft.txt"), "edited meanwhile\n");
    await assert.rejects(files.replaceFileIfUnchanged("draft.txt", "third\n", secondVersion), /changed after/);
    assert.equal(readFileSync(join(workspace, "draft.txt"), "utf8"), "edited meanwhile\n");

    const { version: thirdVersion } = await files.readFileWithVersion("draft.txt");
    renameSync(join(workspace, "draft.txt"), join(workspace, "draft-old.txt"));
    symlinkSync(join(root, "outside.txt"), join(workspace, "draft.txt"));
    await assert.rejects(files.replaceFileIfUnchanged("draft.txt", "third\n", thirdVersion), /symbolic link/);
    linkSync(join(root, "outside.txt"), join(workspace, "linked.txt"));
    await assert.rejects(files.replaceFileIfUnchanged("linked.txt", "third\n", thirdVersion), /has 2 hard links/);
    assert.equal(readFileSync(join(root, "outside.txt"), "utf8"), "outside secret");
  });
});

describe("tool Step authorization on the executing Worker", () => {
  test("a shell call without approval is refused when this Worker's allow list lacks the command", async () => {
    const { workspace } = newWorkspace();
    const effective = resolveConfig({ local_tools: { shell: { enabled: true, allow: [] } } }, "builtin", "m");
    const turns = new TurnConfigResolver(effective, null, () => undefined, () => Promise.resolve(undefined));
    const source = new LocalToolSource(workspace, new Set(["shell"]), turns, () => undefined);
    const call = {
      flowId: "session-1",
      toolCall: {
        toolCallId: "call-1",
        turnId: "turn-1",
        toolName: "run_shell_command",
        arguments: JSON.stringify({ command: "echo ran > ran.txt" }),
        requiresApproval: false,
      },
      cancellationSignal: new AbortController().signal,
    } as unknown as DeferredToolExecution;
    await assert.rejects(source.executeDeferredToolCall(call), /not on the shell allow list of the Worker that ran it/);
    assert.equal(existsSync(join(workspace, "ran.txt")), false);
    const approved = { ...call, toolCall: { ...call.toolCall, requiresApproval: true } } as DeferredToolExecution;
    assert.match(String((await source.executeDeferredToolCall(approved) as { output: string }).output), /exit code 0/);
    assert.equal(existsSync(join(workspace, "ran.txt")), true);
  });

  test("the turn's own settings apply in the tool Step, and another turn's copy reads as none", async () => {
    const effective = resolveConfig({ local_tools: { shell: { enabled: true, allow: ["ls", "pwd"] } } }, "builtin", "m");
    const stored = { turnId: "turn-2", sessionSettings: { local_tools: { shell: { allow: ["ls"] } } } };
    const turns = new TurnConfigResolver(effective, null, () => undefined, () => Promise.resolve(stored));
    assert.deepEqual((await turns.resolveToolStep({ flowId: "s", turnId: "turn-2" })).local_tools.shell.allow, ["ls"]);
    assert.deepEqual((await turns.resolveToolStep({ flowId: "s", turnId: "turn-1" })).local_tools.shell.allow, ["ls", "pwd"]);
  });
});

describe("session Flow types", () => {
  const base = { hostName: "host", userId: "501", configIdentity: "/home/a/.dex/agents/x.yaml", workspace: "/home/a/w" };

  test("the same environment gives the same type, and a changed workspace or user gives another", () => {
    assert.equal(namespaceSessionFlowType("Agent", base), namespaceSessionFlowType("Agent", { ...base }));
    assert.match(namespaceSessionFlowType("Agent", base), /^Agent-[0-9a-z]{6}$/);
    assert.notEqual(namespaceSessionFlowType("Agent", base), namespaceSessionFlowType("Agent", { ...base, workspace: "/home/a/other" }));
    assert.notEqual(namespaceSessionFlowType("Agent", base), namespaceSessionFlowType("Agent", { ...base, userId: "502" }));
  });

  test("two homes running on the defaults get different types", () => {
    const first = { ...base, configIdentity: "defaults", workspace: "/home/a/dex-agent-workspace" };
    const second = { ...base, userId: "502", configIdentity: "defaults", workspace: "/home/b/dex-agent-workspace" };
    assert.notEqual(namespaceSessionFlowType("Agent", first), namespaceSessionFlowType("Agent", second));
    assert.notEqual(namespaceSessionFlowType("Agent", first), namespaceSessionFlowType("Agent", { ...first, userId: "502" }));
  });
});

describe("local tool policies", () => {
  const turnConfig = resolveConfig({ approval: { always: ["read_file"] } }, "builtin", "m");
  function turnWith(toolPolicies: Record<string, ToolPolicy>): AgentTurnContext {
    return { toolPolicies } as unknown as AgentTurnContext;
  }

  test("an explicit policy can raise a local tool's effect and approval but never lower them", () => {
    assert.deepEqual(
      resolveTurnToolPolicy(turnWith({ run_shell_command: { effect: "read" } }), "run_shell_command", "non_idempotent_write", false, turnConfig),
      { effect: "non_idempotent_write", requiresApproval: true },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(
        turnWith({ browser_click: { effect: "read", requiresApproval: false } }),
        "browser_click",
        "non_idempotent_write",
        true,
        turnConfig,
      ),
      { effect: "non_idempotent_write", requiresApproval: true },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(turnWith({ fetch_web_page: { effect: "non_idempotent_write" } }), "fetch_web_page", "read", false, turnConfig),
      { effect: "non_idempotent_write", requiresApproval: true },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(
        turnWith({ fetch_web_page: { effect: "non_idempotent_write", requiresApproval: false } }),
        "fetch_web_page",
        "read",
        false,
        turnConfig,
      ),
      { effect: "non_idempotent_write", requiresApproval: false },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(
        turnWith({ run_shell_command: { effect: "read", requiresApproval: false } }),
        "run_shell_command",
        "non_idempotent_write",
        false,
        turnConfig,
      ),
      { effect: "non_idempotent_write", requiresApproval: false },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(
        turnWith({ fetch_web_page: { effect: "read", requiresApproval: true } }),
        "fetch_web_page",
        "read",
        false,
        turnConfig,
      ),
      { effect: "read", requiresApproval: true },
    );
    assert.deepEqual(resolveTurnToolPolicy(turnWith({}), "write_file", "idempotent_write", true, turnConfig), {
      effect: "idempotent_write",
      requiresApproval: true,
    });
  });

  test("approval.always wins over an explicit policy, and no approval mode or rule approves it", () => {
    assert.deepEqual(
      resolveTurnToolPolicy(turnWith({ read_file: { effect: "read", requiresApproval: false } }), "read_file", "read", false, turnConfig),
      { effect: "read", requiresApproval: true, autoApprovalTag: "never" },
    );
    assert.deepEqual(
      resolveTurnToolPolicy(turnWith({}), "read_file", "read", false, turnConfig, {
        autoApprovalTag: "low_risk",
        approvalRuleArgument: "path",
      }),
      { effect: "read", requiresApproval: true, autoApprovalTag: "never", approvalRuleArgument: "path" },
    );
  });

  test("an explicit never tag wins over the tool's own tag", () => {
    const noAlways = { ...turnConfig, approval: { always: [] } };
    assert.deepEqual(
      resolveTurnToolPolicy(
        turnWith({ write_file: { effect: "idempotent_write", autoApprovalTag: "never" } }),
        "write_file",
        "idempotent_write",
        true,
        noAlways,
        { autoApprovalTag: "low_risk" },
      ),
      { effect: "idempotent_write", requiresApproval: true, autoApprovalTag: "never" },
    );
  });

  test("a file write is low_risk inside the workspace and never outside it, in .git or .dex, or at a protected path", () => {
    const workspace = "/work/space";
    const protectedPaths = new Set(["/work/space/agent.yaml"]);
    assert.equal(workspaceFileWriteTag(workspace, "src/app.ts", protectedPaths), "low_risk");
    assert.equal(workspaceFileWriteTag(workspace, "/work/space/notes.md", protectedPaths), "low_risk");
    assert.equal(workspaceFileWriteTag(workspace, "../outside.txt", protectedPaths), "never");
    assert.equal(workspaceFileWriteTag(workspace, "/tmp/outside.txt", protectedPaths), "never");
    assert.equal(workspaceFileWriteTag(workspace, ".git/config", protectedPaths), "never");
    assert.equal(workspaceFileWriteTag(workspace, "sub/.dex/state", protectedPaths), "never");
    assert.equal(workspaceFileWriteTag(workspace, "agent.yaml", protectedPaths), "never");
    assert.equal(workspaceFileWriteTag(workspace, "sub/../agent.yaml", protectedPaths), "never");
  });
});
