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
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { promisify } from "node:util";

import { findFreeLoopbackPorts, PrivateDexEngine } from "@superdurable/dex-agents/testing";

import { removeDexSecretVariables } from "../../src/index.js";
import { readCodecServerAnswer, requireCodecServerAnswer, type CodecServerAnswer } from "../../src/dex-server.js";
import { CliProcess, TestHome, enginePorts } from "../fixtures/cli-test-support.js";
import {
  FakeTerminalUi,
  PseudoTerminalCli,
  chatTranscript,
  ignoringLaunchNotices,
  readTranscript,
  type Transcript,
} from "../fixtures/terminal-ui-test-support.js";

const runFile = promisify(execFile);

const noConnectorsConfig = "connectors: {enabled: []}\nlocal_tools: {browser: false}\n";
const keyFileName = "payload-keys.json";
const encryptedMarker = "__dexEncryptedValue";
const titleWarning =
  "Warning: sessions.summary is on, so each session's title, the start of its first message, is stored in " +
  "plaintext although payload encryption is on.";
const unusableKeyFileLine =
  "the payload key file that dex.payload_encryption.key_file or DEX_CODEC_KEY_FILE names cannot be read or is not " +
  "a valid key file.";
/** Returns the plain chat line of a dexcli version whose terminal UI cannot read encrypted sessions. */
function plainChatLineOf(dexcliVersion: string): string {
  return (
    `Plain chat: dexcli ${dexcliVersion} cannot read encrypted sessions, and payload encryption is on. ` +
    "The terminal UI needs dexcli 1.48.2 or later; point DEXCLI at one."
  );
}
const plainChatLine = plainChatLineOf("1.48.1");

/** Returns the test dexcli's version and whether its terminal UI reads `dex.payload_codec`. */
async function describeDexcli(): Promise<{ readonly version: string; readonly isPayloadCodecRead: boolean }> {
  const { stdout } = await runFile(dexcli(), ["agents-tui", "--describe"], { timeout: 30_000 });
  const described = JSON.parse(stdout) as {
    readonly dexcli_version: string;
    readonly contracts: Readonly<Record<string, { readonly capabilities: readonly string[] }>>;
  };
  return {
    version: described.dexcli_version,
    isPayloadCodecRead: described.contracts["1"]?.capabilities.includes("payload_codec") ?? false,
  };
}

/**
 * Writes a dexcli whose `agents-tui --describe` lacks `payload_codec`, as before 1.48.2, and returns its path.
 * @param directory - Where the script goes.
 */
function writeDexcliWithoutPayloadCodec(directory: string): string {
  const described = JSON.stringify({
    dexcli_version: "1.48.1",
    contracts: {
      "1": {
        modes: {
          chat: { uses_methods: ["put_image", "start_session", "list_connectors", "open_url", "get_request_result"] },
          sessions: { uses_methods: [] },
          connectors: { uses_methods: ["list_connectors", "open_url"] },
        },
        capabilities: ["images", "plan_mode", "turn_control", "reasoning_effort", "launcher_session_switch"],
      },
    },
  });
  const quote = (text: string): string => `'${text.replaceAll("'", `'"'"'`)}'`;
  const path = join(directory, "older-dexcli");
  writeFileSync(
    path,
    "#!/bin/sh\n" +
      'if [ "$1" = agents-tui ] && [ "$2" = --describe ]; then\n' +
      `  printf '%s\\n' ${quote(described)}\n` +
      "  exit 0\n" +
      "fi\n" +
      `exec ${quote(dexcli())} "$@"\n`,
    { mode: 0o755 },
  );
  return path;
}
/** Returns `chat_ready_then_exit` for a resumed session of a command that starts its own `dexcli dev`. */
function resumedTranscript(): Transcript {
  const transcript = ignoringLaunchNotices(readTranscript("chat_ready_then_exit"));
  const [launch, ...rest] = transcript.steps;
  const message = launch?.message as { session: Record<string, unknown> };
  const ignore = [...((launch as { ignore?: string[] }).ignore ?? []), "session.previous_session_id"];
  const resumed = { ...launch, ignore, message: { ...message, session: { ...message.session, is_resumed: true } } };
  return { ...transcript, steps: [resumed, ...rest] };
}
const missingKeyFileLine =
  "the session holds encrypted values, but payload encryption is off. Set dex.payload_encryption.key_file or " +
  "DEX_CODEC_KEY_FILE to the key file that encrypted the session.";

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
  const homes: TestHome[] = [];

  afterEach(async () => {
    // SIGTERM lets each command stop the dexcli dev it started.
    for (const cli of processes.splice(0)) {
      await cli.terminate();
    }
    for (const terminal of terminals.splice(0)) {
      await terminal.kill();
    }
    // The homes hold the key files and the sessions' data, which the stopped dexcli dev no longer uses.
    for (const home of homes.splice(0)) {
      rmSync(home.directory, { recursive: true, force: true });
    }
  });

  after(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  function newHome(ports: { readonly dexPort: number; readonly webPort: number }): TestHome {
    const home = new TestHome(ports);
    homes.push(home);
    return home;
  }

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
    const home = newHome({ dexPort: dexPort ?? 0, webPort: webPort ?? 0 });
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

    // The right key resumes; a dexcli without payload_codec falls back to plain chat.
    const terminal = PseudoTerminalCli.start(home, ["--resume", sessionId], {
      DEXCLI: writeDexcliWithoutPayloadCodec(scratch),
    });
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

    // A fork of the titled plaintext source leaves out the title; copied values stay as they were.
    const titledFork = await run(home, ["fork", plainId]);
    assert.equal(titledFork.code, 0, titledFork.stderr);
    const titledForkId = /into session (\S+)\./.exec(titledFork.stdout)?.[1];
    assert.ok(titledForkId !== undefined, titledFork.stdout);
    const titledForkChat = start(home, ["--resume", titledForkId]);
    await titledForkChat.waitForSession();
    await say(titledForkChat, "fork pear", "echo: fork pear");
    const forkState = await flowState(address, titledForkId);
    assert.ok(forkState.includes("plain apple"));
    assert.ok(!forkState.includes("AgentSessionTitle"), forkState);
    assert.ok(!forkState.includes("fork pear"));
    assert.ok(forkState.includes(encryptedMarker));
    assert.ok((await flowState(address, plainId)).includes("AgentSessionTitle"));
    const titledListing = await run(home, ["sessions"]);
    assert.equal(titledListing.code, 0, titledListing.stderr);
    const listedLines = new Map(
      titledListing.stdout
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => [line.trim().split(/\s+/)[0] ?? "", line.trimEnd()] as const),
    );
    assert.ok(listedLines.get(plainId)?.endsWith("plain apple"), titledListing.stdout);
    assert.ok(!(listedLines.get(titledForkId) ?? "").includes("plain apple"), titledListing.stdout);
    await exit(titledForkChat);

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

    // An explicit summary on keeps the plaintext title and warns once per command.
    home.writeConfig(encryptedConfig(keyFileName, "sessions: {summary: on}\n"));
    const warned = start(home, ["--resume", plainId]);
    await warned.waitForSession();
    await say(warned, "history", "history: plain apple");
    await exit(warned);
    assert.equal(warned.stderr.all.split(titleWarning).length - 1, 1, warned.stderr.all);

    // A fork that the same command then opens warns once, before the fork, and opens the new session with the keys
    // it read at startup, even after the key file is gone. That holds for the plain chat; the terminal UI's processes
    // read the key file again.
    const forking = PseudoTerminalCli.start(home, ["fork", plainId], {
      DEXCLI: writeDexcliWithoutPayloadCodec(scratch),
    });
    terminals.push(forking);
    await forking.terminal.waitFor(/Open session \S+ now\?/);
    const movedKeyFile = join(scratch, "moved-keys.json");
    renameSync(keyFile, movedKeyFile);
    try {
      forking.type("y\r");
      await forking.terminal.waitFor(/Session \S+\. Type a message/);
      forking.type("after the move\r");
      await forking.terminal.waitFor("echo: after the move");
      forking.type("/exit\r");
      assert.equal(await forking.waitForExit(), 0);
    } finally {
      renameSync(movedKeyFile, keyFile);
    }
    const forkingOutput = forking.terminal.all;
    assert.equal(forkingOutput.split(titleWarning).length - 1, 1, forkingOutput);
    assert.ok(forkingOutput.indexOf(titleWarning) < forkingOutput.indexOf("Forked session"), forkingOutput);

    // With a terminal, the outcome depends on the dexcli. One that reads dex.payload_codec gets the session, and its
    // Worker host reads the moved key file again: exit 2, with a line that leaves out the path. An older one gets the
    // plain chat line, and the chat keeps the keys read at startup.
    const described = await describeDexcli();
    const forkingWithTerminalUi = PseudoTerminalCli.start(home, ["fork", plainId]);
    terminals.push(forkingWithTerminalUi);
    await forkingWithTerminalUi.terminal.waitFor(/Open session \S+ now\?/);
    renameSync(keyFile, movedKeyFile);
    try {
      forkingWithTerminalUi.type("y\r");
      if (described.isPayloadCodecRead) {
        const code = await forkingWithTerminalUi.waitForExit();
        const output = forkingWithTerminalUi.terminal.all;
        assert.equal(code, 2, output);
        assert.ok(output.replace(/\s+/g, " ").includes(unusableKeyFileLine), output);
        assert.ok(!output.replace(/\s+/g, " ").includes(`payload key file ${keyFile}`), output);
      } else {
        await forkingWithTerminalUi.terminal.waitFor(plainChatLineOf(described.version));
        await forkingWithTerminalUi.terminal.waitFor(/Session \S+\. Type a message/);
        forkingWithTerminalUi.type("after the second move\r");
        await forkingWithTerminalUi.terminal.waitFor("echo: after the second move");
        forkingWithTerminalUi.type("/exit\r");
        assert.equal(await forkingWithTerminalUi.waitForExit(), 0);
      }
    } finally {
      renameSync(movedKeyFile, keyFile);
    }
  });

  test("encryption from the variable alone, and a session read without its key file", async () => {
    const [dexPort, webPort] = await findFreeLoopbackPorts(2);
    const home = newHome({ dexPort: dexPort ?? 0, webPort: webPort ?? 0 });
    const keyFile = await generateKeyFile(join(scratch, "variable-keys.json"));
    home.writeConfig(noConnectorsConfig);
    const chat = start(home, [], { DEX_CODEC_KEY_FILE: keyFile });
    await chat.stderr.waitFor(
      "Payload encryption is on because DEX_CODEC_KEY_FILE is set: this command encrypts the values it writes to " +
        `the dexcli dev on this machine with ${keyFile}.`,
    );
    const sessionId = await chat.waitForSession();
    await say(chat, "secret plum", "echo: secret plum");
    await exit(chat);

    for (const commandArguments of [["--resume", sessionId], ["sessions"], ["fork", sessionId]]) {
      const completed = await run(home, commandArguments);
      assert.equal(completed.code, 1, `${commandArguments.join(" ")}: ${completed.stderr}`);
      assert.ok(completed.stderr.includes(`dex-agents-scripted: ${missingKeyFileLine}`), completed.stderr);
      assert.ok(!/\n\s+at /.test(completed.stderr), completed.stderr);
    }

    // With a terminal, the check runs before the terminal UI opens.
    const refused = PseudoTerminalCli.start(home, ["--resume", sessionId]);
    terminals.push(refused);
    await refused.terminal.waitFor(`dex-agents-scripted: ${missingKeyFileLine}`);
    assert.equal(await refused.waitForExit(), 1);
    assert.ok(!/\n\s+at /.test(refused.terminal.all), refused.terminal.all);

    // A plaintext session opened once with encryption has an encrypted lease and last environment only.
    const plain = start(home);
    const plainId = await plain.waitForSession();
    await say(plain, "plain fig", "echo: plain fig");
    await exit(plain);

    // Control: before that, the same session in a terminal reaches the terminal UI.
    const control = new FakeTerminalUi([resumedTranscript()]);
    const probed = PseudoTerminalCli.start(home, ["--resume", plainId], { DEXCLI: control.executable });
    terminals.push(probed);
    await probed.waitForExit(120_000);
    assert.equal(control.describeCount, 1, probed.terminal.all);
    assert.equal(control.launchCount, 1, probed.terminal.all);

    const opened = start(home, ["--resume", plainId], { DEX_CODEC_KEY_FILE: keyFile });
    await opened.waitForSession();
    await exit(opened);
    const refusing = new FakeTerminalUi([resumedTranscript()]);
    const terminalRefused = PseudoTerminalCli.start(home, ["--resume", plainId], { DEXCLI: refusing.executable });
    terminals.push(terminalRefused);
    assert.equal(await terminalRefused.waitForExit(120_000), 1);
    const terminalOutput = terminalRefused.terminal.all;
    assert.equal(terminalOutput.split(`dex-agents-scripted: ${missingKeyFileLine}`).length - 1, 1, terminalOutput);
    assert.ok(!/\n\s+at /.test(terminalOutput), terminalOutput);
    assert.equal(refusing.describeCount + refusing.launchCount, 0, "the terminal UI was never probed or started");
    const plainRefused = await run(home, ["--resume", plainId]);
    assert.equal(plainRefused.code, 1, plainRefused.stderr);
    assert.ok(plainRefused.stderr.includes(`dex-agents-scripted: ${missingKeyFileLine}`), plainRefused.stderr);

    // A switch from the terminal UI to that session stops at the Worker host's lease, once, without a retry.
    const switching = ignoringLaunchNotices(
      chatTranscript("chat_switch_session", [
        { from: "tui", message: { type: "switch_session", session_id: plainId, is_resumed: true } },
      ]),
    );
    const switchFake = new FakeTerminalUi([switching, resumedTranscript()]);
    const switcher = PseudoTerminalCli.start(home, [], { DEXCLI: switchFake.executable });
    terminals.push(switcher);
    assert.equal(await switcher.waitForExit(120_000), 1, switcher.terminal.all);
    const switchOutput = switcher.terminal.all;
    assert.equal(switchOutput.split(`dex-agents-scripted: ${missingKeyFileLine}`).length - 1, 1, switchOutput);
    assert.ok(!/\n\s+at /.test(switchOutput), switchOutput);
    assert.ok(!switchOutput.includes("is open in another terminal"), switchOutput);
    assert.equal(switchFake.launchCount, 1, "no second handoff");
  });

  test("child processes do not inherit the key file variable", () => {
    const environment: NodeJS.ProcessEnv = { DEX_CODEC_KEY_FILE: "/run/keys.json", DEX_API_KEY: "k", PATH: "/bin" };
    removeDexSecretVariables(environment);
    assert.deepEqual(environment, { PATH: "/bin" });
  });

  test("the codec server answer tells not configured from unverified", async () => {
    const cases: readonly [number, string, CodecServerAnswer][] = [
      [200, '{"configured": true, "endpoint": "http://127.0.0.1:1", "token": "t"}', { isConfigured: true }],
      [200, '{"configured": false, "endpoint": "", "token": ""}', { isConfigured: false }],
      [404, "{}", { isConfigured: false }],
      [500, "{}", { isConfigured: false, unverifiedReason: "HTTP status 500" }],
      [200, "not json", { isConfigured: false, unverifiedReason: "the answer is not codec server JSON" }],
      [200, '{"configured": true, "endpoint": ""}', { isConfigured: false, unverifiedReason: "the answer is not codec server JSON" }],
    ];
    for (const [status, body, expected] of cases) {
      const server = createServer((_, response) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(body);
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = (server.address() as AddressInfo).port;
        assert.deepEqual(await readCodecServerAnswer(`http://127.0.0.1:${port}`), expected, `${status} ${body}`);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    }
    // A redirect to a valid answer is not this Dex Web's answer, so reuse is refused.
    const redirecting = createServer((request, response) => {
      if (request.url === "/api/codec-server") {
        response.writeHead(302, { Location: "/elsewhere" });
        response.end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end('{"configured": true, "endpoint": "http://127.0.0.1:1", "token": "t"}');
    });
    await new Promise<void>((resolve) => redirecting.listen(0, "127.0.0.1", resolve));
    try {
      const webUrl = `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}`;
      const answer = await readCodecServerAnswer(webUrl);
      assert.deepEqual(answer, { isConfigured: false, unverifiedReason: "HTTP status 302" });
      assert.throws(
        () => requireCodecServerAnswer(answer, webUrl, "/run/keys.json"),
        (error: unknown) => error instanceof Error && error.message.includes("(HTTP status 302)"),
      );
    } finally {
      await new Promise((resolve) => redirecting.close(resolve));
    }

    const [unusedPort] = await findFreeLoopbackPorts(1);
    assert.deepEqual(await readCodecServerAnswer(`http://127.0.0.1:${unusedPort}`), {
      isConfigured: false,
      unverifiedReason: "the request failed",
    });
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
      const home = newHome(enginePorts(engine));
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
    const home = newHome({ dexPort: dexPort ?? 0, webPort: webPort ?? 0 });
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
