// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { format } from "node:util";

import { openBlobCache, type BlobCache } from "../src/index.js";
import {
  Value as ProtoValue,
  type FlowServiceClient,
  type LoadBlobsRequest,
  type LoadBlobsResponse,
} from "../src/gen/dex.js";
import { ValueHydrator } from "../src/value-mapper.js";

interface FixtureBlob {
  readonly flowId: string;
  readonly blobId: string;
  readonly blobKind: "string" | "object";
  readonly text?: string;
  readonly encoding?: string;
  readonly objectPayloadHex?: string;
}

interface FixtureEntry extends FixtureBlob {
  readonly name: string;
  readonly cacheKey: string;
  readonly cachePayloadHex: string;
  readonly filePath: string;
  readonly fileHex: string;
}

interface FixtureForeignEntry extends FixtureBlob {
  readonly name: string;
  readonly seededKey: string;
  readonly seededPayloadHex: string;
  readonly cacheKey: string;
  readonly cachePayloadHex: string;
}

interface Fixture {
  readonly entries: readonly FixtureEntry[];
  readonly foreignEntries: readonly FixtureForeignEntry[];
}

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../../protos/conformance/blob-cache/entries.json", import.meta.url)),
    "utf8",
  ),
) as Fixture;

function blobReference(blob: FixtureBlob): ProtoValue {
  return ProtoValue.create({
    kind: blob.blobKind === "string"
      ? { $case: "internalBlobIdForStringValue", value: blob.blobId }
      : { $case: "internalBlobIdForObjValue", value: blob.blobId },
  });
}

function hydratedValue(blob: FixtureBlob): ProtoValue {
  if (blob.blobKind === "string") {
    return ProtoValue.create({ kind: { $case: "stringValue", value: blob.text ?? "" } });
  }
  return ProtoValue.create({
    kind: {
      $case: "objValue",
      value: { encoding: blob.encoding ?? "", payload: new Uint8Array(Buffer.from(blob.objectPayloadHex ?? "", "hex")) },
    },
  });
}

/** Describes a Value with hex payload bytes, so a Buffer and a Uint8Array compare equal. */
function describeValue(value: ProtoValue): unknown {
  const kind = value.kind;
  if (kind?.$case === "objValue") {
    return { objValue: { encoding: kind.value.encoding, payloadHex: Buffer.from(kind.value.payload).toString("hex") } };
  }
  return kind;
}

/** Answers LoadBlobs with each fixture blob's Value. */
class FixtureLoadBlobsService {
  public loadBlobsCalls = 0;

  public constructor(private readonly blobs: readonly FixtureBlob[]) {}

  public loadBlobs(request: LoadBlobsRequest, callback: (error: Error | null, response: LoadBlobsResponse) => void): void {
    this.loadBlobsCalls += 1;
    const values: { [key: string]: ProtoValue } = {};
    for (const entry of request.entries) {
      const requested = entry.blobValue?.kind;
      const blob = this.blobs.find((candidate) => candidate.flowId === entry.flowId && candidate.blobId === requested?.value);
      assert.ok(blob !== undefined, `unexpected LoadBlobs entry ${entry.flowId} ${String(requested?.value)}`);
      values[blob.blobId] = hydratedValue(blob);
    }
    callback(null, { values });
  }
}

function hydratorFor(service: FixtureLoadBlobsService, cache: BlobCache): ValueHydrator {
  return new ValueHydrator(service as unknown as FlowServiceClient, cache);
}

function withCacheDirectory(operation: (directory: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), "dex-blob-cache-conformance-"));
  return operation(directory).finally(() => rmSync(directory, { recursive: true, force: true }));
}

/** Lists every committed cache file as its path relative to the cache directory, with `/`, mapped to its hex bytes. */
function committedFiles(directory: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (relative: string): void => {
    for (const entry of readdirSync(path.join(directory, relative), { withFileTypes: true })) {
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        visit(child);
      } else {
        files.set(child, readFileSync(path.join(directory, child)).toString("hex"));
      }
    }
  };
  visit("blobs");
  return files;
}

function cachedPayloadHex(cache: BlobCache, cacheKey: string): string | undefined {
  const payload = cache.get(cacheKey);
  return payload === undefined ? undefined : Buffer.from(payload).toString("hex");
}

async function captureWarnings<T>(operation: () => Promise<T>): Promise<{ result: T; warnings: string[] }> {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...items: unknown[]): void => {
    warnings.push(format(...items));
  };
  try {
    return { result: await operation(), warnings };
  } finally {
    console.warn = original;
  }
}

test("the fixture has string entries of about 120 bytes and object entries", () => {
  assert.ok(fixture.entries.some((entry) => entry.blobKind === "object"));
  assert.ok(fixture.entries.some((entry) => entry.blobKind === "string" && Buffer.byteLength(entry.text ?? "") === 120));
  assert.ok(fixture.foreignEntries.length > 0);
});

test("hydrating each blob writes the key, payload, and file that every SDK writes", () =>
  withCacheDirectory(async (directory) => {
    const cache = openBlobCache({ directory, maxBytes: 1 << 20 });
    try {
      const service = new FixtureLoadBlobsService(fixture.entries);
      const hydrator = hydratorFor(service, cache);
      for (const entry of fixture.entries) {
        const hydrated = await hydrator.hydrate(entry.flowId, blobReference(entry));
        assert.deepEqual(describeValue(hydrated), describeValue(hydratedValue(entry)), entry.name);
        assert.equal(cachedPayloadHex(cache, entry.cacheKey), entry.cachePayloadHex, entry.name);
      }
      assert.equal(service.loadBlobsCalls, fixture.entries.length);
      assert.deepEqual(
        committedFiles(directory),
        new Map(fixture.entries.map((entry) => [entry.filePath, entry.fileHex])),
      );
    } finally {
      cache.close();
    }
  }));

test("a cache opened on the files every SDK writes returns each exact Value without LoadBlobs", () =>
  withCacheDirectory(async (directory) => {
    for (const entry of fixture.entries) {
      const filePath = path.join(directory, ...entry.filePath.split("/"));
      mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      writeFileSync(filePath, Buffer.from(entry.fileHex, "hex"), { mode: 0o600 });
    }
    const cache = openBlobCache({ directory, maxBytes: 1 << 20 });
    try {
      const service = new FixtureLoadBlobsService([]);
      const hydrator = hydratorFor(service, cache);
      for (const entry of fixture.entries) {
        const hydrated = await hydrator.hydrate(entry.flowId, blobReference(entry));
        assert.deepEqual(describeValue(hydrated), describeValue(hydratedValue(entry)), entry.name);
      }
      const flowId = fixture.entries[0]?.flowId ?? "";
      const sameFlow = fixture.entries.filter((entry) => entry.flowId === flowId);
      const batch = await hydrator.hydrateAll(flowId, sameFlow.map(blobReference));
      assert.deepEqual(batch.map(describeValue), sameFlow.map((entry) => describeValue(hydratedValue(entry))));
      assert.equal(service.loadBlobsCalls, 0);
    } finally {
      cache.close();
    }
  }));

for (const entry of fixture.foreignEntries) {
  test(`foreign entry ${entry.name} is a miss that loads the Value from Dex`, () =>
    withCacheDirectory(async (directory) => {
      const cache = openBlobCache({ directory, maxBytes: 1 << 20 });
      try {
        assert.equal(cache.put(entry.seededKey, Buffer.from(entry.seededPayloadHex, "hex")), true);
        const service = new FixtureLoadBlobsService([entry]);
        const hydrator = hydratorFor(service, cache);

        const { result, warnings } = await captureWarnings(() => hydrator.hydrate(entry.flowId, blobReference(entry)));
        assert.deepEqual(describeValue(result), describeValue(hydratedValue(entry)));
        assert.equal(service.loadBlobsCalls, 1);
        assert.equal(cachedPayloadHex(cache, entry.cacheKey), entry.cachePayloadHex);
        if (entry.seededKey === entry.cacheKey) {
          assert.equal(warnings.length, 1, warnings.join("\n"));
          assert.ok(
            warnings[0]?.startsWith(`cannot decode blob ${entry.blobId} of Flow ${entry.flowId} from the BlobCache: `),
            warnings[0],
          );
          assert.ok(warnings[0]?.endsWith("; hydration deletes the entry and loads the value from Dex"), warnings[0]);
        } else {
          assert.deepEqual(warnings, []);
          assert.equal(cachedPayloadHex(cache, entry.seededKey), entry.seededPayloadHex, "an unversioned entry is never read");
        }

        const again = await hydrator.hydrateAll(entry.flowId, [blobReference(entry)]);
        assert.deepEqual(again.map(describeValue), [describeValue(hydratedValue(entry))]);
        assert.equal(service.loadBlobsCalls, 1, "the reloaded entry is a hit");
      } finally {
        cache.close();
      }
    }));
}

test("a failed delete of an undecodable entry only warns, and hydration still loads the Value", async () => {
  const [entry] = fixture.foreignEntries.filter((candidate) => candidate.seededKey === candidate.cacheKey);
  assert.ok(entry !== undefined);
  const deleted: string[] = [];
  const cacheWithFailingDelete = {
    config: { directory: "/unused", maxBytes: 1 },
    get: (key: string) => (key === entry.cacheKey ? new Uint8Array(Buffer.from(entry.seededPayloadHex, "hex")) : undefined),
    put: () => true,
    delete: (key: string) => {
      deleted.push(key);
      throw new Error("read-only directory");
    },
    deleteAll: () => undefined,
    close: () => undefined,
  } satisfies BlobCache;
  const service = new FixtureLoadBlobsService([entry]);
  const { result, warnings } = await captureWarnings(() =>
    hydratorFor(service, cacheWithFailingDelete).hydrate(entry.flowId, blobReference(entry)));
  assert.deepEqual(describeValue(result), describeValue(hydratedValue(entry)));
  assert.deepEqual(deleted, [entry.cacheKey]);
  assert.equal(warnings.length, 2, warnings.join("\n"));
  assert.match(
    warnings[1] ?? "",
    /^cannot delete blob .* from the BlobCache: Error: read-only directory; hydration loads the value from Dex$/,
  );
});

test("a Value of the wrong kind from Dex is returned but not cached", async () => {
  const [entry] = fixture.entries.filter((candidate) => candidate.blobKind === "string");
  assert.ok(entry !== undefined);
  const puts: string[] = [];
  const recordingCache = {
    config: { directory: "/unused", maxBytes: 1 },
    get: () => undefined,
    put: (key: string) => {
      puts.push(key);
      return true;
    },
    delete: () => undefined,
    deleteAll: () => undefined,
    close: () => undefined,
  } satisfies BlobCache;
  const wrongKind = ProtoValue.create({ kind: { $case: "boolValue", value: true } });
  const service = {
    loadBlobs(_request: LoadBlobsRequest, callback: (error: null, response: LoadBlobsResponse) => void): void {
      callback(null, { values: { [entry.blobId]: wrongKind } });
    },
  } as unknown as FlowServiceClient;
  const { result, warnings } = await captureWarnings(() =>
    new ValueHydrator(service, recordingCache).hydrate(entry.flowId, blobReference(entry)));
  assert.deepEqual(result, wrongKind);
  assert.deepEqual(puts, []);
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0] ?? "", /Dex hydrated a string blob to boolValue/);
});
