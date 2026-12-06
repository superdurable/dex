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

// Dex matches "LoadBlobs omitted" to find omitted values; the Worker log has the blob IDs.
const blobOmissionWorkerDetail = "dex: LoadBlobs omitted blobs; the Worker log has the blob IDs";
const blobTooLargeWorkerDetail = "dex: a blob exceeds the gRPC message size limit; "
  + "raise grpcMaxMessageBytes or the Dex server's api.grpcMaxMessageBytes";

const jsonValueCodec = jsonCodec<unknown>();

/** Returns `codec`, or the identity JSON codec when the caller omitted one. */
export function codecOrJson<T>(codec?: Codec<T>): Codec<T> {
  return codec ?? (jsonValueCodec as Codec<T>);
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

interface PendingBlob {
  readonly blobId: string;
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
    const blobId = blobIdOf(value);
    if (blobId === undefined) {
      return value;
    }
    const cached = this.readCachedValue(flowId, blobId);
    if (cached !== undefined) {
      return cached;
    }
    const values = await this.loadBlobValues(flowId, [{ blobId, value }]);
    const hydrated = values[blobId];
    if (hydrated?.kind === undefined || blobIdOf(hydrated) !== undefined) {
      throw blobOmissionError(blobId);
    }
    this.writeCachedValue(flowId, blobId, hydrated);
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
      const blobId = blobIdOf(value);
      if (blobId === undefined) {
        hydrated[index] = value;
        continue;
      }
      const cached = this.readCachedValue(flowId, blobId);
      if (cached !== undefined) {
        hydrated[index] = cached;
        continue;
      }
      const pending = missing.get(blobId);
      if (pending === undefined) {
        missing.set(blobId, { blobId, value, indexes: [index] });
      } else {
        pending.indexes.push(index);
      }
    }
    if (missing.size > 0) {
      const values = await this.loadBlobValues(flowId, [...missing.values()]);
      for (const [blobId, pending] of missing) {
        const value = values[blobId];
        if (value?.kind === undefined || blobIdOf(value) !== undefined) {
          throw blobOmissionError(blobId);
        }
        this.writeCachedValue(flowId, blobId, value);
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
   * @returns The cached Value, or `undefined` on a cache miss.
   */
  private readCachedValue(flowId: string, blobId: string): ProtoValue | undefined {
    if (isHardDeleteBlobId(blobId)) {
      return undefined;
    }
    let cached: Uint8Array | undefined;
    try {
      cached = this.blobCache.get(flowBlobCacheKey(flowId, blobId));
    } catch {
      throw hydrationError("the BlobCache failed");
    }
    return cached === undefined ? undefined : ProtoValue.decode(cached);
  }

  /** Offers one hydrated Value to the BlobCache; a failed write only logs an error, since the cache is never authoritative. */
  private writeCachedValue(flowId: string, blobId: string, value: ProtoValue): void {
    if (isHardDeleteBlobId(blobId)) {
      return;
    }
    const encoded = ProtoValue.encode(value).finish();
    try {
      this.blobCache.put(flowBlobCacheKey(flowId, blobId), encoded);
    } catch (failure) {
      logBlobCacheWriteFailure(flowId, blobId, failure);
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
          {
            errorType: "BlobMessageTooLargeError",
            detail: blobTooLargeWorkerDetail,
            logText: `blob ${JSON.stringify(onlyBlob.blobId)} exceeds the gRPC message size limit`,
          },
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

function blobIdOf(value: ProtoValue): string | undefined {
  if (
    value.kind?.$case === "internalBlobIdForStringValue" ||
    value.kind?.$case === "internalBlobIdForObjValue"
  ) {
    return value.kind.value;
  }
  return undefined;
}

function flowBlobCacheKey(flowId: string, blobId: string): string {
  return `${flowId.length}:${flowId}${blobId}`;
}

function isHardDeleteBlobId(blobId: string): boolean {
  return blobId.startsWith("hd/") || blobId.startsWith("hd1|");
}

/** Logs a failed BlobCache write on one line; an error that cannot be converted to text is left out. */
function logBlobCacheWriteFailure(flowId: string, blobId: string, failure: unknown): void {
  const subject = `cannot write blob ${blobId} of Flow ${flowId} to the BlobCache`;
  const outcome = "hydration continues with the value loaded from Dex";
  let detail: string;
  try {
    detail = String(failure);
  } catch {
    // An application error that cannot be converted to text still must not fail hydration.
    console.error(`${subject}; ${outcome}`);
    return;
  }
  console.error(`${subject}: ${detail}; ${outcome}`);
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

/** Fixed reasons of SDK hydration failures; the Worker sends them in clear. */
type HydrationFailureReason =
  | "Flow ID is required"
  | "Value has no concrete kind"
  | "Value hydration left an unresolved entry"
  | "the BlobCache failed";

/**
 * Builds a hydration failure with a fixed reason and registers it as the SDK's own.
 * The Worker fields come from the reason constant, never from the error object.
 * @returns The new error.
 */
function hydrationError(reason: HydrationFailureReason): ValueMappingError {
  const workerDetail = `Cannot hydrate Dex Value: ${reason}`;
  return markSdkHydrationError(new ValueMappingError("hydrate", reason), {
    errorType: "ValueMappingError",
    detail: workerDetail,
    logText: workerDetail,
  });
}

/**
 * Builds the failure for a blob that LoadBlobs omitted.
 * The Client error names the blob; the Worker sends a fixed detail and logs the blob ID.
 * @returns The new error.
 */
function blobOmissionError(blobId: string): ValueMappingError {
  return markSdkHydrationError(new ValueMappingError("hydrate", `Dex did not hydrate blob ${blobId}`), {
    errorType: "ValueMappingError",
    detail: blobOmissionWorkerDetail,
    logText: `LoadBlobs omitted blob ${JSON.stringify(blobId)}`,
  });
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
