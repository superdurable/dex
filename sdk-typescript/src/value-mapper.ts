// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import type { BlobCache } from "./blob-cache.js";
import { jsonCodec, type Codec, type Value as CodecValue } from "./codec.js";
import { BlobMessageTooLargeError, ValueMappingError } from "./errors.js";
import { NullValue } from "./gen/google/protobuf/struct.js";
import {
  EncodedObject,
  Value as ProtoValue,
  type FlowServiceClient,
  type LoadBlobsResponse,
} from "./gen/dex.js";
import { isGrpcMessageSizeError } from "./grpc-status.js";
import {
  codecNotConfiguredError,
  isReservedPayloadEncoding,
  markSdkHydrationError,
} from "./payload-value-encryption.js";

// The server rejects more than 1000 entries while history offload is on.
const maxLoadBlobsEntries = 1000;

const jsonValueCodec = jsonCodec<unknown>();

/** Returns `codec`, or the identity JSON codec when the caller omitted one. */
export function codecOrJson<T>(codec?: Codec<T>): Codec<T> {
  return codec ?? (jsonValueCodec as Codec<T>);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
// A cached string must keep a leading byte order mark, which the default decoder drops.
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// v2 keys hold the shared payload; unversioned keys may hold whole Values from TypeScript SDK 1.45.16 or earlier.
const blobCacheKeyFormatPrefix = "v2:";

export function encodeValue<T>(codec: Codec<T>, value: T): ProtoValue {
  if (value === undefined || value === null) {
    return nullValue();
  }
  let encoded: CodecValue;
  try {
    encoded = codec.encode(value);
  } catch (failure) {
    throw mappingError("encode", failure);
  }
  switch (encoded.kind) {
    case "string":
      return ProtoValue.create({ kind: { $case: "stringValue", value: encoded.data } });
    case "bool":
      return ProtoValue.create({ kind: { $case: "boolValue", value: encoded.data } });
    case "int64":
      return ProtoValue.create({ kind: { $case: "intValue", value: encoded.data } });
    case "double":
      return ProtoValue.create({ kind: { $case: "doubleValue", value: encoded.data } });
    case "bytes":
      return objectValue("raw", encoded.data);
    case "json":
      return objectValue("json", textEncoder.encode(encoded.data));
  }
}

export function encodeUnknown(value: unknown): ProtoValue {
  if (value === undefined || value === null) {
    return nullValue();
  }
  if (typeof value === "string") {
    return ProtoValue.create({ kind: { $case: "stringValue", value } });
  }
  if (typeof value === "boolean") {
    return ProtoValue.create({ kind: { $case: "boolValue", value } });
  }
  if (typeof value === "bigint") {
    return ProtoValue.create({ kind: { $case: "intValue", value } });
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ValueMappingError("encode", "non-finite numbers are unsupported");
    }
    return ProtoValue.create({ kind: { $case: "doubleValue", value } });
  }
  if (value instanceof Uint8Array) {
    return objectValue("raw", value);
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch (failure) {
    throw mappingError("encode", failure);
  }
  if (json === undefined) {
    throw new ValueMappingError("encode", "value cannot be encoded as JSON");
  }
  return objectValue("json", textEncoder.encode(json));
}

export function decodeValue<T>(codec: Codec<T>, value: ProtoValue): T {
  try {
    return codec.decode(toCodecValue(value));
  } catch (failure) {
    throw mappingError("decode", failure);
  }
}

export function decodeUnknown(value: ProtoValue): unknown {
  const kind = value.kind;
  if (kind === undefined) {
    throw new ValueMappingError("decode", "Value has no concrete kind");
  }
  switch (kind.$case) {
    case "stringValue":
      return kind.value;
    case "boolValue":
      return kind.value;
    case "intValue":
      return kind.value;
    case "doubleValue":
      return kind.value;
    case "objValue": {
      const object = kind.value;
      if (isReservedPayloadEncoding(object.encoding)) {
        throw codecNotConfiguredError();
      }
      if (object.encoding === "raw") {
        return object.payload;
      }
      if (object.encoding === "json") {
        try {
          return JSON.parse(textDecoder.decode(object.payload));
        } catch (failure) {
          throw mappingError("decode", failure);
        }
      }
      throw new ValueMappingError("decode", `unsupported object encoding ${object.encoding}`);
    }
    case "internalBlobIdForStringValue":
    case "internalBlobIdForObjValue":
      throw new ValueMappingError("decode", "blob-backed Value was not hydrated");
    case "nullValue":
      return null;
  }
}

export function deletionValue(): ProtoValue {
  return nullValue();
}

function nullValue(): ProtoValue {
  return ProtoValue.create({
    kind: { $case: "nullValue", value: NullValue.NULL_VALUE },
  });
}

interface BlobReference {
  readonly blobId: string;
  readonly isObjectBlob: boolean;
}

interface PendingBlob extends BlobReference {
  readonly value: ProtoValue;
}

export class ValueHydrator {
  public constructor(
    private readonly service: FlowServiceClient,
    private readonly blobCache: BlobCache,
  ) {}

  public async hydrate(flowId: string, value: ProtoValue | undefined): Promise<ProtoValue> {
    if (flowId.length === 0) {
      throw hydrationError("Flow ID is required");
    }
    if (value?.kind === undefined) {
      throw hydrationError("Value has no concrete kind");
    }
    const reference = blobReferenceOf(value);
    if (reference === undefined) {
      return value;
    }
    const cached = this.readCachedValue(flowId, reference);
    if (cached !== undefined) {
      return cached;
    }
    const values = await this.loadBlobValues(flowId, [{ ...reference, value }]);
    const hydrated = values[reference.blobId];
    if (hydrated?.kind === undefined || blobReferenceOf(hydrated) !== undefined) {
      throw hydrationError(`Dex did not hydrate blob ${reference.blobId}`);
    }
    this.writeCachedValue(flowId, reference, hydrated);
    return hydrated;
  }

  public async hydrateAll(
    flowId: string,
    values: readonly (ProtoValue | undefined)[],
  ): Promise<ProtoValue[]> {
    if (flowId.length === 0) {
      throw hydrationError("Flow ID is required");
    }
    const hydrated: Array<ProtoValue | undefined> = new Array(values.length);
    const missing = new Map<string, PendingBlob & { indexes: number[] }>();
    for (let index = 0; index < values.length; index += 1) {
      const value = values[index];
      if (value?.kind === undefined) {
        throw hydrationError("Value has no concrete kind");
      }
      const reference = blobReferenceOf(value);
      if (reference === undefined) {
        hydrated[index] = value;
        continue;
      }
      const cached = this.readCachedValue(flowId, reference);
      if (cached !== undefined) {
        hydrated[index] = cached;
        continue;
      }
      const pending = missing.get(reference.blobId);
      if (pending === undefined) {
        missing.set(reference.blobId, { ...reference, value, indexes: [index] });
      } else {
        pending.indexes.push(index);
      }
    }
    if (missing.size > 0) {
      const values = await this.loadBlobValues(flowId, [...missing.values()]);
      for (const [blobId, pending] of missing) {
        const value = values[blobId];
        if (value?.kind === undefined || blobReferenceOf(value) !== undefined) {
          throw hydrationError(`Dex did not hydrate blob ${blobId}`);
        }
        this.writeCachedValue(flowId, pending, value);
        for (const index of pending.indexes) {
          hydrated[index] = value;
        }
      }
    }
    return hydrated.map((value) => {
      if (value === undefined) {
        throw hydrationError("Value hydration left an unresolved entry");
      }
      return value;
    });
  }

  /**
   * Reads one cached ciphertext or plaintext Value.
   * An application BlobCache failure becomes fixed SDK text, so its message never reaches Dex.
   * A payload that does not decode as the blob's kind is a miss; the entry is deleted with a warning.
   * A hard-delete reference is never read from the BlobCache.
   * @returns The cached Value, or `undefined` on a cache miss.
   */
  private readCachedValue(flowId: string, reference: BlobReference): ProtoValue | undefined {
    if (isHardDeleteBlobId(reference.blobId)) {
      return undefined;
    }
    const cacheKey = flowBlobCacheKey(flowId, reference.blobId);
    let cached: Uint8Array | undefined;
    try {
      cached = this.blobCache.get(cacheKey);
    } catch {
      throw hydrationError("the BlobCache failed");
    }
    if (cached === undefined) {
      return undefined;
    }
    try {
      return decodeBlobCachePayload(cached, reference.isObjectBlob);
    } catch (failure) {
      this.deleteUndecodableCachedValue(flowId, reference.blobId, cacheKey, failure);
      return undefined;
    }
  }

  /** Deletes an entry whose payload did not decode; a failed delete only warns, like a failed write. */
  private deleteUndecodableCachedValue(flowId: string, blobId: string, cacheKey: string, failure: unknown): void {
    warnBlobCacheFailure(
      `cannot decode blob ${blobId} of Flow ${flowId} from the BlobCache`,
      "hydration deletes the entry and loads the value from Dex",
      failure,
    );
    try {
      this.blobCache.delete(cacheKey);
    } catch (deleteFailure) {
      warnBlobCacheFailure(
        `cannot delete blob ${blobId} of Flow ${flowId} from the BlobCache`,
        "hydration loads the value from Dex",
        deleteFailure,
      );
    }
  }

  /** Offers one hydrated Value to the BlobCache; a failed write only warns, since the cache is never authoritative. */
  private writeCachedValue(flowId: string, reference: BlobReference, value: ProtoValue): void {
    if (isHardDeleteBlobId(reference.blobId)) {
      return;
    }
    try {
      this.blobCache.put(
        flowBlobCacheKey(flowId, reference.blobId),
        encodeBlobCachePayload(value, reference.isObjectBlob),
      );
    } catch (failure) {
      warnBlobCacheWriteFailure(flowId, reference.blobId, failure);
    }
  }

  /**
   * Loads blobs, halving a batch that gRPC rejects for size, so N blobs take at most 2N-1 calls.
   * Each request holds at most 1000 entries.
   * @returns The hydrated values keyed by blob ID.
   * @throws {@link BlobMessageTooLargeError} when one blob alone exceeds the limit.
   */
  private async loadBlobValues(
    flowId: string,
    blobs: readonly PendingBlob[],
  ): Promise<{ [key: string]: ProtoValue }> {
    if (blobs.length > maxLoadBlobsEntries) {
      const values: { [key: string]: ProtoValue } = {};
      for (let start = 0; start < blobs.length; start += maxLoadBlobsEntries) {
        Object.assign(values, await this.loadBlobValues(flowId, blobs.slice(start, start + maxLoadBlobsEntries)));
      }
      return values;
    }
    try {
      const response = await unary<LoadBlobsResponse>((callback) =>
        this.service.loadBlobs(
          { entries: blobs.map((blob) => ({ flowId, blobValue: blob.value })) },
          callback,
        ),
      );
      return response.values;
    } catch (failure) {
      if (!isGrpcMessageSizeError(failure)) {
        throw failure;
      }
      const [onlyBlob] = blobs;
      if (blobs.length === 1 && onlyBlob !== undefined) {
        throw markSdkHydrationError(
          new BlobMessageTooLargeError(flowId, onlyBlob.blobId, failure.details || failure.message, { cause: failure }),
        );
      }
      const half = Math.floor(blobs.length / 2);
      const firstValues = await this.loadBlobValues(flowId, blobs.slice(0, half));
      const secondValues = await this.loadBlobValues(flowId, blobs.slice(half));
      return { ...firstValues, ...secondValues };
    }
  }
}

function objectValue(encoding: string, payload: Uint8Array): ProtoValue {
  return ProtoValue.create({
    kind: { $case: "objValue", value: { encoding, payload } },
  });
}

function toCodecValue(value: ProtoValue): CodecValue {
  const kind = value.kind;
  if (kind === undefined) {
    throw new ValueMappingError("decode", "Value has no concrete kind");
  }
  switch (kind.$case) {
    case "stringValue":
      return { kind: "string", data: kind.value };
    case "boolValue":
      return { kind: "bool", data: kind.value };
    case "intValue":
      return { kind: "int64", data: kind.value };
    case "doubleValue":
      return { kind: "double", data: kind.value };
    case "objValue":
      if (isReservedPayloadEncoding(kind.value.encoding)) {
        throw codecNotConfiguredError();
      }
      if (kind.value.encoding === "raw") {
        return { kind: "bytes", data: kind.value.payload };
      }
      if (kind.value.encoding === "json") {
        return { kind: "json", data: textDecoder.decode(kind.value.payload) };
      }
      throw new ValueMappingError("decode", `unsupported object encoding ${kind.value.encoding}`);
    case "internalBlobIdForStringValue":
    case "internalBlobIdForObjValue":
      throw new ValueMappingError("decode", "blob-backed Value was not hydrated");
    case "nullValue":
      return { kind: "json", data: "null" };
  }
}

function blobReferenceOf(value: ProtoValue): BlobReference | undefined {
  switch (value.kind?.$case) {
    case "internalBlobIdForStringValue":
      return { blobId: value.kind.value, isObjectBlob: false };
    case "internalBlobIdForObjValue":
      return { blobId: value.kind.value, isObjectBlob: true };
    default:
      return undefined;
  }
}

// A hard-delete reference names an Attribute's current value, which never goes to disk, as in Go and Rust.
function isHardDeleteBlobId(blobId: string): boolean {
  return blobId.startsWith("hd/") || blobId.startsWith("hd1|");
}

/** Builds the key every SDK uses for one blob of one Flow; the length counts UTF-8 bytes. */
function flowBlobCacheKey(flowId: string, blobId: string): string {
  return `${blobCacheKeyFormatPrefix}${textEncoder.encode(flowId).length}:${flowId}${blobId}`;
}

/**
 * Encodes the payload every SDK caches: a string blob's UTF-8 text, or an object blob's EncodedObject.
 * @returns The payload bytes.
 * @throws {@link Error} when Dex hydrated the blob to the other kind, or to an object with an encoding
 * that {@link decodeBlobCachePayload} rejects.
 */
function encodeBlobCachePayload(value: ProtoValue, isObjectBlob: boolean): Uint8Array {
  const kind = value.kind;
  if (isObjectBlob && kind?.$case === "objValue") {
    checkCachedObjectEncoding(kind.value.encoding);
    return EncodedObject.encode(kind.value).finish();
  }
  if (!isObjectBlob && kind?.$case === "stringValue") {
    return textEncoder.encode(kind.value);
  }
  throw new Error(`Dex hydrated ${isObjectBlob ? "an object" : "a string"} blob to ${kind?.$case ?? "no kind"}`);
}

/**
 * Decodes a cached payload as the blob's kind.
 * @returns The cached Value.
 * @throws {@link Error} when a string payload is not UTF-8, or an object payload is not an EncodedObject
 * with a json, raw, or reserved encoding.
 */
function decodeBlobCachePayload(payload: Uint8Array, isObjectBlob: boolean): ProtoValue {
  if (!isObjectBlob) {
    return ProtoValue.create({ kind: { $case: "stringValue", value: strictUtf8Decoder.decode(payload) } });
  }
  const object = EncodedObject.decode(payload);
  checkCachedObjectEncoding(object.encoding);
  return objectValue(object.encoding, object.payload);
}

/**
 * Checks that the BlobCache may hold an object with this encoding.
 * @throws {@link Error} unless the encoding is json, raw, or reserved.
 */
function checkCachedObjectEncoding(encoding: string): void {
  if (encoding !== "json" && encoding !== "raw" && !isReservedPayloadEncoding(encoding)) {
    throw new Error(`unsupported object encoding ${JSON.stringify(encoding)}`);
  }
}

/** Logs a failed BlobCache write on one line; an error that cannot be converted to text is left out. */
function warnBlobCacheWriteFailure(flowId: string, blobId: string, failure: unknown): void {
  warnBlobCacheFailure(
    `cannot write blob ${blobId} of Flow ${flowId} to the BlobCache`,
    "hydration continues with the value loaded from Dex",
    failure,
  );
}

/** Logs one BlobCache failure on one line; an error that cannot be converted to text is left out. */
function warnBlobCacheFailure(subject: string, outcome: string, failure: unknown): void {
  let detail: string;
  try {
    detail = String(failure);
  } catch {
    // An application error that cannot be converted to text still must not fail hydration.
    console.warn(`${subject}; ${outcome}`);
    return;
  }
  console.warn(`${subject}: ${detail}; ${outcome}`);
}

function unary<Response>(
  invoke: (callback: (error: Error | null, response: Response) => void) => unknown,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    invoke((error, response) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(response);
    });
  });
}

/**
 * Builds a hydration failure and registers it as the SDK's own, so the Worker sends its text in clear.
 * Dex matches this text, such as "did not hydrate blob", to find omitted values.
 * @returns The new error.
 */
function hydrationError(detail: string): ValueMappingError {
  return markSdkHydrationError(new ValueMappingError("hydrate", detail)) as ValueMappingError;
}

function mappingError(
  operation: "encode" | "decode" | "hydrate",
  failure: unknown,
): ValueMappingError {
  if (failure instanceof ValueMappingError) {
    return failure;
  }
  const detail = failure instanceof Error ? failure.message : String(failure);
  return new ValueMappingError(operation, detail, { cause: failure });
}
