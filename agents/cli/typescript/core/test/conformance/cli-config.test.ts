// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { PayloadEncryptionError } from "@superdurable/dex";
import { Ajv2020, type ErrorObject } from "ajv/dist/2020.js";

import {
  describePayloadEncryptionFailure,
  describePayloadKeyFileFailureWithoutPath,
  describePayloadKeyFileSource,
  isPlaintextSessionTitleWarned,
  openPayloadCodec,
  plaintextSessionTitleWarning,
} from "../../src/dex-connection.js";
import { requireCodecServerAnswer } from "../../src/dex-server.js";
import { encryptedPlainChatDetail } from "../../src/terminal-ui/terminal-ui-negotiation.js";
import {
  ConfigError,
  DexConnectionSettingsError,
  McpServerSettingsError,
  canonicalOperationName,
  compareCodePoints,
  isSessionSummaryIndexed,
  isShellCommandAllowed,
  parseConfigYaml,
  readCliEnvironment,
  readDexConnectionVariables,
  readSchema,
  resolveConfig,
  resolveDexConnectionSettings,
  resolveMcpServers,
  resolveTurn,
} from "../../src/index.js";

const sharedCliDirectory = fileURLToPath(new URL("../../../../../", import.meta.url));
const fixture = JSON.parse(
  readFileSync(join(sharedCliDirectory, "..", "conformance", "cli_config.json"), "utf8"),
) as ConformanceFixture;

interface ExpectedError {
  readonly code: string;
  readonly path: string;
  readonly keyword?: string;
}

interface ConformanceFixture {
  readonly yaml_cases: readonly { name: string; text: string; value?: unknown; error?: ExpectedError }[];
  readonly operation_names: readonly { name: string; canonical: string }[];
  readonly shell_allow: readonly { command: string; allow: string[]; is_allowed: boolean }[];
  readonly config_cases: readonly {
    name: string;
    harness_section: string;
    harness_default_model: string | null;
    config: unknown;
    effective?: unknown;
    error?: ExpectedError;
  }[];
  readonly session_configs: Readonly<Record<string, unknown>>;
  readonly session_harness: {
    harness_section: string;
    harness_default_model: string | null;
    supported_reasoning_efforts: string[];
  };
  readonly session_cases: readonly {
    name: string;
    config: string;
    session_settings: unknown;
    turn?: unknown;
    warnings?: string[];
    reasoning_effort?: string;
    error?: ExpectedError;
  }[];
  readonly dex_connection: {
    readonly context: {
      harness_section: string;
      harness_default_model: string | null;
      config_path: string;
      home: string;
      working_directory: string;
    };
    readonly cases: readonly {
      name: string;
      config: unknown;
      environment: Readonly<Record<string, string>>;
      settings?: unknown;
      error?: { setting: string; message: string };
    }[];
  };
  readonly mcp_servers: {
    readonly context: { harness_section: string; harness_default_model: string | null };
    readonly cases: readonly {
      name: string;
      config: unknown;
      environment: Readonly<Record<string, string>>;
      servers?: readonly unknown[];
      error?: { setting: string; message: string };
    }[];
  };
  readonly payload_encryption: {
    readonly context: {
      harness_section: string;
      harness_default_model: string | null;
      config_path: string;
      home: string;
      working_directory: string;
    };
    readonly messages: Readonly<Record<string, string>>;
    readonly error_setting: string;
    readonly cases: readonly {
      name: string;
      config: unknown;
      environment: Readonly<Record<string, string>>;
      key_file: string | null;
    }[];
    readonly shell_path_cases: readonly { path: string; shell_path: string }[];
    readonly variable_only_cases: readonly {
      name: string;
      config: unknown;
      environment: Readonly<Record<string, string>>;
      notice: string | null;
    }[];
    readonly header_variable_cases: readonly {
      name: string;
      config: unknown;
      environment: Readonly<Record<string, string>>;
      error: { setting: string; message: string };
    }[];
    readonly summary_cases: readonly {
      name: string;
      summary: string;
      server: string;
      is_encrypted: boolean;
      is_indexed: boolean;
      warns: boolean;
    }[];
  };
}

/** Returns a fixed payload encryption sentence with its `{name}` placeholders filled in. */
function payloadMessage(name: string, values: Readonly<Record<string, string>>): string {
  const template = fixture.payload_encryption.messages[name];
  assert.ok(template !== undefined, `no message ${name}`);
  return template.replace(/\{(\w+)\}/g, (placeholder, key: string) => values[key] ?? placeholder);
}

/** Returns a fixed sentence's text before its `{reason}`, the part that does not depend on the operating system. */
function payloadMessagePrefix(name: string, path: string): string {
  return payloadMessage(name, { path, reason: "\0" }).split("\0")[0] ?? "";
}

/** Every validator error, nested anyOf branches included, as the conformance contract counts them. */
const allErrorsAjv = new Ajv2020({ strict: true, allErrors: true });
const allErrorsConfig = allErrorsAjv.compile(readSchema("config.schema.json"));
const allErrorsSessionSettings = allErrorsAjv.compile(readSchema("session-settings.schema.json"));

function schemaErrors(errors: readonly ErrorObject[] | null | undefined): Set<string> {
  return new Set((errors ?? []).map((error) => `${error.instancePath} ${error.keyword}`));
}

function expectError(resolve: () => unknown, expected: ExpectedError, validate: typeof allErrorsConfig, value: unknown) {
  const isValid = validate(value ?? {});
  if (expected.code === "schema") {
    assert.equal(isValid, false);
    assert.ok(
      schemaErrors(validate.errors).has(`${expected.path} ${expected.keyword}`),
      `validator errors ${[...schemaErrors(validate.errors)].join(", ")}`,
    );
  } else {
    assert.equal(isValid, true, "a non-schema error case must pass the schema");
  }
  assert.throws(resolve, (error: unknown) => {
    assert.ok(error instanceof ConfigError, String(error));
    assert.deepEqual(
      { code: error.code, path: error.path, ...(error.keyword === undefined ? {} : { keyword: error.keyword }) },
      expected.code === "schema" ? expected : { code: expected.code, path: expected.path },
    );
    return true;
  });
}

describe("CLI configuration conformance", () => {
  for (const testCase of fixture.yaml_cases) {
    test(`yaml: ${testCase.name}`, () => {
      if (testCase.error !== undefined) {
        expectError(() => parseConfigYaml(testCase.text), testCase.error, allErrorsConfig, {});
        return;
      }
      assert.deepEqual(parseConfigYaml(testCase.text), testCase.value);
    });
  }

  test("yaml: two documents are an error", () => {
    assert.throws(() => parseConfigYaml("model: a\n---\nmodel: b\n"), ConfigError);
  });

  for (const testCase of fixture.operation_names) {
    test(`operation name: ${testCase.name}`, () => {
      assert.equal(canonicalOperationName(testCase.name), testCase.canonical);
    });
  }

  for (const testCase of fixture.shell_allow) {
    test(`shell allow: ${JSON.stringify(testCase.command)}`, () => {
      assert.equal(isShellCommandAllowed(testCase.command, testCase.allow), testCase.is_allowed);
    });
  }

  for (const testCase of fixture.config_cases) {
    test(`config: ${testCase.name}`, () => {
      const resolve = () => resolveConfig(testCase.config, testCase.harness_section, testCase.harness_default_model);
      if (testCase.error !== undefined) {
        expectError(resolve, testCase.error, allErrorsConfig, testCase.config);
        return;
      }
      assert.deepEqual(resolve(), testCase.effective);
    });
  }

  for (const testCase of fixture.session_cases) {
    test(`session: ${testCase.name}`, () => {
      const harness = fixture.session_harness;
      const effective = resolveConfig(
        fixture.session_configs[testCase.config],
        harness.harness_section,
        harness.harness_default_model,
      );
      const resolve = () => resolveTurn(effective, testCase.session_settings, harness.supported_reasoning_efforts);
      if (testCase.error !== undefined) {
        expectError(resolve, testCase.error, allErrorsSessionSettings, testCase.session_settings);
        return;
      }
      const { turn, warnings, reasoningEffort } = resolve();
      assert.deepEqual(turn, testCase.turn);
      assert.deepEqual(warnings, testCase.warnings);
      assert.equal(reasoningEffort, testCase.reasoning_effort);
    });
  }

  const connection = fixture.dex_connection;
  for (const testCase of connection.cases) {
    test(`dex connection: ${testCase.name}`, () => {
      const context = connection.context;
      const effective = resolveConfig(testCase.config, context.harness_section, context.harness_default_model);
      const resolve = () =>
        resolveDexConnectionSettings(effective, readDexConnectionVariables(testCase.environment), {
          configPath: context.config_path,
          homeDirectory: context.home,
          workingDirectory: context.working_directory,
        });
      if (testCase.error !== undefined) {
        assert.throws(resolve, (error: unknown) => {
          assert.ok(error instanceof DexConnectionSettingsError, String(error));
          assert.deepEqual({ setting: error.setting, message: error.message }, testCase.error);
          return true;
        });
        return;
      }
      const settings = resolve();
      assert.deepEqual(settings, testCase.settings);
      for (const secret of [testCase.environment.DEX_API_KEY, testCase.environment.DEX_CREDENTIAL]) {
        if (secret !== undefined && secret.trim() !== "") {
          assert.ok(!JSON.stringify(settings).includes(secret.trim()), "the settings hold no secret");
        }
      }
    });
  }

  const payloadEncryption = fixture.payload_encryption;
  for (const testCase of payloadEncryption.cases) {
    test(`payload encryption: ${testCase.name}`, () => {
      const context = payloadEncryption.context;
      const effective = resolveConfig(testCase.config, context.harness_section, context.harness_default_model);
      const settings = resolveDexConnectionSettings(effective, readDexConnectionVariables(testCase.environment), {
        configPath: context.config_path,
        homeDirectory: context.home,
        workingDirectory: context.working_directory,
      });
      assert.equal(settings.payload_encryption?.key_file ?? null, testCase.key_file);
      const serialized = JSON.parse(JSON.stringify(settings)) as Record<string, unknown>;
      if (testCase.key_file === null) {
        assert.ok(!("payload_encryption" in serialized));
      } else {
        assert.deepEqual(serialized["payload_encryption"], { key_file: testCase.key_file });
      }
    });
  }

  for (const testCase of payloadEncryption.summary_cases) {
    test(`payload encryption summary: ${testCase.name}`, () => {
      const effective = resolveConfig(
        { dex: { server: testCase.server }, sessions: { summary: testCase.summary } },
        "claude",
        "claude-opus-5-5",
      );
      const settings = {
        tls: { enabled: false, ca_file: null, server_name: null },
        auth: { mode: "none" },
        ...(testCase.is_encrypted ? { payload_encryption: { key_file: "/keys.json" } } : {}),
      } as const;
      assert.equal(isSessionSummaryIndexed(effective, { isPayloadEncrypted: testCase.is_encrypted }), testCase.is_indexed);
      assert.equal(isPlaintextSessionTitleWarned(effective, settings), testCase.warns);
    });
  }

  test("payload encryption: key file errors use the fixed sentences", async () => {
    const directory = mkdtempSync(join(tmpdir(), "dex-agents-payload-keys-"));
    try {
      const missing = join(directory, "missing.json");
      const invalid = join(directory, "invalid.json");
      writeFileSync(invalid, '{"current_key_id": "k1", "keys": {"k1": "c2VjcmV0"}}', { mode: 0o600 });
      for (const [path, name] of [
        [missing, "unreadable_key_file"],
        [invalid, "invalid_key_file"],
      ] as const) {
        const settings = {
          tls: { enabled: false, ca_file: null, server_name: null },
          auth: { mode: "none" },
          payload_encryption: { key_file: path },
        } as const;
        await assert.rejects(openPayloadCodec(settings), (error: unknown) => {
          assert.ok(error instanceof DexConnectionSettingsError, String(error));
          assert.equal(error.setting, payloadEncryption.error_setting);
          const prefix = payloadMessagePrefix(name, path);
          assert.ok(error.message.startsWith(prefix), error.message);
          assert.notEqual(error.message, prefix);
          assert.ok(!error.message.includes("c2VjcmV0"), "the message holds no key bytes");
          return true;
        });
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("payload encryption: an undecryptable value uses the fixed sentence", () => {
    const keyFile = "/home/dev/.dex/agents/keys.json";
    const settings = {
      tls: { enabled: false, ca_file: null, server_name: null },
      auth: { mode: "none" },
      payload_encryption: { key_file: keyFile },
    } as const;
    const failure = new Error("the session did not open", {
      cause: new PayloadEncryptionError("decode", "unknown_key", "no such key", "k9"),
    });
    assert.equal(
      describePayloadEncryptionFailure(failure, settings),
      payloadMessage("undecryptable_value", { path: keyFile, category: "unknown_key", key_id: "k9" }),
    );
    assert.equal(
      describePayloadEncryptionFailure(new PayloadEncryptionError("decode", "malformed", "bad"), settings),
      payloadMessage("undecryptable_value", { path: keyFile, category: "malformed", key_id: "\0" }).replace(
        ", key ID \0",
        "",
      ),
    );
    assert.equal(
      describePayloadEncryptionFailure(failure, { tls: settings.tls, auth: settings.auth }),
      undefined,
    );
  });

  test("payload encryption: the Worker host's lines leave out the key file's path", () => {
    const keyFile = "/home/user/.dex/payload-keys.json";
    const settings = {
      tls: { enabled: false, ca_file: null, server_name: null },
      auth: { mode: "none" },
      payload_encryption: { key_file: keyFile },
    } as const;
    const undecryptable = new Error("the session did not open", {
      cause: new PayloadEncryptionError("decode", "authentication_failed", "bad", "k1"),
    });
    assert.equal(
      describePayloadKeyFileFailureWithoutPath(undecryptable, settings),
      payloadMessage("undecryptable_value_without_path", { category: "authentication_failed", key_id: "k1" }),
    );
    const unreadable = new Error("the Worker did not start", {
      cause: new DexConnectionSettingsError("dex.payload_encryption.key_file", `cannot read ${keyFile}`),
    });
    assert.equal(
      describePayloadKeyFileFailureWithoutPath(unreadable, settings),
      payloadMessage("unusable_key_file_without_path", {}),
    );
    assert.equal(describePayloadKeyFileFailureWithoutPath(new Error("x"), settings), undefined);
  });

  test("payload encryption: an encrypted value without a key file uses the fixed sentence", () => {
    const settings = { tls: { enabled: false, ca_file: null, server_name: null }, auth: { mode: "none" } } as const;
    const failure = new Error("the session did not open", {
      cause: new PayloadEncryptionError("decode", "codec_not_configured", "value is encrypted; configure a PayloadCodec"),
    });
    assert.equal(describePayloadEncryptionFailure(failure, settings), payloadMessage("missing_key_file", {}));
    assert.equal(describePayloadEncryptionFailure(new Error("the JSON is malformed"), settings), undefined);
  });

  for (const testCase of payloadEncryption.shell_path_cases) {
    test(`payload encryption: a running dexcli dev without a codec server names ${testCase.shell_path}`, () => {
      const webUrl = "http://127.0.0.1:8802";
      assert.throws(
        () => requireCodecServerAnswer({ isConfigured: false }, webUrl, testCase.path),
        (error: unknown) => {
          assert.equal(
            (error as Error).message,
            payloadMessage("dexcli_dev_without_codec", { web_url: webUrl, shell_path: testCase.shell_path }),
          );
          return true;
        },
      );
      assert.throws(
        () => requireCodecServerAnswer({ isConfigured: false, unverifiedReason: "HTTP status 500" }, webUrl, testCase.path),
        (error: unknown) => {
          assert.equal(
            (error as Error).message,
            payloadMessage("dexcli_dev_codec_unverified", {
              web_url: webUrl,
              reason: "HTTP status 500",
              shell_path: testCase.shell_path,
            }),
          );
          return true;
        },
      );
      requireCodecServerAnswer({ isConfigured: true }, webUrl, testCase.path);
    });
  }

  for (const testCase of payloadEncryption.variable_only_cases) {
    test(`payload encryption notice: ${testCase.name}`, () => {
      const context = payloadEncryption.context;
      const effective = resolveConfig(testCase.config, context.harness_section, context.harness_default_model);
      const settings = resolveDexConnectionSettings(effective, readDexConnectionVariables(testCase.environment), {
        configPath: context.config_path,
        homeDirectory: context.home,
        workingDirectory: context.working_directory,
      });
      assert.equal(describePayloadKeyFileSource(effective, settings) ?? null, testCase.notice);
    });
  }

  for (const testCase of payloadEncryption.header_variable_cases) {
    test(`payload encryption headers: ${testCase.name}`, () => {
      const context = payloadEncryption.context;
      const effective = resolveConfig(testCase.config, context.harness_section, context.harness_default_model);
      // The command expands header references from the variables its environment reading keeps.
      const variables = readCliEnvironment({ ...testCase.environment, HOME: context.home }).mcpServerHeaderVariables ?? {};
      assert.throws(
        () => resolveMcpServers(effective, variables),
        (error: unknown) => {
          assert.ok(error instanceof McpServerSettingsError, String(error));
          assert.deepEqual({ setting: error.setting, message: error.message }, testCase.error);
          return true;
        },
      );
    });
  }

  test("payload encryption: the summary warning and the plain chat line use the fixed sentences", () => {
    assert.equal(plaintextSessionTitleWarning, payloadMessage("summary_warning", {}));
    // The command prints the detail as `Plain chat: <detail>.`.
    assert.equal(
      `Plain chat: ${encryptedPlainChatDetail("1.48.1")}.`,
      payloadMessage("terminal_ui_off", { dexcli_version: "1.48.1" }),
    );
  });

  const mcpServers = fixture.mcp_servers;
  for (const testCase of mcpServers.cases) {
    test(`mcp servers: ${testCase.name}`, () => {
      const context = mcpServers.context;
      const effective = resolveConfig(testCase.config, context.harness_section, context.harness_default_model);
      const resolve = () => resolveMcpServers(effective, testCase.environment);
      if (testCase.error !== undefined) {
        assert.throws(resolve, (error: unknown) => {
          assert.ok(error instanceof McpServerSettingsError, String(error));
          assert.deepEqual({ setting: error.setting, message: error.message }, testCase.error);
          return true;
        });
        return;
      }
      const servers = resolve().map((server) => ({
        name: server.name,
        url: server.url,
        headers: server.headers,
        trust_tool_annotations: server.trustsToolAnnotations,
      }));
      assert.deepEqual(servers, testCase.servers);
      assert.ok(resolve().every((server) => server.transport === "streamable_http"));
    });
  }

  test("the example configuration files resolve", () => {
    const examplesDirectory = join(sharedCliDirectory, "examples");
    for (const name of readdirSync(examplesDirectory).filter((file) => file.endsWith(".yaml"))) {
      const effective = resolveConfig(parseConfigYaml(readFileSync(join(examplesDirectory, name), "utf8")), "claude", null);
      assert.equal(typeof effective.model, "string");
    }
  });

  test("every anyOf of the schemas names its valid forms in its title", () => {
    const untitled = (schema: unknown, pointer: string): string[] => {
      if (Array.isArray(schema)) {
        return schema.flatMap((value, index) => untitled(value, `${pointer}/${index}`));
      }
      if (typeof schema !== "object" || schema === null) {
        return [];
      }
      const object = schema as Readonly<Record<string, unknown>>;
      const own = "anyOf" in object && typeof object["title"] !== "string" ? [pointer] : [];
      return [...own, ...Object.entries(object).flatMap(([key, value]) => untitled(value, `${pointer}/${key}`))];
    };
    for (const name of ["config.schema.json", "session-settings.schema.json"]) {
      assert.deepEqual(untitled(readSchema(name), ""), [], name);
    }
  });

  test("an anyOf error ends with the failed schema's title", () => {
    assert.throws(
      () => resolveConfig({ media: { store: "/tmp/media" } }, "claude", null),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.validForms ?? "", /^"auto" \(a directory on this machine\)/);
        assert.equal(
          error.message,
          `schema at "/media/store" (schema keyword anyOf). Use ${error.validForms ?? ""}.`,
        );
        return true;
      },
    );
  });

  test("code point order differs from UTF-16 order above the BMP", () => {
    const keys = ["\u{10000}", "\u{E000}"];
    assert.deepEqual([...keys].sort(compareCodePoints), ["\u{E000}", "\u{10000}"]);
    assert.deepEqual([...keys].sort(), ["\u{10000}", "\u{E000}"]);
  });
});
