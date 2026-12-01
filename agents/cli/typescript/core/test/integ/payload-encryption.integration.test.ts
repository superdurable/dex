// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Payload encryption with a key file: dexcli dev, stored ciphertext, resume, fork, and keys; the twin of the Python
// CLI core's tests/test_payload_encryption.py.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { promisify } from "node:util";

import { findFreeLoopbackPorts, PrivateDexEngine } from "@superdurable/dex-agents/testing";

import { CliProcess, TestHome, enginePorts } from "../fixtures/cli-test-support.js";
import { PseudoTerminalCli } from "../fixtures/terminal-ui-test-support.js";

const runFile = promisify(execFile);

const noConnectorsConfig = "connectors: {enabled: []}\nlocal_tools: {browser: false}\n";
const keyFileName = "payload-keys.json";
const encryptedMarker = "__dexEncryptedValue";
const titleWarning =
  "Warning: sessions.summary is on, so each session's title, the start of its first message, is stored in " +
  "plaintext although payload encryption is on.";
const plainChatLine = "Plain chat: the terminal UI cannot read encrypted sessions yet, and payload encryption is on.";

function dexcli(): string {
  const path = process.env.DEXCLI;
  if (path === undefined || path === "") {
    throw new Error("DEXCLI must name the dexcli binary");
  }
  return path;
}

async function generateKeyFile(path: string): Promise<string> {
  mkdirSync(dirname(path), { recursive: true });
  await runFile(dexcli(), ["codec-server", "keygen", "-o", path], { timeout: 30_000 });
  return path;
}

function encryptedConfig(keyFile: string, extra = ""): string {
  return `${noConnectorsConfig}dex: {payload_encryption: {key_file: ${JSON.stringify(keyFile)}}}\n${extra}`;
}

describe("payload encryption", () => {
  const processes: CliProcess[] = [];
  const terminals: PseudoTerminalCli[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "dex-agents-payload-encryption-"));

  afterEach(async () => {
    // SIGTERM lets each command stop the dexcli dev it started.
    for (const cli of processes.splice(0)) {
      await cli.terminate();
    }
    for (const terminal of terminals.splice(0)) {
      await terminal.kill();
    }
  });

  function start(home: TestHome, commandArguments: readonly string[] = [], environment: NodeJS.ProcessEnv = {}): CliProcess {
    const cli = CliProcess.start(home, commandArguments, environment);
    processes.push(cli);
    return cli;
  }

  async function run(
    home: TestHome,
    commandArguments: readonly string[],
    environment: NodeJS.ProcessEnv = {},
  ): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
    const cli = start(home, commandArguments, environment);
    cli.endInput();
    const code = await cli.waitForExit();
    return { code, stdout: cli.stdout.all, stderr: cli.stderr.all };
  }

  async function say(cli: CliProcess, text: string, answer: string): Promise<void> {
    cli.writeLine(text);
    await cli.stdout.waitFor(answer);
  }

  async function exit(cli: CliProcess): Promise<void> {
    cli.writeLine("/exit");
    assert.equal(await cli.waitForExit(), 0);
  }

  /** Returns `dexcli flow state` from a fresh home, which has no dexcli dev codec file. */
  async function flowState(address: string, flowId: string, codec: readonly string[] = []): Promise<string> {
    const home = mkdtempSync(join(scratch, "flow-home-"));
    const { stdout } = await runFile(dexcli(), ["flow", "state", "-server", address, ...codec, flowId], {
      env: { PATH: process.env.PATH ?? "", HOME: home },
      timeout: 60_000,
    });
    return stdout;
  }

  test("encrypted sessions resume and fork, a wrong key is refused, and plaintext sessions keep working", async () => {
    const [dexPort, webPort] = await findFreeLoopbackPorts(2);
    const home = new TestHome({ dexPort: dexPort ?? 0, webPort: webPort ?? 0 });
    const address = `127.0.0.1:${dexPort}`;
    const keyFile = await generateKeyFile(join(dirname(home.configPath), keyFileName));
    const wrongKeyFile = await generateKeyFile(join(scratch, "wrong-keys.json"));

    // A plaintext session from before encryption was turned on.
    home.writeConfig(noConnectorsConfig);
    const plain = start(home);
    const plainId = await plain.waitForSession();
    await say(plain, "plain apple", "echo: plain apple");
    await exit(plain);

    // A relative key_file is relative to the configuration file's directory.
    home.writeConfig(encryptedConfig(keyFileName));
    const chat = start(home);
    const sessionId = await chat.waitForSession();
    await say(chat, "remember the apple", "echo: remember the apple");

    const codecServer = (await (await fetch(`http://127.0.0.1:${webPort}/api/codec-server`)).json()) as {
      configured?: unknown;
      endpoint?: unknown;
    };
    assert.equal(codecServer.configured, true);
    assert.match(String(codecServer.endpoint), /^http:\/\/127\.0\.0\.1:/);

    const withoutCodec = await flowState(address, sessionId);
    assert.ok(withoutCodec.includes(encryptedMarker));
    assert.ok(!withoutCodec.includes("remember the apple"));
    const withCodec = await flowState(address, sessionId, ["-codec-key-file", keyFile]);
    assert.ok(withCodec.includes("remember the apple"));
    assert.ok(!withCodec.includes(encryptedMarker));

    // sessions reuses this dexcli dev, which has a codec server, and lists no plaintext title.
    const listed = await run(home, ["sessions"]);
    assert.equal(listed.code, 0, listed.stderr);
    assert.ok(listed.stdout.includes(sessionId), listed.stdout);
    assert.ok(!listed.stdout.includes("remember the apple"), listed.stdout);
    await exit(chat);

    // DEX_CODEC_KEY_FILE overrides the file; a key file without the session's key is refused.
    const refused = await run(home, ["--resume", sessionId], { DEX_CODEC_KEY_FILE: wrongKeyFile });
    assert.equal(refused.code, 1, refused.stderr);
    assert.ok(
      refused.stderr.includes(
        `dex-agents-scripted: the payload key file ${wrongKeyFile} cannot decrypt or encrypt a session value ` +
          "(authentication_failed, key ID k1). Use the key file that encrypted the session; " +
          "dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names it.",
      ),
      refused.stderr,
    );
    assert.ok(!/\n\s+at /.test(refused.stderr), refused.stderr);

    // The right key resumes; the terminal UI falls back to plain chat with encryption on.
    const terminal = PseudoTerminalCli.start(home, ["--resume", sessionId]);
    terminals.push(terminal);
    await terminal.terminal.waitFor(plainChatLine);
    await terminal.terminal.waitFor(`Session ${sessionId}.`);
    terminal.type("history\r");
    await terminal.terminal.waitFor("history: remember the apple");
    terminal.type("/exit\r");
    assert.equal(await terminal.waitForExit(), 0);

    const forked = await run(home, ["fork", sessionId]);
    assert.equal(forked.code, 0, forked.stderr);
    const forkId = /into session (\S+)\./.exec(forked.stdout)?.[1];
    assert.ok(forkId !== undefined, forked.stdout);
    const forkChat = start(home, ["--resume", forkId]);
    assert.equal(await forkChat.waitForSession(), forkId);
    await say(forkChat, "history", "history: remember the apple");
    await exit(forkChat);

    // The plaintext session, started with the indexed summary, continues under encryption's auto.
    const continued = start(home, ["--resume", plainId]);
    assert.equal(await continued.waitForSession(), plainId);
    await say(continued, "history", "history: plain apple");
    await say(continued, "new pear", "echo: new pear");
    // Values written before encryption stay plaintext; new ones are encrypted.
    const mixed = await flowState(address, plainId);
    assert.ok(mixed.includes("plain apple"));
    assert.ok(mixed.includes(encryptedMarker));
    assert.ok(!mixed.includes("new pear"));
    await exit(continued);

    // An explicit summary on keeps the plaintext title and warns once.
    home.writeConfig(encryptedConfig(keyFileName, "sessions: {summary: on}\n"));
    const warned = start(home, ["--resume", plainId]);
    await warned.waitForSession();
    assert.equal(warned.stderr.all.split(titleWarning).length - 1, 1, warned.stderr.all);
    await say(warned, "history", "history: plain apple");
    await exit(warned);

    // With encryption off again, the encrypted session fails with one line.
    home.writeConfig(noConnectorsConfig);
    const unencrypted = await run(home, ["--resume", sessionId]);
    assert.equal(unencrypted.code, 1, unencrypted.stderr);
    assert.ok(
      unencrypted.stderr.includes(
        "dex-agents-scripted: the session holds encrypted values, but payload encryption is off. Set " +
          "dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE to the key file that encrypted the session.",
      ),
      unencrypted.stderr,
    );
    assert.ok(!/\n\s+at /.test(unencrypted.stderr), unencrypted.stderr);
  });

  describe("with a running dexcli dev without a codec server", () => {
    let engine: PrivateDexEngine;

    before(async () => {
      engine = await PrivateDexEngine.start();
    });

    after(async () => {
      await engine?.stop();
    });

    test("the command refuses to reuse it", async () => {
      const home = new TestHome(enginePorts(engine));
      const keyFile = await generateKeyFile(join(scratch, "reuse-keys.json"));
      home.writeConfig(encryptedConfig(keyFile));
      const completed = await run(home, ["sessions"]);
      assert.equal(completed.code, 1, completed.stderr);
      const { webPort } = enginePorts(engine);
      assert.ok(
        completed.stderr.includes(
          `the running dexcli dev at http://127.0.0.1:${webPort} has no codec server, so Dex Web cannot decrypt ` +
            "the encrypted sessions. Stop that dexcli dev and run this command again, or restart it with: " +
            `dexcli dev -codec-key-file ${keyFile}`,
        ),
        completed.stderr,
      );
    });
  });

  test("an invalid or missing key file fails before any Dex server", async () => {
    const [dexPort, webPort] = await findFreeLoopbackPorts(2);
    const home = new TestHome({ dexPort: dexPort ?? 0, webPort: webPort ?? 0 });
    const invalid = join(scratch, "invalid-keys.json");
    writeFileSync(invalid, '{"keys": {}}', { mode: 0o600 });
    home.writeConfig(encryptedConfig(invalid));
    const invalidRun = await run(home, ["sessions"]);
    assert.equal(invalidRun.code, 2, invalidRun.stderr);
    assert.ok(
      invalidRun.stderr.includes(
        `the payload key file ${invalid} that dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names is not a ` +
          "valid key file: ",
      ),
      invalidRun.stderr,
    );
    assert.ok(!invalidRun.stderr.includes("dexcli dev"), invalidRun.stderr);

    const missing = join(scratch, "missing-keys.json");
    const missingRun = await run(home, ["sessions"], { DEX_CODEC_KEY_FILE: missing });
    assert.equal(missingRun.code, 2, missingRun.stderr);
    assert.ok(
      missingRun.stderr.includes(
        `cannot read the payload key file ${missing} that dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names: `,
      ),
      missingRun.stderr,
    );
    assert.ok(!missingRun.stderr.includes("dexcli dev"), missingRun.stderr);
  });
});
