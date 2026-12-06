// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { status } from "@grpc/grpc-js";


/** Indicates that an API is intentionally unavailable in the current SDK phase. */
export class PhaseNotImplementedError extends Error {}

/** Provides stable Dex-specific classifications beyond gRPC status codes. */
export const ErrorSubStatus = Object.freeze({
  /** Dex returned no more specific classification. */
  UNCATEGORIZED: "uncategorized",
  /** A start request conflicted with an existing Flow ID. */
  FLOW_ALREADY_STARTED: "flowAlreadyStarted",
  /** No Flow exists for the requested ID. */
  FLOW_NOT_EXISTS: "flowNotExists",
  /** A nested application Worker invocation failed. */
  WORKER_API_ERROR: "workerApiError",
  /** A retryable long poll ended without observing its condition. */
  LONG_POLL_TIMEOUT: "longPollTimeout",
  /** A pending Channel message ID no longer exists. */
  CHANNEL_MESSAGE_NOT_FOUND: "channelMessageNotFound",
  /** A caller-defined request budget expired. */
  REQUEST_TIMEOUT: "requestTimeout",
  /** Dex rejected an update-class request during Flow close cleanup. */
  FLOW_CLOSING: "flowClosing",
} as const);

/** Represents a value from {@link ErrorSubStatus}. */
export type ErrorSubStatus = (typeof ErrorSubStatus)[keyof typeof ErrorSubStatus];

/** Provides terminal Flow failure categories returned by Dex. */
export const FlowErrorType = Object.freeze({
  /** A Step decision could not be applied. */
  STEP_DECISION_FAILED: "stepDecisionFailed",
  /** A Client-originated operation failed the Flow. */
  CLIENT_API_FAILED: "clientApiFailed",
  /** Worker dispatch or application handler execution failed. */
  WORKER_API_FAILED: "workerApiFailed",
  /** Application Flow code returned an invalid definition or result. */
  INVALID_USER_FLOW_CODE: "invalidUserFlowCode",
  /** Dex encountered an internal invariant or infrastructure failure. */
  INTERNAL: "internal",
  /** A Dex soft Flow timeout expired under the fail policy. */
  FLOW_TIMEOUT: "flowTimeout",
  /**
   * The parent Flow stopped waiting for this SubFlow child.
   *
   * A Time Travel restored a parent Step that waited on a SubFlow condition, and its SubFlow reset
   * policy chose to fail that condition. Dex terminates the child run if it still runs. The
   * condition then completes with a `"failed"` result that carries this error type. Only a SubFlow
   * result read in Execute carries it; the child run itself never closes with it. Handle it like
   * any other failed child: retry, compensate, or fail the parent. The child's output is not
   * available.
   *
   * @example
   * ```ts
   * const result = SubFlow.getConditionResults(context);
   * if (result.errorType === FlowErrorType.SUB_FLOW_ABANDONED) {
   *   throw new Error("child abandoned by a Time Travel");
   * }
   * ```
   *
   * @since 1.45.5
   */
  SUB_FLOW_ABANDONED: "subFlowAbandoned",
} as const);

/** Represents a value from {@link FlowErrorType}. */
export type FlowErrorType = (typeof FlowErrorType)[keyof typeof FlowErrorType];

/**
 * Configures construction of a {@link DexServiceError}.
 *
 * It extends the standard Error options with an optional message. Use it when the message must add
 * call context, such as a Flow ID or Attribute keys, while `detail` keeps the unchanged service
 * detail.
 *
 * @example
 * ```ts
 * const error = new DexServiceError(status.UNAVAILABLE, ErrorSubStatus.UNCATEGORIZED,
 *   "connection refused", "getAttributes", "order-42",
 *   { message: "getAttributes Flow order-42: connection refused" });
 * ```
 */
export interface DexServiceErrorOptions extends ErrorOptions {
  /** Error message. Defaults to `detail` when omitted. */
  readonly message?: string;
}

/** Exposes structured metadata returned by a failed FlowService operation. */
export class DexServiceError extends Error {
  /**
   * Creates a structured service error.
   * @param code - Outer gRPC status code.
   * @param subStatus - Stable Dex-specific classification.
   * @param detail - Human-readable service detail.
   * @param operation - Client operation that failed.
   * @param flowId - Target Flow ID, or `undefined` for service-wide calls.
   * @param options - Standard Error construction options, plus an optional message that defaults
   * to `detail`.
   */
  public constructor(
    public readonly code: status,
    public readonly subStatus: ErrorSubStatus,
    public readonly detail: string,
    public readonly operation: string,
    public readonly flowId: string | undefined,
    options?: DexServiceErrorOptions,
  ) {
    super(options?.message ?? detail, options);
    this.name = new.target.name;
  }
}

/**
 * Reports a blob value that alone exceeds a gRPC message size limit.
 *
 * Dex stores large Attribute, Channel, and RPC values as blobs, and the SDK hydrates them with
 * LoadBlobs. The SDK first requests every uncached blob in one call. When that response exceeds a
 * gRPC message size limit, the SDK splits the request in half and retries each half, so N blobs take
 * at most 2N-1 calls. This error means a single blob still does not fit in one message.
 *
 * The limit that rejected the response is either `grpcMaxMessageBytes` on the Client or Worker
 * options, or the Dex server's `api.grpcMaxMessageBytes`. The SDK's receive limit yields
 * RESOURCE_EXHAUSTED. The Dex server's send limit yields OUT_OF_RANGE. The SDK treats either code as
 * a size failure only when it has no Dex error details and its message names a size limit.
 *
 * `detail` keeps gRPC's message, which states the limit. `code` is always RESOURCE_EXHAUSTED, and
 * `cause` is the gRPC error with its own code. Raise the smaller limit above the value size plus
 * headroom, or split the value across several Attributes or AttributeMap instances.
 *
 * A Client call rejects with this error. A Worker reports it as a failed Step or RPC. That failure
 * detail is fixed SDK text without the blob ID, Flow ID, or gRPC message. The Worker logs the
 * Flow ID and the blob ID.
 *
 * Changed in 1.45.18: the Worker failure detail is fixed SDK text.
 *
 * @example
 * ```ts
 * try {
 *   const [report] = await client.getAttributes("order-42", orderReport);
 * } catch (error) {
 *   if (error instanceof BlobMessageTooLargeError) {
 *     console.warn(`blob ${error.blobId} of ${error.flowId} is too large: ${error.detail}`);
 *   } else {
 *     throw error;
 *   }
 * }
 * ```
 * @since 1.38.0
 */
export class BlobMessageTooLargeError extends DexServiceError {
  /**
   * Creates the error for one blob.
   * @param flowId - Flow ID that owns the blob.
   * @param blobId - Dex blob ID of the value that did not fit.
   * @param detail - gRPC's size failure message.
   * @param options - Standard Error construction options.
   */
  public constructor(
    flowId: string,
    public readonly blobId: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(status.RESOURCE_EXHAUSTED, ErrorSubStatus.UNCATEGORIZED, detail, "loadBlobs", flowId, {
      ...options,
      message: `blob ${JSON.stringify(blobId)} of Flow ID ${JSON.stringify(flowId)} exceeds the gRPC message size limit: ${detail}`,
    });
  }
}

/** Indicates that `startFlow` conflicts with an existing Flow ID. */
export class FlowAlreadyStartedError extends DexServiceError {}

/**
 * Reports a request rejected while Dex closes a Flow.
 * Re-read the retained terminal Flow state before deciding what to do next.
 * @example
 * ```typescript
 * const options = { requestTimeoutMs: timeoutMs };
 * try {
 *   await client.waitForStepCompletion(flowId, stepExecutionId, options);
 * } catch (error) {
 *   if (error instanceof FlowClosingError) {
 *     await client.waitForFlow(flowId);
 *   } else {
 *     throw error;
 *   }
 * }
 * ```
 */
export class FlowClosingError extends DexServiceError {}

/** Indicates that an operation targeted a Flow ID that does not exist. */
export class FlowNotFoundError extends DexServiceError {}

/**
 * Reports a missing Flow or an operation that cannot use a closed Flow.
 *
 * RPC calls use this error for missing targets, including query-only reads. A query-only RPC
 * without locks, transactionality, durable effects, or Server-forced Update routing can read a
 * retained terminal execution. At that confirmed read boundary, handle this error as not found
 * without a lifecycle probe. Preserve other service and Worker failures.
 *
 * Mutations and active-only RPCs also use this error for closed targets. It does not distinguish
 * missing from closed Flows or prove the requested action succeeded. Inherited service metadata
 * and the original transport cause remain available.
 *
 * @example
 * ```typescript
 * try {
 *   await client.invokeRPC(orders.updateOrder, flowId, update);
 * } catch (error) {
 *   if (error instanceof FlowNotActiveOrNotFoundError) {
 *     throw new OrderUnavailableError(flowId);
 *   }
 *   throw error;
 * }
 * ```
 */
export class FlowNotActiveOrNotFoundError extends DexServiceError {}

/** Exposes both outer FlowService and nested Worker invocation failure details. */
export class WorkerInvocationError extends DexServiceError {
  /**
   * Creates an error from outer and nested Worker metadata.
   * @param code - Outer FlowService gRPC status.
   * @param subStatus - Dex-specific classification.
   * @param detail - Outer human-readable detail.
   * @param operation - Client operation that invoked the Worker.
   * @param flowId - Target Flow ID, when available.
   * @param workerCode - Nested Worker gRPC status, when available.
   * @param workerErrorType - Worker-reported application error type.
   * @param workerErrorDetail - Worker-reported human-readable detail.
   * @param options - Standard Error construction options, plus an optional message that defaults
   * to `detail`.
   */
  public constructor(
    code: status,
    subStatus: ErrorSubStatus,
    detail: string,
    operation: string,
    flowId: string | undefined,
    public readonly workerCode: status | undefined,
    public readonly workerErrorType: string,
    public readonly workerErrorDetail: string,
    options?: DexServiceErrorOptions,
  ) {
    super(code, subStatus, detail, operation, flowId, options);
  }
}

/** Indicates that an RPC could not acquire all requested Attribute locks. */
export class RpcLockConflictError extends DexServiceError {}

/** Indicates that a retryable long poll ended before its condition was observed. */
export class LongPollTimeoutError extends DexServiceError {}

/** Indicates that a caller-defined request budget expired. */
export class RequestTimeoutError extends DexServiceError {}

/** Indicates that a requested Channel message is no longer pending. */
export class ChannelMessageNotFoundError extends DexServiceError {}

/** Indicates that an RPC did not load the requested AttributeMap entries. */
export class AttributeMapNotLoadedError extends Error {}

/** Indicates that an RPC did not load the requested pending Channel messages. */
export class ChannelMessagesNotLoadedError extends Error {}

/** Indicates that Registry construction found an invalid Flow definition. */
export class FlowDefinitionError extends Error {
  /**
   * Creates a Flow definition error.
   * @param message - Precise validation failure detail.
   * @param options - Standard Error construction options.
   */
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Identifies a Step or RPC result that violates the SDK contract. */
export class InvalidStepResultError extends FlowDefinitionError {
  /**
   * Creates an invalid-handler-result error.
   * @param flowType - Containing Flow type.
   * @param stepType - Step type, or `undefined` for an RPC.
   * @param method - Handler method that returned the invalid value.
   * @param detail - Precise contract violation.
   * @param options - Standard Error construction options.
   */
  public constructor(
    public readonly flowType: string,
    public readonly stepType: string | undefined,
    public readonly method: "waitFor" | "execute" | "rpc",
    detail: string,
    options?: ErrorOptions,
  ) {
    const target = stepType === undefined ? `RPC in Flow ${flowType}` : `Flow ${flowType} Step ${stepType}`;
    super(`${target} ${method} returned an invalid result: ${detail}`, options);
  }
}

/**
 * Names one write or publish whose required lock the handler did not register.
 *
 * {@link MissingAttributeLockError.accesses} lists these values. Read them to see which
 * definition a handler wrote or published to and which lock it must register.
 *
 * @example
 * ```ts
 * const access: MissingAttributeLockAccess = {
 *   kind: "AttributeMap",
 *   name: "cart-items",
 *   instance: "sku-1",
 *   lockAttributeName: "cart-lock",
 * };
 * ```
 * @since 1.45.17
 */
export interface MissingAttributeLockAccess {
  /** Kind of the written or published definition. */
  readonly kind: "Attribute" | "AttributeMap" | "Channel" | "ChannelMap";
  /** The Attribute, AttributeMap, Channel, or ChannelMap name. */
  readonly name: string;
  /** The AttributeMap or ChannelMap instance, or `undefined` for a singleton definition. */
  readonly instance?: string;
  /** The name of the Attribute or AttributeMap whose lock is required. */
  readonly lockAttributeName: string;
  /**
   * The AttributeMap instance whose lock is required.
   *
   * It is `undefined` when the required lock is a singleton Attribute's lock.
   */
  readonly lockInstance?: string;
}

/**
 * Reports a handler that wrote or published without registering a declared required lock.
 *
 * A definition declares its lock requirement with {@link Attribute.writesRequireLock},
 * {@link Attribute.writesRequireAttributeLock}, {@link AttributeMap.writesRequireLock},
 * {@link AttributeMap.writesRequireAttributeLock}, {@link Channel.publishesRequireAttributeLock},
 * or {@link ChannelMap.publishesRequireAttributeLock}. After a `waitFor`, `execute`, or RPC
 * handler returns, the Worker compares each such write and publish with the locks that the
 * handler registered. When a required lock is missing, the Worker fails the invocation with this
 * error. Dex then discards the Attribute writes, Channel publications, and other changes buffered
 * for the invocation's result. Stream writes that the Step already sent and external side effects
 * stay.
 *
 * Dex reports it like any other handler error. It retries a Step method under the Step's retry
 * policy and returns the failure to the RPC caller. A retry runs the same handler with the same
 * registered locks, so it fails again unless the handler takes another path.
 *
 * Fix the handler registration. Add the lock to `waitForLockAttributes` or
 * `executeLockAttributes` of the Step's {@link StepOptions}, or to `lockAttributes` of the RPC's
 * {@link RPCOptions}. Locks added for one call, such as `lockAttributeMapInstances` of
 * {@link RPCInvokeOptions} or the options of a {@link StepMovement}, do not satisfy the
 * requirement.
 *
 * The error object exists only inside the Worker. A Client that invokes the RPC receives a
 * {@link WorkerInvocationError} whose `workerErrorType` is `"MissingAttributeLockError"` and whose
 * `workerErrorDetail` is this error's message.
 *
 * @example
 * ```ts
 * try {
 *   await client.invokeRPC(cartFlow.addItem, "cart-1", "sku-1");
 * } catch (failure) {
 *   if (
 *     failure instanceof WorkerInvocationError
 *     && failure.workerErrorType === "MissingAttributeLockError"
 *   ) {
 *     console.error(`register the required lock on the RPC: ${failure.workerErrorDetail}`);
 *   }
 * }
 * ```
 * @since 1.45.17
 */
export class MissingAttributeLockError extends Error {
  /**
   * Every write and publish whose required lock was missing.
   *
   * Attribute writes come first, in the order the handler first wrote each key. Channel publishes
   * follow, in the order the handler first published to each Channel or ChannelMap instance.
   */
  public readonly accesses: readonly MissingAttributeLockAccess[];

  /**
   * Creates the error for one handler invocation.
   * @param flowType - The Flow type whose handler ran.
   * @param stepType - The Step type, or `undefined` for an RPC.
   * @param method - The handler method: `"waitFor"`, `"execute"`, or `"rpc"`.
   * @param rpcName - The RPC name, or `undefined` for a Step method.
   * @param accesses - Every write and publish whose required lock was missing.
   * @param options - Standard Error construction options.
   */
  public constructor(
    public readonly flowType: string,
    public readonly stepType: string | undefined,
    public readonly method: "waitFor" | "execute" | "rpc",
    public readonly rpcName: string | undefined,
    accesses: readonly MissingAttributeLockAccess[],
    options?: ErrorOptions,
  ) {
    const handler = method === "rpc"
      ? `Flow ${JSON.stringify(flowType)} RPC ${JSON.stringify(rpcName ?? "")}`
      : `Flow ${JSON.stringify(flowType)} Step ${JSON.stringify(stepType ?? "")} ${method}`;
    const descriptions = accesses.map(describeMissingAttributeLockAccess).join(", ");
    super(
      `${handler} ${descriptions}; register the lock in the handler's StepOptions or RPCOptions`,
      options,
    );
    this.name = new.target.name;
    this.accesses = Object.freeze(accesses.map((access) => Object.freeze({ ...access })));
  }
}

function describeMissingAttributeLockAccess(access: MissingAttributeLockAccess): string {
  const operation = access.kind === "Channel" || access.kind === "ChannelMap" ? "published to" : "wrote";
  let target = `${access.kind} ${JSON.stringify(access.name)}`;
  if (access.instance !== undefined) {
    target += ` instance ${JSON.stringify(access.instance)}`;
  }
  const lock = access.lockInstance === undefined
    ? `Attribute ${JSON.stringify(access.lockAttributeName)}`
    : `AttributeMap ${JSON.stringify(access.lockAttributeName)} instance ${JSON.stringify(access.lockInstance)}`;
  return `${operation} ${target} without the required lock of ${lock}`;
}

/**
 * Reports a Wait with a graceful completion condition for a Server that cannot evaluate it.
 *
 * The condition that `GracefulCompletion.requested` returns requires Server protocol version 7
 * or later, which server-zd 0.1.34 and later releases provide. An older Server would drop the
 * condition, so a Wait with only that condition would not wait at all. The SDK refuses instead
 * and sends no `waitFor` result. A Step whose `waitFor` returns such a Wait fails with this
 * error, and Dex retries it according to its retry policy. Upgrade the Dex Server to resolve it.
 *
 * @example
 * ```ts
 * if (failure instanceof GracefulCompletionConditionUnsupportedError) {
 *   console.error(
 *     `upgrade Dex: the graceful completion condition needs protocol ${failure.requiredServerProtocolVersion}`,
 *   );
 * }
 * ```
 *
 * @since 1.45.6
 */
export class GracefulCompletionConditionUnsupportedError extends Error {
  /**
   * Creates the error.
   * @param negotiatedServerProtocolVersion - Protocol version agreed with the Server.
   * @param requiredServerProtocolVersion - Minimum Server protocol version for the condition.
   */
  public constructor(
    public readonly negotiatedServerProtocolVersion: number,
    public readonly requiredServerProtocolVersion: number,
  ) {
    super(
      `the graceful completion condition requires Server protocol ${requiredServerProtocolVersion} `
        + `or later, but the Server negotiated ${negotiatedServerProtocolVersion}. Upgrade the Server.`,
    );
    this.name = new.target.name;
  }
}

/** Reports an application value encoding, decoding, or hydration failure. */
export class ValueMappingError extends Error {
  /**
   * Creates a value-mapping error.
   * @param operation - Mapping phase that failed.
   * @param detail - Incompatible type, wire kind, or malformed payload detail.
   * @param options - Standard Error construction options.
   */
  public constructor(
    public readonly operation: "encode" | "decode" | "hydrate",
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`Cannot ${operation} Dex Value: ${detail}`, options);
    this.name = new.target.name;
  }
}

/**
 * Names why the SDK could not encrypt or decrypt a payload.
 *
 * The first eight categories are the decoding categories of the Dex payload encryption format.
 * The last two are the SDK's own.
 *
 * - `malformed`: the envelope, its key ID, its base64 text, or its gzip data is invalid.
 * - `unsupported_marker`: the object encoding starts with `dex/` but is not `dex/1`.
 * - `unsupported_cipher`: the configured codec does not support the envelope's cipher.
 * - `unsupported_compression`: the envelope names an unknown compression.
 * - `unknown_key`: the key provider does not know, or refuses, the key ID.
 * - `authentication_failed`: AES-GCM decryption failed, so the data or its header was changed.
 * - `limit_exceeded`: a size limit was exceeded.
 * - `invalid_plaintext`: the decrypted bytes are not an encryptable Dex Value.
 * - `codec_not_configured`: a payload is encrypted and no codec is configured.
 * - `codec_failed`: a custom {@link PayloadCodec} failed without naming one of the categories
 *   above. The SDK discards the codec's own error, because its text could contain secrets.
 *
 * @example
 * ```ts
 * if (failure instanceof PayloadEncryptionError && failure.category === "unknown_key") {
 *   console.error(`add key ${failure.keyId ?? "?"} to the key file`);
 * }
 * ```
 * @since 1.45.16
 */
export type PayloadEncryptionErrorCategory =
  | "malformed"
  | "unsupported_marker"
  | "unsupported_cipher"
  | "unsupported_compression"
  | "unknown_key"
  | "authentication_failed"
  | "limit_exceeded"
  | "invalid_plaintext"
  | "codec_not_configured"
  | "codec_failed";

/**
 * Reports that the SDK could not encrypt or decrypt a payload.
 *
 * The SDK throws it when a {@link PayloadCodec} or the SDK's own envelope checks fail. It extends
 * {@link ValueMappingError}, so code that already handles value mapping failures also handles it.
 * The message names the category and, when known, the key ID. It never contains payload bytes,
 * plaintext, or key bytes.
 *
 * A Client method rejects with it. A Worker reports it as the attempt's failure and Dex retries
 * the attempt by its retry policy. Fix the key file or codec configuration and the retry succeeds.
 * The Worker failure detail names only the category. The Worker logs the SDK category and, when
 * available, the SDK-validated key ID.
 *
 * Changed in 1.45.18: the Worker failure detail no longer names the key ID.
 *
 * Without a codec, reading an encrypted value fails with category `codec_not_configured` and a
 * message that contains `value is encrypted; configure a PayloadCodec`.
 *
 * @example
 * ```ts
 * try {
 *   const [status] = await client.getAttributes("order-42", orderStatus);
 * } catch (failure) {
 *   if (failure instanceof PayloadEncryptionError) {
 *     console.error(failure.category, failure.keyId);
 *   }
 *   throw failure;
 * }
 * ```
 * @since 1.45.16
 */
export class PayloadEncryptionError extends ValueMappingError {
  /**
   * Creates a payload encryption error.
   * @param operation - `encode` when encrypting failed, or `decode` when decrypting failed.
   * @param category - Why it failed; see {@link PayloadEncryptionErrorCategory}.
   * @param detail - Description without payload bytes, plaintext, or key bytes.
   * @param keyId - Key ID of the envelope, when known. Key IDs are not secret.
   * @param options - Standard Error construction options.
   */
  public constructor(
    operation: "encode" | "decode",
    public readonly category: PayloadEncryptionErrorCategory,
    detail: string,
    public readonly keyId?: string,
    options?: ErrorOptions,
  ) {
    super(
      operation,
      `${detail} (payload encryption category ${category}${keyId === undefined ? "" : `, key ID ${keyId}`})`,
      options,
    );
  }
}

/**
 * Creates a consistent error for an API planned in a later implementation phase.
 * @param component - Human-readable unavailable component name.
 * @returns A new PhaseNotImplementedError.
 */
export function laterPhase(component: string): PhaseNotImplementedError {
  return new PhaseNotImplementedError(`${component} belongs to a later phase`);
}
