// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const project = resolve(import.meta.dirname, "..");
const protoc = process.env.PROTOC ?? "protoc";
const protobufInclude = resolveProtobufInclude(protoc);
const output = join(project, "src", "gen");
mkdirSync(output, { recursive: true });

const result = spawnSync(
  protoc,
  [
    `-I${resolve(project, "../protos")}`,
    `-I${protobufInclude}`,
    `--plugin=protoc-gen-ts_proto=${join(project, "node_modules/.bin/protoc-gen-ts_proto")}`,
    `--ts_proto_out=${output}`,
    "--ts_proto_opt=outputServices=grpc-js,forceLong=bigint,oneof=unions-value,esModuleInterop=true,importSuffix=.js,useDate=true,outputJsonMethods=false",
    resolve(project, "../protos/dex.proto"),
    join(protobufInclude, "google/protobuf/empty.proto"),
    join(protobufInclude, "google/protobuf/duration.proto"),
    join(protobufInclude, "google/protobuf/struct.proto"),
    join(protobufInclude, "google/protobuf/timestamp.proto"),
  ],
  { stdio: "inherit" },
);

if (result.status !== 0) {
  process.exit(result.status ?? 1);
}

function resolveProtobufInclude(protocPath) {
  const includeHint = "Set PROTOC_INCLUDE to the include directory from the protoc installation.";
  const explicitInclude = process.env.PROTOC_INCLUDE;
  if (explicitInclude !== undefined) {
    if (!existsSync(join(explicitInclude, "google/protobuf/empty.proto"))) {
      throw new Error(`PROTOC_INCLUDE does not contain google/protobuf/empty.proto. ${includeHint}`);
    }
    return explicitInclude;
  }

  const protocExecutable = findProtocExecutable(protocPath);
  const expectedVersion = readFileSync(resolve(project, "../protos/Makefile"), "utf8")
    .match(/^PROTOC_VERSION\s*:=\s*(\S+)/m)?.[1];
  if (!expectedVersion) {
    throw new Error(`Could not read PROTOC_VERSION from protos/Makefile. ${includeHint}`);
  }

  const version = spawnSync(protocExecutable, ["--version"], { encoding: "utf8" });
  const actualVersion = version.stdout?.trim();
  if (version.status !== 0 || actualVersion !== `libprotoc ${expectedVersion}`) {
    throw new Error(
      `Expected libprotoc ${expectedVersion} at ${protocExecutable}, found ${actualVersion || "no version"}. ${includeHint}`,
    );
  }

  const include = resolve(dirname(realpathSync(protocExecutable)), "../include");
  if (!existsSync(join(include, "google/protobuf/descriptor.proto"))) {
    throw new Error(`Missing google/protobuf/descriptor.proto in ${include}. ${includeHint}`);
  }
  return include;
}

function findProtocExecutable(protocPath) {
  if (basename(protocPath) !== protocPath) {
    return resolve(protocPath);
  }
  const lookup = spawnSync(process.platform === "win32" ? "where.exe" : "which", [protocPath], { encoding: "utf8" });
  const executable = lookup.stdout?.trimEnd().split(/\r?\n/)[0];
  if (lookup.status !== 0 || !executable) {
    throw new Error(`Could not find ${protocPath} on PATH. Install the protoc version pinned in protos/Makefile.`);
  }
  return executable;
}
