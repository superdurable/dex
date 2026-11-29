// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { Metadata, status, type ServiceError } from "@grpc/grpc-js";

import { appendInitialWorkQueuePermissions } from "./action.js";
import type { BlobCache } from "./blob-cache.js";
import { AttributeMatch } from "./attribute-match.js";
import { credentialInterceptors } from "./credential.js";
import type { FlowDefinitionDocument, FlowDefinitionUploadResult } from "./flow-definition.js";
import {
  flowDefinitionUploader,
  prepareFlowDefinitions,
  uploadRequests,
  uploadResultsFromResponse,
} from "./flow-definition-upload.js";
import { createFlowServiceChannel } from "./flow-service-tls.js";
import {
  isHardDeleteOnNullDefinition,
  requireHardDeleteAttributeWriteSupport,
  requireHardDeleteOnNullValueKind,
  requireNotHardDeleteOnNull,
} from "./attribute-hard-delete.js";
import { mapActiveStepSearchMode } from "./active-step-search.js";
import { mapAttributeStoreNames, mapAttributeStoreSync } from "./attribute-store-sync.js";
import type { Codec } from "./codec.js";
import type { Context } from "./context.js";
import {
  FlowErrorType as ProtoFlowErrorType,
  FlowTimeoutPolicy as ProtoFlowTimeoutPolicy,
  FlowResetStepMethod as ProtoFlowResetStepMethod,
  FlowServiceClient,
  FlowStatus as ProtoFlowStatus,
  ActiveStepPhase as ProtoActiveStepPhase,
  StepMethodInvocationPhase as ProtoStepMethodInvocationPhase,
  StepMethodPendingReason as ProtoStepMethodPendingReason,
  type ActiveStepExecutionState as ProtoActiveStepExecutionState,
  type StepMethodFailure as ProtoStepMethodFailure,
  type StepMethodInvocationState as ProtoStepMethodInvocationState,
  IdReusePolicy as ProtoIdReusePolicy,
  IndexType as ProtoIndexType,
  ExecuteMethodFailurePolicy,
  type GetAttributesResponse,
  type GetFlowStateResponse,
  type GetFlowSummaryResponse,
  type InvokeRPCResponse,
  type ListStreamMessagesResponse,
  type ReadStreamResponse,
  type CloneForkFlowRequest,
  type CloneForkFlowResponse,
  type ResetFlowResponse,
  type SearchFlowsResponse,
  type SearchFlowsResponseEntry,
  type StartFlowResponse,
  type UploadFlowDefinitionsResponse,
  type AttributeWrite,
  type ServerInfo,
  StartFlowRequest,
  StepDurability as ProtoStepDurability,
  StepOptions as ProtoStepOptions,
  FlowTimeoutHandlerOptions as ProtoFlowTimeoutHandlerOptions,
  StopType as ProtoStopType,
  type StopFlowRequest,
  WaitForMethodFailurePolicy,
  type FlowServiceClient as FlowServiceClientType,
  type FlowConfig as ProtoFlowConfig,
  type FlowResult as ProtoFlowResult,
  type IndexConfig,
  type WaitForStepCompletionResponse,
  type WaitForAttributeResponse,
  type Value as ProtoValue,
} from "./gen/dex.js";
import type { Empty } from "./gen/google/protobuf/empty.js";
import {
  ErrorSubStatus,
  BlobMessageTooLargeError,
  DexServiceError,
  FlowDefinitionError,
  FlowErrorType,
  LongPollTimeoutError,
  RequestTimeoutError,
  ValueMappingError,
  WorkerInvocationError,
  type FlowErrorType as FlowErrorTypeValue,
} from "./errors.js";
import {
  registeredAttributeFlow,
  registeredFlow,
  registeredRPCLockAttributes,
  registeredStepLockSnapshot,
  registeredStepTarget,
  registeredRPC,
  registeredRPCFlow,
  registeredStream,
  type Flow,
  type RegisteredFlow,
  type RegisteredStep,
  type RegisteredStepLocks,
  type Registry,
} from "./flow.js";
import {
  createFlowResultFromProto,
  type FlowResult,
} from "./flow-result.js";
import { translateServiceError, translateServiceErrorOpeningText } from "./grpc-status.js";
import {
  FlowTimeoutPolicy,
  IdReusePolicy,
  TimeTravelStepMethod,
  TimeTravelType,
  StopType,
  type ClientOptions,
  type CloneForkFlowOptions,
  type CloneForkFlowResult,
  type FlowConfig,
  type ActiveStepExecution,
  type FlowInfo,
  type FlowState,
  type FlowTimeoutHandlerOptions,
  type FlowStatus,
  type InitialAttribute,
  type TimeTravelOptions,
  type SearchFlowEntry,
  type SearchFlowsPage,
  type StartFlowOptions,
  type StepExecutionId,
  type StepMethodFailureInfo,
  type StepMethodInvocation,
  type StepMethodName,
  type StopFlowOptions,
  type TimerId,
  type WaitForAttributeOptions,
  type WaitForStepCompletionOptions,
} from "./options.js";
import {
  Attribute,
  AttributeMap,
  AttributeMapInstance,
  IndexType,
  type AttributeLock,
  type AttributeRead,
  type AttributeReadValues,
} from "./persistence.js";
import type { RPCInvokeOptions, RPCResult } from "./rpc.js";
import { sdkVersion } from "./sdk-version.generated.js";
import { negotiateServerProtocol } from "./server-protocol.js";
import {
  mapCloneForkPointType,
  mapSubFlowResetPolicy,
  mapTimeTravelType,
  requireCloneForkFlowSupport,
  validateHistoryPointSelection,
} from "./clone-fork-flow.js";
import { requireNamedTaskQueueSupport, validateFlowTaskQueue } from "./task-queue.js";
import type { RetryPolicy, StepOptions } from "./step.js";
import { physicalMapName, requireName } from "./validation.js";
import { voidCodec } from "./codec.js";
import {
  codecOrJson,
  decodeUnknown,
  decodeValue,
  encodeUnknown,
  encodeValue,
  ValueHydrator,
} from "./value-mapper.js";
import { Channel, ChannelMap } from "./wait.js";
import type { Stream, StreamMessage, StreamMessagesPage } from "./stream.js";
import {
  isPlaintextAttributeKey,
  PayloadEncryption,
  payloadEncryptionSettings,
  type PayloadFlowReference,
} from "./payload-value-encryption.js";

const defaultServerAddress = "localhost:8801";

/**
 * Calls Dex FlowService through registered, typed Flow definitions.
 *
 * Methods perform asynchronous gRPC I/O. A Client owns its service connection but
 * not its Registry or BlobCache; call `close` during application shutdown.
 * Before its first request, every method shares lazy Server protocol negotiation.
 * The constructor performs no I/O. This SDK requires protocol 4.
 * After an incompatible Server answers, every later call fails with a new Error that has the same message.
 * A transport failure during negotiation rejects with the usual DexServiceError and is retried on the next call.
 * Wait methods with a request timeout bound negotiation by that timeout and reject with RequestTimeoutError.
 * Service errors retain code, subStatus, detail, operation, flowId, and the original cause.
 * Changed in SDK v1.35.0: protocol 4 requires server-zd v0.1.17 or later; upgrade the Server first.
 *
 * @example
 * ```ts
 * const client = new Client(registry, cache);
 * try {
 *   const runId = await client.startFlow(orders, "order-42", input);
 *   const result = await client.waitForFlow("order-42");
 *   const output = result.singleOutput(orderResultCodec);
 * } finally { await client.close(); }
 * ```
 */
export class Client {
  private readonly service: FlowServiceClientType;
  private readonly hydrator: ValueHydrator;
  private readonly payloadEncryption: PayloadEncryption;
  private serverInfoRequest: Promise<ServerInfo> | undefined;

  /**
   * Constructs a Client and lazy gRPC connection, plaintext unless `options.flowServiceTls` is set.
   * Changed in 1.38.0: the default gRPC receive limit rose from 4 MiB to
   * `DEFAULT_GRPC_MAX_MESSAGE_BYTES`, and a LoadBlobs batch over the SDK's gRPC limit is split
   * instead of failing.
   * @param registry - Flow definitions used for validation and routing.
   * @param blobCache - Open cache used to hydrate large response values. Only one open cache may
   * use its directory at a time; see {@link openBlobCache}.
   * @param options - Service address, optional bearer credential, optional TLS settings, and optional gRPC message size limit.
   * @throws {TypeError} When `flowServiceTls` is set and the address or TLS settings are invalid.
   * @throws {RangeError} When `grpcMaxMessageBytes` is negative or not an integer, or a payload
   * encryption size limit is not a positive safe integer.
   * Changed in 1.45.16: with `options.payloadCodec`, every method encrypts the Values and reasons it
   * sends and decrypts the Values and error text it returns; see {@link PayloadEncryptionOptions}.
   * A method then rejects with {@link PayloadEncryptionError} when encryption or decryption fails.
   * Without a codec, reading an encrypted value rejects with that error and category
   * `codec_not_configured`.
   */
  public constructor(
    public readonly registry: Registry,
    public readonly blobCache: BlobCache,
    public readonly options: ClientOptions = {},
  ) {
    const payloadSettings = payloadEncryptionSettings(options);
    const channel = createFlowServiceChannel(
      options.serverAddress ?? defaultServerAddress,
      options.flowServiceTls,
      options.grpcMaxMessageBytes,
    );
    this.service = new FlowServiceClient(
      channel.target,
      channel.channelCredentials,
      { ...channel.channelOptions, interceptors: credentialInterceptors(options.credential) },
    );
    this.hydrator = new ValueHydrator(this.service, blobCache);
    this.payloadEncryption = new PayloadEncryption(payloadSettings);
  }

  /**
   * Starts a Flow and returns after Dex accepts it.
   * Acceptance does not mean the starting Step has run; use waitForFlow for terminal results.
   * Omitted reuse policy rejects any previously used Flow ID.
   * Omit retryPolicy and positive startDelayMs; the current Server rejects those options.
   * Use Step retries for failures and a Timer condition in a starting Step for a durable delay.
   * Changed in SDK v1.35.0: a Step waits durably for a compatible Worker instead of failing
   * because none is available. That initial wait consumes no Step retry or method timeout.
   * @typeParam StartInput - Starting Step input type.
   * @param flow - Exact Flow instance registered with this Client.
   * @param flowId - Non-empty application ID stable across runs.
   * @param input - Starting Step input, or `undefined` when no start Step exists.
   * @param options - Timeout, reuse, retry, configuration, and initial state.
   * @returns The server-assigned run ID.
   * @throws {@link FlowAlreadyStartedError} when reuse policy rejects the Flow ID.
   * @throws {@link FlowDefinitionError} when `flow` is not registered.
   * @throws {@link TypeError} when a hard-delete initial Attribute is not the definition registered with `flow`.
   * @throws {@link ValueMappingError} when a hard-delete initial value encodes to a number or Boolean.
   * @throws {@link TypeError} when `options.taskQueue` is not a valid task queue name.
   * @throws {@link Error} when the Server is incompatible with required protocol version 4, or
   * `options.taskQueue` is non-empty and the Server protocol is older than 5.
   * Changed in 1.45.2: sends `options.taskQueue` as the Flow's task queue.
   * @throws {@link DexServiceError} for other transport or service failures, including INVALID_ARGUMENT
   * when a Flow retry policy or positive start delay is supplied.
   */
  public async startFlow<StartInput>(
    flow: Flow<StartInput>,
    flowId: string,
    input: StartInput,
    options: StartFlowOptions = {},
  ): Promise<string> {
    const registered = registeredFlow(this.registry, flow);
    const taskQueue = options.taskQueue ?? "";
    validateFlowTaskQueue(taskQueue);
    const flowTimeoutSeconds = seconds(options.timeoutMs);
    const flowTimeoutPolicy = resolveFlowTimeoutPolicy(
      registered,
      flowTimeoutSeconds,
      options.timeoutPolicy,
    );
    const initialAttributeWrites = appendInitialWorkQueuePermissions(
      registered.actions,
      (options.attributes ?? []).map((initial) => mapInitialAttributeWrite(registered, initial)),
    );
    const request = StartFlowRequest.create({
      flowId: requireName(flowId),
      flowType: registered.name,
      flowTimeoutSeconds,
      flowTimeoutPolicy,
      requestId: options.requestId ?? crypto.randomUUID(),
      flowStartOptions: {
        idReusePolicy: mapIdReusePolicy(options.idReusePolicy),
        flowStartDelaySeconds: seconds(options.startDelayMs),
        retryPolicy: mapFlowRetryPolicy(options.retryPolicy),
        attributes: initialAttributeWrites,
        flowConfigOverride: {
          ...mapFlowConfig(options.configOverride),
          workerTarget: { isPullMode: true, taskQueue },
        },
        flowAlreadyStartedOptions: {
          ignoreAlreadyStartedError: options.ignoreAlreadyStarted ?? false,
        },
        timeoutHandlerOptions: mapFlowTimeoutHandlerOptions(
          registered,
          flowTimeoutSeconds,
          flowTimeoutPolicy,
          options.timeoutHandlerOptions,
        ),
      },
    });
    if (registered.startStep === undefined) {
      if (input !== undefined) {
        throw new TypeError("Flow without a start Step requires undefined input");
      }
    } else {
      request.startStepType = registered.startStep.name;
      request.stepInput = encodeValue(codecOrJson(registered.startStep.step.inputCodec), input);
      request.stepOptions = mapStepOptions(
        registered.startStep.step.getStepOptions?.(),
        registered.startStep.step.waitFor === undefined,
        registered,
        registeredStepLockSnapshot(registered, registered.startStep),
      );
    }
    await this.requireHardDeleteAttributeWriteSupport(initialAttributeWrites);
    if (taskQueue !== "") {
      requireNamedTaskQueueSupport(await this.negotiateServerProtocol(), taskQueue, "startFlow");
    }
    const payloadFlow = { flowId: request.flowId, flowType: registered.name };
    const batch = this.payloadEncryption.createSealBatch();
    batch.sealValue(payloadFlow, request.stepInput, (sealed) => {
      request.stepInput = sealed;
    });
    if (request.flowStartOptions !== undefined) {
      batch.sealAttributeWrites(
        payloadFlow,
        request.flowStartOptions.attributes,
        (key) => isPlaintextAttributeKey(registered.persistence, key),
      );
    }
    await batch.run();
    return (await this.unary<StartFlowResponse>(
      { operation: "startFlow", flowId, requirement: "none" },
      (callback) => this.service.startFlow(request, callback),
    ))
      .runId;
  }

  private async requireHardDeleteAttributeWriteSupport(
    writes: readonly AttributeWrite[],
  ): Promise<void> {
    if (!writes.some((write) => write.isHardDeleteOnNull)) {
      return;
    }
    requireHardDeleteAttributeWriteSupport(await this.negotiateServerProtocol(), writes);
  }

  private async negotiateServerProtocol(): Promise<number> {
    return negotiateServerProtocol(await this.sharedServerInfo(), sdkVersion);
  }

  private async negotiateServerProtocolWithinBudget(
    requestBudget: ClientRequestBudget,
    operation: string,
    flowId: string,
  ): Promise<number> {
    const remainingMs = requestBudget.remainingMs(operation, flowId);
    if (remainingMs === undefined) return this.negotiateServerProtocol();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const serverInfo = await Promise.race([
        this.sharedServerInfo(),
        new Promise<never>((_resolve, reject) => {
          // Re-arms in steps because Node fires longer setTimeout delays immediately.
          const expireAtBudget = (): void => {
            try {
              const leftMs = requestBudget.remainingMs(operation, flowId) ?? remainingMs;
              timer = setTimeout(expireAtBudget, Math.min(leftMs, 2_147_483_647));
            } catch (failure) {
              reject(failure);
            }
          };
          expireAtBudget();
        }),
      ]);
      return negotiateServerProtocol(serverInfo, sdkVersion);
    } finally {
      clearTimeout(timer);
    }
  }

  private sharedServerInfo(): Promise<ServerInfo> {
    if (this.serverInfoRequest === undefined) {
      const request = this.getServerInfo();
      this.serverInfoRequest = request;
      // Transient failures are not cached; the next call asks the Server again.
      request.catch(() => {
        if (this.serverInfoRequest === request) this.serverInfoRequest = undefined;
      });
    }
    return this.serverInfoRequest;
  }

  private async unary<Response>(
    target: Parameters<typeof unary>[0],
    invoke: (callback: (error: ServiceError | null, response: Response) => void) => unknown,
  ): Promise<Response> {
    await this.negotiateServerProtocol();
    return unary(target, invoke, this.payloadEncryption);
  }

  private getServerInfo(): Promise<ServerInfo> {
    return unary<ServerInfo>(
      { operation: "getServerInfo", requirement: "none" },
      (callback) => this.service.getServerInfo({}, callback),
    );
  }

  /**
   * Invokes an RPC with typed input and output.
   * A non-transactional RPC without Attribute locks starts from a read snapshot. A retained
   * terminal execution can serve it when the handler returns no durable effects. Locks,
   * transactional execution, returned effects, or server policy can require an active execution.
   * The call waits for handler completion and application of its durable effects before returning output.
   * Lock acquisition is nonblocking; retry a lock conflict only when the operation is safe to repeat.
   * Each call sends a new request ID. To retry one logical call idempotently, use
   * invokeRPCWithOptions with a stable {@link RPCInvokeOptions.requestId}.
   *
   * Pass `runId` to invoke the RPC on one exact run instead of the active or latest run, such as a
   * child run whose run ID the caller recorded. A query-only RPC, one without locks,
   * transactional execution, or durable effects, can read a closed run that Dex still retains. An
   * RPC that needs an active execution rejects with {@link FlowNotActiveOrNotFoundError} when that
   * run is closed; it never runs on a newer run of the same Flow ID. A run that does not exist,
   * belongs to another Flow ID, or is being deleted rejects with the same error. Request IDs are
   * recorded per run, so a retry with the same request ID and run ID deduplicates against that run
   * only. A `runId` that is not a run ID in its canonical 36-character form rejects with a
   * {@link DexServiceError} whose code is `INVALID_ARGUMENT`. Every invokeRPC and
   * invokeRPCWithOptions overload takes `runId` the same way.
   * @example
   * ```ts
   * try {
   *   const output = await client.invokeRPC(orders.describeOrder, "order-42");
   *   console.log(output);
   * } catch (error) {
   *   if (error instanceof FlowNotActiveOrNotFoundError) {
   *     console.log("Flow is missing or unavailable for this RPC");
   *   } else {
   *     throw error;
   *   }
   * }
   * ```
   * @throws {@link RpcLockConflictError} when the requested locks are held.
   * @throws {@link BlobMessageTooLargeError} when one output blob alone exceeds a gRPC message size limit.
   * @throws {@link WorkerInvocationError} when Worker dispatch or application execution fails.
   * @throws {@link FlowNotActiveOrNotFoundError} when the target is missing or this RPC requires an active Flow.
   * @throws {@link FlowClosingError} when the Flow is closing and rejects the operation.
   * @throws {@link DexServiceError} for other transport or service failures.
   * @throws {@link FlowDefinitionError} when the method is not registered.
   * @throws {@link ValueMappingError} when input encoding or output decoding fails.
   * @typeParam Input - RPC input type.
   * @typeParam Output - RPC output type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param input - Typed handler input.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * With it, the RPC never runs on a newer run of the same Flow ID.
   * @returns The decoded RPCResult output.
   */
  public invokeRPC<Input, Output>(
    rpcMethod: (
      context: Context,
      input: Input,
    ) => RPCResult<Output> | Promise<RPCResult<Output>>,
    flowId: string,
    input: Input,
    runId?: string,
  ): Promise<Output>;

  /**
   * Invokes an input-free RPC with typed output.
   * A retained terminal execution can serve a query-only RPC. Other execution paths can require
   * an active execution.
   * See the typed-input invokeRPC overload for completion semantics and error handling.
   * @throws {@link RpcLockConflictError} when the requested locks are held.
   * @throws {@link BlobMessageTooLargeError} when one output blob alone exceeds a gRPC message size limit.
   * @throws {@link WorkerInvocationError} when Worker dispatch or application execution fails.
   * @throws {@link FlowNotActiveOrNotFoundError} when missing or unable to use a closed execution.
   * @throws {@link DexServiceError} for other service or transport failures.
   * @typeParam Output - RPC output type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns The decoded RPCResult output.
   */
  public invokeRPC<Output>(
    rpcMethod: (context: Context) => RPCResult<Output> | Promise<RPCResult<Output>>,
    flowId: string,
    runId?: string,
  ): Promise<Output>;

  /**
   * Invokes a typed-input RPC that returns no output.
   * A retained terminal execution can serve a query-only RPC. Other execution paths can require
   * an active execution.
   * See the typed-input invokeRPC overload for completion semantics and error handling.
   * @throws {@link RpcLockConflictError} when the requested locks are held.
   * @throws {@link WorkerInvocationError} when Worker dispatch or application execution fails.
   * @throws {@link FlowNotActiveOrNotFoundError} when missing or unable to use a closed execution.
   * @throws {@link DexServiceError} for other service or transport failures.
   * @typeParam Input - RPC input type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param input - Typed handler input.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns A promise resolved after successful handler completion.
   */
  public invokeRPC<Input>(
    rpcMethod: (context: Context, input: Input) => void | Promise<void>,
    flowId: string,
    input: Input,
    runId?: string,
  ): Promise<void>;

  /**
   * Invokes an input-free, output-free RPC.
   * A retained terminal execution can serve a query-only RPC. Other execution paths can require
   * an active execution.
   * See the typed-input invokeRPC overload for completion semantics and error handling.
   * @throws {@link RpcLockConflictError} when the requested locks are held.
   * @throws {@link BlobMessageTooLargeError} when one output blob alone exceeds a gRPC message size limit.
   * @throws {@link WorkerInvocationError} when Worker dispatch or application execution fails.
   * @throws {@link FlowNotActiveOrNotFoundError} when missing or unable to use a closed execution.
   * @throws {@link DexServiceError} for other service or transport failures.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns A promise resolved after successful handler completion.
   */
  public invokeRPC(
    rpcMethod: (context: Context) => void | Promise<void>,
    flowId: string,
    runId?: string,
  ): Promise<void>;

  /**
   * Dispatches a registered RPC using its decorator codecs and locks.
   * @param rpcMethod - Bound registered RPC method.
   * @param flowId - Non-empty target Flow ID.
   * @param inputOrRunId - Typed input, or run ID for an input-free RPC.
   * @param runId - Exact run for an input-bearing RPC; the server resolves the current execution
   * when omitted.
   * @returns Decoded output, or `undefined` for an output-free RPC.
   * @throws {@link RpcLockConflictError} when locks cannot be acquired.
   * @throws {@link WorkerInvocationError} when the application handler fails.
   * @throws {@link FlowNotActiveOrNotFoundError} when the Flow is missing or the selected path
   * cannot use its closed execution.
   */
  public async invokeRPC(
    rpcMethod: Function,
    flowId: string,
    inputOrRunId?: unknown,
    runId = "",
  ): Promise<unknown> {
    const rpc = registeredRPC(this.registry, rpcMethod);
    return this.doInvokeRPC(
      rpcMethod,
      flowId,
      rpc.hasInput ? inputOrRunId : undefined,
      {},
      rpc.hasInput ? runId : (inputOrRunId as string | undefined) ?? "",
    );
  }

  /**
   * Invokes an input-bearing RPC with call-time options: map-instance selections and a request ID.
   * See the typed-input invokeRPC overload for how `runId` targets one exact run.
   * @typeParam Input - RPC input type.
   * @typeParam Output - RPC output type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param input - Typed handler input.
   * @param options - Runtime AttributeMap locks, exact map-instance loads, and an optional request ID
   * that makes a repeated call idempotent; see {@link RPCInvokeOptions.requestId}.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns The decoded RPCResult output.
   */
  public invokeRPCWithOptions<Input, Output>(
    rpcMethod: (
      context: Context,
      input: Input,
    ) => RPCResult<Output> | Promise<RPCResult<Output>>,
    flowId: string,
    input: Input,
    options: RPCInvokeOptions,
    runId?: string,
  ): Promise<Output>;

  /**
   * Invokes an input-free RPC with call-time options: map-instance selections and a request ID.
   * @typeParam Output - RPC output type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param options - Runtime AttributeMap locks, exact map-instance loads, and an optional request ID
   * that makes a repeated call idempotent; see {@link RPCInvokeOptions.requestId}.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns The decoded RPCResult output.
   */
  public invokeRPCWithOptions<Output>(
    rpcMethod: (context: Context) => RPCResult<Output> | Promise<RPCResult<Output>>,
    flowId: string,
    options: RPCInvokeOptions,
    runId?: string,
  ): Promise<Output>;

  /**
   * Invokes an input-bearing, output-free RPC with call-time options: map-instance selections and a request ID.
   * @typeParam Input - RPC input type.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param input - Typed handler input.
   * @param options - Runtime AttributeMap locks, exact map-instance loads, and an optional request ID
   * that makes a repeated call idempotent; see {@link RPCInvokeOptions.requestId}.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns A promise resolved after successful handler completion.
   */
  public invokeRPCWithOptions<Input>(
    rpcMethod: (context: Context, input: Input) => void | Promise<void>,
    flowId: string,
    input: Input,
    options: RPCInvokeOptions,
    runId?: string,
  ): Promise<void>;

  /**
   * Invokes an input-free, output-free RPC with call-time options: map-instance selections and a request ID.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param options - Runtime AttributeMap locks, exact map-instance loads, and an optional request ID
   * that makes a repeated call idempotent; see {@link RPCInvokeOptions.requestId}.
   * @param runId - Optional exact run; the server resolves the current execution when omitted.
   * @returns A promise resolved after successful handler completion.
   */
  public invokeRPCWithOptions(
    rpcMethod: (context: Context) => void | Promise<void>,
    flowId: string,
    options: RPCInvokeOptions,
    runId?: string,
  ): Promise<void>;

  /**
   * Implements RPC invocation with call-time map-instance selections and an optional request ID.
   * @param rpcMethod - Bound method of the registered Flow, declared with the `rpc` decorator or `declareRPCMethod`.
   * @param flowId - Non-empty target Flow ID.
   * @param inputOrOptions - Typed input for an input-bearing RPC, or options for an input-free RPC.
   * @param optionsOrRunId - Runtime options for an input-bearing RPC, or an optional run ID for an input-free RPC.
   * @param runId - Optional exact run for an input-bearing RPC.
   * @returns The decoded RPC output, or `undefined` after an output-free RPC completes.
   */
  public async invokeRPCWithOptions(
    rpcMethod: Function,
    flowId: string,
    inputOrOptions: unknown,
    optionsOrRunId?: RPCInvokeOptions | string,
    runId = "",
  ): Promise<unknown> {
    const rpc = registeredRPC(this.registry, rpcMethod);
    if (rpc.hasInput) {
      return this.doInvokeRPC(
        rpcMethod,
        flowId,
        inputOrOptions,
        optionsOrRunId as RPCInvokeOptions,
        runId,
      );
    }
    return this.doInvokeRPC(
      rpcMethod,
      flowId,
      undefined,
      inputOrOptions as RPCInvokeOptions,
      (optionsOrRunId as string | undefined) ?? "",
    );
  }

  private async doInvokeRPC(
    rpcMethod: Function,
    flowId: string,
    input: unknown,
    invokeOptions: RPCInvokeOptions,
    runId: string,
  ): Promise<unknown> {
    const rpc = registeredRPC(this.registry, rpcMethod);
    const flow = registeredRPCFlow(this.registry, rpcMethod);
    const invocationLocks = (invokeOptions.lockAttributeMapInstances ?? []).map((lock) => {
      if (!(lock.attribute instanceof AttributeMap) || lock.instance === undefined) {
        throw new FlowDefinitionError(
          "RPCInvokeOptions lock must target an AttributeMap instance",
        );
      }
      requireRPCInvokeDefinition(flow, lock.attribute, "AttributeMap");
      return physicalName(lock.attribute.name, lock.instance);
    });
    const invocationAttributeMapLoads = (invokeOptions.loadAttributeMapInstances ?? []).map(
      (load) => {
        requireRPCInvokeDefinition(flow, load.attributeMap, "AttributeMap");
        return physicalName(load.attributeMap.name, load.instance);
      },
    );
    const invocationChannelMapLoads = (invokeOptions.loadChannelMapInstances ?? []).map(
      (load) => {
        requireRPCInvokeDefinition(flow, load.channelMap, "ChannelMap");
        return physicalName(load.channelMap.name, load.instance);
      },
    );
    const payloadFlow = { flowId, flowType: flow.name };
    // An input-free RPC sends null, like the other SDK Clients; some Workers reject an unset input.
    const encodedInput = await this.payloadEncryption.sealValue(
      payloadFlow,
      rpc.hasInput
        ? encodeValue(codecOrJson(rpc.options.inputCodec), input)
        : encodeValue(codecOrJson<null>(), null),
    );
    const response = await this.unary<InvokeRPCResponse>(
      { operation: "invokeRPC", flowId, requirement: "active" },
      (callback) =>
      this.service.invokeRpc(
        {
          flowId: requireName(flowId),
          runId,
          rpcName: rpc.name,
          input: encodedInput,
          timeoutSeconds: seconds(rpc.options.timeoutMs),
          lockWaitMillis: rpc.options.lockWaitMs,
          lockAttributeKeys: uniqueSorted([
            ...(registeredRPCLockAttributes(flow, rpc) ?? []).map((lock) =>
              physicalName(lock.attribute.name, lock.instance),
            ),
            ...invocationLocks,
          ]),
          requestId: invokeOptions.requestId ?? crypto.randomUUID(),
          isTransactional: rpc.options.isTransactional ?? false,
          loadAttributeMapInstances: uniqueSorted([
            ...(rpc.options.loadAttributeMaps ?? []).map((attributeMap) =>
              `${attributeMap.name}/`),
            ...(rpc.options.loadAttributeMapInstances ?? []).map((load) =>
              physicalName(load.attributeMap.name, load.instance)),
            ...invocationAttributeMapLoads,
          ]),
          loadChannelNames: (rpc.options.loadChannels ?? [])
            .map((channel) => channel.name)
            .sort(),
          loadChannelMapInstances: uniqueSorted([
            ...(rpc.options.loadChannelMaps ?? []).map((channelMap) =>
              `${channelMap.name}/`),
            ...(rpc.options.loadChannelMapInstances ?? []).map((load) =>
              physicalName(load.channelMap.name, load.instance)),
            ...invocationChannelMapLoads,
          ]),
        },
        callback,
      ),
    );
    if (rpc.options.outputCodec === undefined && response.output?.kind === undefined) {
      return undefined;
    }
    return decodeValue(
      codecOrJson(rpc.options.outputCodec),
      await this.openValue(payloadFlow, await this.hydrator.hydrate(flowId, response.output)),
    );
  }

  /**
   * With a codec, rejects an Attribute whose stored value would be ciphertext the Server cannot compare.
   * @throws {TypeError} When the definition is not registered, or is neither indexed nor Plaintext
   * and its value kind is encrypted.
   */
  private requireComparableAttribute(attribute: Attribute<unknown> | AttributeMap<unknown>): void {
    if (!this.payloadEncryption.hasCodec) {
      return;
    }
    try {
      registeredAttributeFlow(this.registry, attribute);
    } catch (failure) {
      throw new TypeError(
        `waitForAttributeMatch with a payloadCodec requires Attribute ${attribute.name} to be registered `
          + "so the Client can tell whether its value is encrypted",
        { cause: failure },
      );
    }
    if (this.payloadEncryption.encryptsAttributeDefinition(attribute)) {
      throw new TypeError(
        `waitForAttributeMatch cannot compare Attribute ${attribute.name} because its value is encrypted; `
          + "index the Attribute or declare it with plaintext()",
      );
    }
  }

  /** @returns A stop, time travel, or clone reason in the `dex-encoded:` format when it applies. */
  private async sealReason(flow: PayloadFlowReference, reason: string): Promise<string> {
    let sealed = reason;
    const batch = this.payloadEncryption.createSealBatch();
    batch.sealText(flow, reason, this.payloadEncryption.settings.encryptErrorText, (text) => {
      sealed = text;
    });
    await batch.run();
    return sealed;
  }

  /**
   * Decrypts one hydrated Value when it is an envelope.
   * @returns The plaintext Value, or `value` unchanged.
   */
  private async openValue(flow: PayloadFlowReference, value: ProtoValue): Promise<ProtoValue> {
    let opened = value;
    const batch = this.payloadEncryption.createOpenBatch();
    batch.openValue(flow, value, (result) => {
      opened = result;
    });
    await batch.run();
    return opened;
  }

  /**
   * Appends one typed best-effort Stream message with source metadata.
   * @typeParam T - Stream message type.
   * @param flowId - Logical Flow instance ID; the Flow need not exist or be active.
   * @param stream - Stream registered in exactly one Flow schema.
   * @param source - Non-empty source metadata. Repeated values and `#` are allowed.
   * @param value - Typed message to append.
   */
  public async writeStream<T>(
    flowId: string,
    stream: Stream<T>,
    source: string,
    value: T,
  ): Promise<void> {
    if (source.length === 0) {
      throw new TypeError("Stream source is required");
    }
    const flow = registeredStream(this.registry, stream as Stream<unknown>);
    const encoded = await this.payloadEncryption.sealValue(
      { flowId, flowType: flow.name },
      encodeValue(stream.codec, value),
    );
    await this.unary<Empty>(
      { operation: "writeStream", flowId, requirement: "none" },
      (callback) => this.service.writeStream({
        flowId: requireName(flowId),
        flowType: flow.name,
        streamName: stream.name,
        streamCapacityBytes: BigInt(stream.streamCapacityBytes),
        value: encoded,
        source,
      }, callback),
    );
  }

  /**
   * Returns the next retained Stream message after an opaque resume token.
   * @typeParam T - Stream message type.
   * @param flowId - Logical Flow instance ID used as the Stream instance key.
   * @param stream - Stream registered in exactly one Flow schema.
   * @param resumeToken - Previous message token, or empty to start at the retained head.
   * @param timeoutMs - Optional server-side long-poll duration in milliseconds.
   * @returns Decoded value and resumable metadata for one retained message.
   */
  public async readStream<T>(
    flowId: string,
    stream: Stream<T>,
    resumeToken = "",
    timeoutMs?: number,
  ): Promise<StreamMessage<T>> {
    const flow = registeredStream(this.registry, stream as Stream<unknown>);
    const response = await this.unary<ReadStreamResponse>(
      { operation: "readStream", flowId, requirement: "none" },
      (callback) => this.service.readStream({
        flowId: requireName(flowId),
        flowType: flow.name,
        streamName: stream.name,
        resumeToken,
        waitTimeSeconds: seconds(timeoutMs),
      }, callback),
    );
    const message = response.message;
    if (message?.value === undefined || message.createdTime === undefined || message.resumeToken === "") {
      throw new TypeError("Dex returned an incomplete Stream message");
    }
    return {
      value: decodeValue(stream.codec, await this.openValue({ flowId, flowType: flow.name }, message.value)),
      resumeToken: message.resumeToken,
      createdTime: message.createdTime,
      source: message.source,
    };
  }

  /**
   * Returns one newest-first page of retained Stream messages without waiting for writes.
   *
   * An empty token starts at the retained tail. Pass `nextPageToken` unchanged to read the next,
   * older page. Stream trimming may remove messages between pages.
   *
   * @typeParam T - Stream message type.
   * @param flowId - Logical Flow instance ID used as the Stream instance key.
   * @param stream - Stream registered in exactly one Flow schema.
   * @param pageSize - Positive maximum count within the server-configured limit.
   * @param beforePageToken - Opaque token from the preceding page, or empty for the first page.
   * @returns Decoded messages in newest-first order and the next-page token.
   */
  public async listStreamMessages<T>(
    flowId: string,
    stream: Stream<T>,
    pageSize: number,
    beforePageToken = "",
  ): Promise<StreamMessagesPage<T>> {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 2_147_483_647) {
      throw new RangeError("Stream page size must be a positive 32-bit integer");
    }
    const flow = registeredStream(this.registry, stream as Stream<unknown>);
    const response = await this.unary<ListStreamMessagesResponse>(
      { operation: "listStreamMessages", flowId, requirement: "none" },
      (callback) => this.service.listStreamMessages({
        flowId: requireName(flowId),
        flowType: flow.name,
        streamName: stream.name,
        pageSize,
        beforePageToken,
      }, callback),
    );
    const payloadFlow = { flowId, flowType: flow.name };
    const openedValues = new Map<number, ProtoValue>();
    const batch = this.payloadEncryption.createOpenBatch();
    response.messages.forEach((message, index) => {
      batch.openValue(payloadFlow, message.value, (opened) => openedValues.set(index, opened));
    });
    await batch.run();
    return {
      messages: response.messages.map((message, index) => {
        if (message.value === undefined || message.createdTime === undefined || message.resumeToken === "") {
          throw new TypeError("Dex returned an incomplete Stream message");
        }
        return {
          value: decodeValue(stream.codec, openedValues.get(index) ?? message.value),
          resumeToken: message.resumeToken,
          createdTime: message.createdTime,
          source: message.source,
        };
      }),
      nextPageToken: response.nextPageToken,
    };
  }

  /**
   * Long-polls until a Flow closes and returns every output-bearing completion.
   * Failed, canceled, and terminated Flows return a FlowResult too; inspect its status and error fields.
   * A long-poll timeout does not stop the Flow; call again to continue waiting.
   *
   * Without `runId`, it waits for the latest run. Pass `runId` to wait for one exact run, such as
   * a child run whose run ID the caller recorded. When that run has already closed, the call
   * returns its result at once, even when a newer run of the same Flow ID is running.
   *
   * Changed in 1.45.17: accepts `runId` to wait for one exact run.
   * @example
   * ```ts
   * const childRunId = await client.startFlow(shipments, "shipment-42", input);
   * const result = await client.waitForFlow("shipment-42", 30_000, childRunId);
   * console.log(result.status);
   * ```
   * @param flowId - Non-empty existing Flow ID.
   * @param timeoutMs - Optional server-side long-poll duration in milliseconds. Pass `undefined` to
   * use the server default together with `runId`.
   * @param runId - Optional exact run, such as one `startFlow` returned. Empty or omitted waits for
   * the latest run.
   * @returns The closed Flow's status, error fields, and immutable Step completions in server collection order.
   * @throws {@link FlowNotFoundError} when no retained target exists. With `runId`, also when that
   * run does not exist, belongs to another Flow ID, or is being deleted after its retention period.
   * @throws {@link LongPollTimeoutError} when the Flow remains open at timeout.
   * @throws {@link ValueMappingError} when Dex returns malformed blob-backed output.
   * @throws {@link BlobMessageTooLargeError} when one output blob alone exceeds a gRPC message size limit.
   * @throws {@link DexServiceError} with code `INVALID_ARGUMENT` when `runId` is not a run ID in its
   * canonical 36-character form, and for other service or transport failures.
   */
  public async waitForFlow(
    flowId: string,
    timeoutMs?: number,
    runId = "",
  ): Promise<FlowResult> {
    const response = await this.unary<ProtoFlowResult>(
      { operation: "waitForFlow", flowId, requirement: "existing" },
      (callback) =>
        this.service.waitForFlow(
          {
            flowId: requireName(flowId),
            runId,
            needsResults: true,
            waitTimeSeconds: seconds(timeoutMs),
          },
          callback,
        ),
    );
    const values = await this.hydrator.hydrateAll(
      flowId,
      response.results.map((result) => result.completedStepOutput),
    );
    const payloadFlow = { flowId, flowType: undefined };
    const opened = { ...response };
    const batch = this.payloadEncryption.createOpenBatch();
    values.forEach((value, index) => {
      batch.openValue(payloadFlow, value, (plaintext) => {
        values[index] = plaintext;
      });
    });
    batch.openText(payloadFlow, response.errorMessage, (text) => {
      opened.errorMessage = text;
    });
    await batch.run();
    return createFlowResultFromProto(opened, values);
  }

  /**
   * Requests cancellation, termination, failure, or completion of an active Flow.
   * The promise resolves after acceptance and does not await terminal status.
   * Omitted type requests cooperative cancellation. TERMINATE closes immediately; FAIL records failure.
   * GRACEFUL_COMPLETE and FORCE_COMPLETE complete the Flow with `options.output` as a result, like
   * the graceful and force complete Step decisions; see {@link StopType}.
   * A handler must observe cancellationSignal; stopping cannot undo an external side effect.
   * Use waitForFlow to observe the terminal result after acceptance.
   *
   * `options.runId` stops one exact run instead of the active run. Such a stop never affects a
   * newer run of the same Flow ID; see {@link StopFlowOptions.runId}.
   *
   * Changed in 1.45.6: accepts `StopType.GRACEFUL_COMPLETE`, `StopType.FORCE_COMPLETE`, and
   * `StopFlowOptions.output`.
   *
   * Changed in 1.45.17: sends `StopFlowOptions.runId`.
   * @example
   * ```ts
   * await client.stopFlow("order-42", { type: StopType.CANCEL, reason: "Order withdrawn" });
   * const result = await client.waitForFlow("order-42");
   * ```
   * @throws `TypeError` when `options.output` is set for a stop type that does not complete the
   * Flow; the Client sends no request.
   * @throws {@link ValueMappingError} when `options.output` cannot be encoded.
   * @throws {@link FlowNotActiveOrNotFoundError} when the Flow is closed or missing. With
   * `options.runId`, also when that run has closed, does not exist, or belongs to another Flow ID.
   * @throws {@link DexServiceError} with code `INVALID_ARGUMENT` when `options.runId` is not a run
   * ID in its canonical 36-character form, and for other service or transport failures.
   * @param flowId - Non-empty active Flow ID.
   * @param options - Stop mode, optional recorded reason, optional output, and optional exact run.
   */
  public async stopFlow(flowId: string, options: StopFlowOptions = {}): Promise<void> {
    const request = mapStopFlowRequest(flowId, options);
    const payloadFlow = { flowId, flowType: undefined };
    const batch = this.payloadEncryption.createSealBatch();
    batch.sealValue(payloadFlow, request.output, (sealed) => {
      request.output = sealed;
    });
    batch.sealText(payloadFlow, request.reason, this.payloadEncryption.settings.encryptErrorText, (sealed) => {
      request.reason = sealed;
    });
    await batch.run();
    await this.unary<Empty>(
      { operation: "stopFlow", flowId, requirement: "active" },
      (callback) => this.service.stopFlow(request, callback),
    );
  }

  /**
   * Returns summary metadata for the current or latest Flow run, or for one exact run.
   *
   * Without `runId`, it reads the current run, or the latest run when none is open.
   *
   * Pass `runId` when the caller tracks one run, such as a parent that started a child Flow under
   * a business Flow ID and recorded the run ID that `startFlow` returned. The result then
   * describes that run even when a newer run of the same Flow ID exists, so the caller does not
   * need to check that the latest run is still the tracked one. A closed run returns its final
   * status.
   *
   * Changed in 1.45.17: accepts `runId` to read one exact run.
   * @example
   * ```ts
   * try {
   *   const info = await client.describeFlow("shipment-42", claimedRunId);
   *   if (info.status === "running") {
   *     await waitForShipment();
   *   }
   * } catch (error) {
   *   if (error instanceof FlowNotFoundError) {
   *     await recordShipmentUnavailable();
   *   } else {
   *     throw error;
   *   }
   * }
   * ```
   * @param flowId - Non-empty existing Flow ID.
   * @param runId - Optional exact run, such as one `startFlow` returned. Empty or omitted reads the
   * current or latest run.
   * @returns Flow ID, run ID, type, status, and UTC start time. With `runId`, the returned run ID
   * equals it.
   * @throws {@link FlowNotFoundError} when the Flow does not exist. With `runId`, also when that run
   * does not exist, belongs to another Flow ID, or is being deleted after its retention period;
   * treat it as "the tracked run is gone".
   * @throws {@link DexServiceError} with code `INVALID_ARGUMENT` when `runId` is not a run ID in its
   * canonical 36-character form, and for other service or transport failures.
   */
  public async describeFlow(flowId: string, runId = ""): Promise<FlowInfo> {
    const response = await this.unary<GetFlowSummaryResponse>(
      { operation: "describeFlow", flowId, requirement: "existing" },
      (callback) => this.service.getFlowSummary({ flowId: requireName(flowId), runId }, callback),
    );
    if (response.flowRunId === undefined || response.startTime === undefined) {
      throw new TypeError(`Dex returned an incomplete summary for Flow ${flowId}`);
    }
    return {
      flowId: response.flowRunId.flowId,
      runId: response.flowRunId.runId,
      flowType: response.flowType,
      status: mapFlowStatus(response.flowStatus),
      startedAt: response.startTime,
    };
  }

  /**
   * Reads the open Step executions of the current or latest Flow run and their latest failures.
   *
   * Use `getFlowState` when a Flow is still running and you need to know why. It tells a healthy
   * Flow apart from a Flow whose active Step keeps failing and retrying. Each
   * {@link ActiveStepExecution} reports its Step type, execution number, and phase. While a
   * WaitFor or Execute call is open, `invocation` reports its attempt and whether it is pending,
   * running, or in retry backoff. `lastFailure` reports the latest failed attempt of that call:
   * its attempt number, error type, message, and stack trace. A Step that has not failed has no
   * `lastFailure`.
   *
   * The call reads committed server state once and does not wait. No Worker runs. Poll it, for
   * example in a test harness, to wait for a Step to start failing. Use `waitForFlow` or
   * `waitForStepCompletion` to wait for completion instead. A closed run stays readable until Dex
   * purges it and reports no open Step executions.
   *
   * The result also reports the Flow's task queue in `taskQueue`. The empty string means the
   * default task queue.
   *
   * @example
   * ```ts
   * const state = await client.getFlowState("order-42");
   * for (const step of state.activeStepExecutions) {
   *   const failure = step.lastFailure;
   *   if (failure === undefined) {
   *     console.log(`${step.stepExecutionId} is ${step.invocation?.phase ?? step.phase}`);
   *     continue;
   *   }
   *   console.log(
   *     `${step.stepExecutionId} attempt ${failure.attempt} failed with ` +
   *       `${failure.errorType}: ${failure.detail}; ` +
   *       `next attempt ${step.invocation?.attempt} at ${step.invocation?.backoffFiresAt?.toISOString()}`,
   *   );
   * }
   * ```
   * @param flowId - Non-empty existing Flow ID.
   * @returns The open Step executions and the task queue of the current run, or of the latest run
   * when no run is open.
   * @throws {@link TypeError} before any request when `flowId` is empty, or when Dex returns a
   * malformed Step execution ID.
   * @throws {@link FlowNotFoundError} when the Flow does not exist.
   * @throws {@link DexServiceError} for other service or transport failures.
   * @since 1.45.1
   * Changed in 1.45.3: also returns the Flow's task queue in `taskQueue`.
   */
  public async getFlowState(flowId: string): Promise<FlowState> {
    const response = await this.unary<GetFlowStateResponse>(
      { operation: "getFlowState", flowId, requirement: "existing" },
      (callback) => this.service.getFlowState({ flowId: requireName(flowId), runId: "" }, callback),
    );
    const payloadFlow = { flowId, flowType: undefined };
    const batch = this.payloadEncryption.createOpenBatch();
    for (const step of response.activeStepExecutions) {
      const details = step.lastFailureInfo?.details;
      if (details === undefined) {
        continue;
      }
      batch.openText(payloadFlow, details.detail, (text) => {
        details.detail = text;
      });
      batch.openText(payloadFlow, details.originalWorkerErrorDetail, (text) => {
        details.originalWorkerErrorDetail = text;
      });
      batch.openText(payloadFlow, details.originalWorkerErrorStackTrace, (text) => {
        details.originalWorkerErrorStackTrace = text;
      });
    }
    await batch.run();
    return {
      activeStepExecutions: response.activeStepExecutions.map(
        (step) => mapActiveStepExecution(flowId, step),
      ),
      taskQueue: response.flowConfig?.workerTarget?.taskQueue ?? "",
    };
  }

  /**
   * Reads committed Attribute and AttributeMap instance values from the current or latest Flow run.
   *
   * Use `getAttributes` to read Flow state from outside the Flow without defining an RPC. Pass one
   * read per value: a singleton {@link Attribute}, or an AttributeMap instance selected with
   * {@link AttributeMap.instance}. The returned Promise resolves to a tuple with one element per
   * read, in read order. Each element has the read's value type, or `undefined` when that Attribute
   * or AttributeMap instance is not set. Writing `null` or `undefined` deletes an Attribute, so it
   * then reads as `undefined`. A stored value that its codec decodes to `null` stays `null`. Falsy
   * values such as `""`, `0n`, and `false` are set values.
   *
   * The Client sends all keys in one FlowService request, so every value comes from the same
   * committed state. No Worker runs. The read targets the current run, or the latest run when no
   * run is open. A closed run stays readable until Dex purges it. The call sees only committed
   * state. It does not see writes staged by an RPC or Step that is still running, unlike an
   * Attribute read inside an RPC handler.
   *
   * Hard-delete Attributes from {@link Attribute.hardDeleteOnNull} are supported; Dex returns their
   * current stored values. The Client hydrates large values through LoadBlobs and its BlobCache,
   * then decodes every value with its definition's codec. The Promise resolves only after every
   * value decodes. On any error it rejects and returns no values.
   *
   * Every definition must be registered by some Flow in this Client's Registry. Registered means
   * the exact definition object returned by that Flow's `getPersistenceSchema`. A different object
   * with the same name, such as one with another codec or one created by calling
   * `hardDeleteOnNull()` again, is rejected. The definition need not belong to the target Flow's
   * type; Dex reads the key by name. A same-named Attribute with another value type in the target
   * Flow fails to decode.
   *
   * The reads parameter requires at least one read at compile time. A plain array can be empty, so
   * spreading it alone does not compile. Pass its first read separately, as in
   * `client.getAttributes(flowId, first, ...rest)`. The result then has one element for `first`,
   * followed by one element per read in `rest`.
   *
   * @example
   * ```ts
   * type Note = { readonly text: string };
   * const orderStatus = new Attribute("order-status", stringCodec);
   * const notes = new AttributeMap("notes", jsonCodec<Note>());
   * // Register orderStatus and notes in a Flow's getPersistenceSchema.
   *
   * try {
   *   const [status, note] = await client.getAttributes(
   *     "order-42",
   *     orderStatus,
   *     notes.instance("n1"),
   *   );
   *   console.log(status ?? "new", note?.text ?? "no note yet");
   * } catch (error) {
   *   if (error instanceof FlowNotFoundError) {
   *     console.log(`order ${error.flowId} does not exist`);
   *   } else {
   *     throw error;
   *   }
   * }
   * ```
   * @typeParam Reads - Tuple of reads. TypeScript infers it from the arguments, and the result
   * tuple maps each read to its value type or `undefined`.
   * @param flowId - Non-empty Flow ID.
   * @param reads - At least one Attribute or AttributeMap instance selection. Two reads of the same
   * Attribute or AttributeMap instance are rejected.
   * @returns A tuple with one decoded value or `undefined` per read, in read order.
   * @throws {@link TypeError} before any request when `flowId` is empty, no read is passed, a read
   * is not an Attribute or AttributeMap instance selection, or two reads select the same value.
   * @throws {@link FlowDefinitionError} before any request when a definition is not registered by a
   * Flow in the Client's Registry, or differs from the registered definition object.
   * @throws {@link FlowNotFoundError} when the Flow does not exist or its latest run is being purged.
   * @throws {@link ValueMappingError} when a value cannot be hydrated, such as after a failed
   * BlobCache read, or cannot be decoded with its codec.
   * @throws {@link BlobMessageTooLargeError} when one blob alone exceeds a gRPC message size limit.
   * @throws {@link DexServiceError} for other FlowService failures, including a failed LoadBlobs
   * request. The error keeps the gRPC `code` and the server `detail`, and its `operation` is
   * `loadBlobs` for a LoadBlobs failure.
   * @throws {@link Error} when Dex returns an invalid response.
   * Every error message names the Flow ID. An error about one read or value also names its
   * Attribute name or physical key. The exception is a {@link PayloadEncryptionError} from
   * decryption, which carries only its category and key ID.
   * Changed in 1.45.16: rejects with {@link PayloadEncryptionError} when a value cannot be decrypted.
   * Changed in 1.45.17: a failed BlobCache write no longer rejects. The SDK logs it with
   * `console.warn` and returns the values it loaded from Dex.
   * Changed in 1.45.18: a cached entry that does not decode as its blob's kind is a miss. The SDK
   * deletes it, logs a warning with `console.warn`, and loads the value from Dex. A hard-delete value
   * is never read from or written to the BlobCache.
   * To read the Attributes of one exact run, which may be older than the latest run, use
   * {@link Client.getFlowRunAttributes}.
   * @since 1.29.0
   */
  public async getAttributes<
    Reads extends readonly [AttributeRead<unknown>, ...AttributeRead<unknown>[]],
  >(flowId: string, ...reads: Reads): Promise<AttributeReadValues<Reads>> {
    return this.readAttributeValues(flowId, "", reads);
  }

  /**
   * Reads Attributes and AttributeMap instances of one exact run of a Flow ID.
   *
   * Use it when the caller tracks one run, such as a parent that started a child Flow under a
   * business Flow ID and recorded the run ID that `startFlow` returned. It reads that run's values
   * even when a newer run of the same Flow ID exists. A closed run returns the values it held when
   * it closed. Use {@link Client.getAttributes} to read the current or latest run instead.
   *
   * It selects, hydrates, and decodes values exactly like `getAttributes`. See `getAttributes` for
   * the read rules, the registration requirement, and the result tuple. This separate method exists
   * because the reads are a rest parameter, so `getAttributes` cannot take a trailing run ID.
   *
   * @example
   * ```ts
   * const shipmentOutcome = new Attribute("shipment-outcome", stringCodec);
   * // Register shipmentOutcome in a Flow's getPersistenceSchema.
   *
   * try {
   *   const [outcome] = await client.getFlowRunAttributes(
   *     "shipment-42",
   *     claimedRunId,
   *     shipmentOutcome,
   *   );
   *   console.log(outcome ?? "no outcome yet");
   * } catch (error) {
   *   if (error instanceof FlowNotFoundError) {
   *     console.log("the claimed shipment run is gone");
   *   } else {
   *     throw error;
   *   }
   * }
   * ```
   * @typeParam Reads - Tuple of reads, as for `getAttributes`.
   * @param flowId - Non-empty Flow ID.
   * @param runId - Non-empty run ID of that Flow ID, such as one `startFlow` returned.
   * @param reads - At least one Attribute or AttributeMap instance selection, as for
   * `getAttributes`.
   * @returns A tuple with one decoded value or `undefined` per read, in read order.
   * @throws {@link TypeError} before any request when `runId` is empty, and for every reason
   * `getAttributes` throws it.
   * @throws {@link FlowNotFoundError} when the run does not exist, belongs to another Flow ID, or is
   * being deleted after its retention period. Treat it as "the tracked run is gone".
   * @throws {@link DexServiceError} with code `INVALID_ARGUMENT` when `runId` is not a run ID in its
   * canonical 36-character form.
   * @throws The other errors of `getAttributes`, such as {@link FlowDefinitionError},
   * {@link ValueMappingError}, and {@link DexServiceError}.
   * @since 1.45.17
   */
  public async getFlowRunAttributes<
    Reads extends readonly [AttributeRead<unknown>, ...AttributeRead<unknown>[]],
  >(flowId: string, runId: string, ...reads: Reads): Promise<AttributeReadValues<Reads>> {
    if (runId.trim().length === 0) {
      throw new TypeError(`getFlowRunAttributes Flow ${flowId} requires a non-empty run ID`);
    }
    return this.readAttributeValues(flowId, runId, reads);
  }

  private async readAttributeValues<
    Reads extends readonly [AttributeRead<unknown>, ...AttributeRead<unknown>[]],
  >(flowId: string, runId: string, reads: Reads): Promise<AttributeReadValues<Reads>> {
    const selected = this.selectAttributeReads(flowId, reads);
    const keys = selected.map((read) => read.key);
    const values = await this.fetchAttributeValues(flowId, runId, keys);
    const decoded = selected.map((read) => {
      const value = values.get(read.key);
      if (value === undefined) {
        return undefined;
      }
      try {
        return decodeValue(read.codec, value);
      } catch (failure) {
        throw new ValueMappingError(
          "decode",
          `getAttributes Flow ${flowId} Attribute ${read.key}: ${valueMappingDetail(failure)}`,
          { cause: failure },
        );
      }
    });
    return decoded as AttributeReadValues<Reads>;
  }

  private selectAttributeReads(
    flowId: string,
    reads: readonly AttributeRead<unknown>[],
  ): SelectedAttributeRead[] {
    if (flowId.trim().length === 0) {
      throw new TypeError(`getAttributes requires a non-empty Flow ID; received ${JSON.stringify(flowId)}`);
    }
    if (reads.length === 0) {
      throw new TypeError(`getAttributes Flow ${flowId} requires at least one Attribute read`);
    }
    const seen = new Set<string>();
    return reads.map((read, position) => {
      const selected = selectAttributeRead(flowId, read, position);
      try {
        registeredAttributeFlow(this.registry, selected.definition);
      } catch (failure) {
        if (failure instanceof FlowDefinitionError) {
          throw new FlowDefinitionError(`getAttributes Flow ${flowId}: ${failure.message}`, { cause: failure });
        }
        throw failure;
      }
      if (seen.has(selected.key)) {
        throw new TypeError(`getAttributes Flow ${flowId} has duplicate Attribute read ${selected.key}`);
      }
      seen.add(selected.key);
      return selected;
    });
  }

  private async fetchAttributeValues(
    flowId: string,
    runId: string,
    keys: readonly string[],
  ): Promise<Map<string, ProtoValue>> {
    const joinedKeys = keys.join(", ");
    const response = await this.unary<GetAttributesResponse>(
      {
        operation: "getAttributes",
        flowId,
        requirement: "existing",
        messagePrefix: `getAttributes Flow ${flowId} Attributes ${joinedKeys}`,
      },
      (callback) => this.service.getAttributes(
        { flowId, runId, keys: [...keys], allKeys: false },
        callback,
      ),
    );
    const requested = new Set(keys);
    const returned = new Set<string>();
    const returnedKeys: string[] = [];
    const returnedValues: ProtoValue[] = [];
    for (const attribute of response.attributes) {
      if (!requested.has(attribute.key)) {
        throw new Error(`getAttributes Flow ${flowId} returned unexpected Attribute ${attribute.key}`);
      }
      if (returned.has(attribute.key)) {
        throw new Error(`getAttributes Flow ${flowId} returned duplicate Attribute ${attribute.key}`);
      }
      if (attribute.value?.kind === undefined) {
        throw new Error(`getAttributes Flow ${flowId} returned Attribute ${attribute.key} without a value`);
      }
      returned.add(attribute.key);
      returnedKeys.push(attribute.key);
      returnedValues.push(attribute.value);
    }
    let hydrated: ProtoValue[];
    try {
      hydrated = await this.hydrator.hydrateAll(flowId, returnedValues);
    } catch (failure) {
      if (failure instanceof BlobMessageTooLargeError) {
        throw failure;
      }
      const context = `getAttributes Flow ${flowId} Attributes ${returnedKeys.join(", ")}`;
      if (failure instanceof ValueMappingError) {
        throw new ValueMappingError("hydrate", `${context}: ${valueMappingDetail(failure)}`, { cause: failure });
      }
      if (isGrpcServiceError(failure)) {
        throw translateServiceError(failure, "loadBlobs", flowId, "none", `${context} LoadBlobs`);
      }
      const detail = failure instanceof Error ? failure.message : String(failure);
      throw new Error(`${context}: ${detail}`, { cause: failure });
    }
    const payloadFlow = { flowId, flowType: undefined };
    const batch = this.payloadEncryption.createOpenBatch();
    hydrated.forEach((value, index) => {
      batch.openValue(payloadFlow, value, (opened) => {
        hydrated[index] = opened;
      });
    });
    await batch.run();
    return new Map(returnedKeys.map((key, index) => [key, hydrated[index] as ProtoValue]));
  }

  /**
   * Returns one page of Flow runs matching a visibility query.
   * @param query - Dex visibility query; empty uses server defaults.
   * @param pageSize - Non-negative requested maximum result count.
   * @param nextPageToken - Opaque token from the preceding page, or empty first.
   * @returns Server-ordered entries and the next-page token.
   * @throws {@link BlobMessageTooLargeError} when one Indexed Attribute blob alone exceeds a gRPC message size limit.
   */
  public async searchFlows(
    query: string,
    pageSize: number,
    nextPageToken = "",
  ): Promise<SearchFlowsPage> {
    if (pageSize < 0) {
      throw new RangeError("search page size must not be negative");
    }
    const response = await this.unary<SearchFlowsResponse>(
      { operation: "searchFlows", requirement: "none" },
      (callback) => this.service.searchFlows({
        query, pageSize, nextPageToken,
      }, callback),
    );
    const flows = await Promise.all(
      response.flowRuns.map((entry) => this.mapSearchEntry(entry)),
    );
    return { flows, nextPageToken: response.nextPageToken };
  }

  private async mapSearchEntry(entry: SearchFlowsResponseEntry): Promise<SearchFlowEntry> {
    if (entry.startTime === undefined) {
      throw new TypeError(`Dex returned a search entry without a start time for Flow ${entry.flowId}`);
    }
    const indexedAttributes = new Map<string, unknown>();
    const payloadFlow = { flowId: entry.flowId, flowType: entry.flowType || undefined };
    for (const attribute of entry.indexedAttributes) {
      indexedAttributes.set(
        attribute.key,
        decodeUnknown(await this.openValue(payloadFlow, await this.hydrator.hydrate(entry.flowId, attribute.value))),
      );
    }
    return {
      flowId: entry.flowId,
      runId: entry.runId,
      flowType: entry.flowType,
      status: mapFlowStatus(entry.flowStatus),
      startedAt: entry.startTime,
      closedAt: entry.closeTime,
      indexedAttributes,
    };
  }

  /**
   * Rewinds a Flow to a selected point in its history and re-runs it from there.
   * Time travel keeps the Flow ID and run ID and starts a new run attempt.
   * Re-run Steps reuse their Step execution IDs, so keys built only from IDs repeat.
   * Changed in 1.45.5: accepts `TimeTravelType.EVENT_ID` with `options.eventId`, sends
   * `options.subFlowResetPolicy`, and throws `TypeError` for `TimeTravelType.CURRENT`.
   * @param flowId - Non-empty Flow ID whose history supplies the time travel point.
   * @param options - Time travel selector, reason, replay controls, and SubFlow reset policy.
   * @returns The Flow's server-assigned run ID, which time travel leaves unchanged.
   * @throws {@link TypeError} when `options.type` is `CURRENT` or unknown, `eventId` is used with
   * another type, `EVENT_ID` has an invalid selector, or `options.subFlowResetPolicy` is unknown.
   */
  public async timeTravel(flowId: string, options: TimeTravelOptions): Promise<string> {
    const resetType = mapTimeTravelType(options.type);
    if (options.type === TimeTravelType.EVENT_ID) {
      validateHistoryPointSelection("time travel", options);
    } else if (options.eventId !== undefined) {
      throw new TypeError("time travel eventId requires EVENT_ID");
    }
    const eventId = timeTravelEventId(options);
    const subFlowResetPolicy = mapSubFlowResetPolicy(options.subFlowResetPolicy);
    const reason = await this.sealReason({ flowId, flowType: undefined }, options.reason ?? "");
    const response = await this.unary<ResetFlowResponse>(
      { operation: "timeTravel", flowId, requirement: "existing" },
      (callback) =>
      this.service.resetFlow(
        {
          flowId: requireName(flowId),
          runId: "",
          resetType,
          reason,
          historyEventTime: options.historyEventTime?.toISOString() ?? "",
          stepType: options.stepType ?? "",
          stepExecutionId: options.stepExecutionId ?? "",
          skipWritesReapply: options.skipWritesReapply ?? false,
          stepMethod: mapTimeTravelStepMethod(options.stepMethod),
          runAttempt: 0,
          subFlowResetPolicy,
          eventId,
        },
        callback,
      ),
    );
    return response.runId;
  }

  /**
   * Creates a new Flow whose first run starts from a copy of another Flow run's state at one point.
   *
   * The source run is the run of `sourceFlowId` that `options.sourceRunId` selects; omitted selects
   * the latest run. `options.type` selects the copied point, as for {@link Client.timeTravel}; the
   * default, `TimeTravelType.CURRENT`, copies the latest committed state. Dex copies the source
   * run's Attributes, pending Channel messages, Step executions, waits, and timers at that point.
   * The new Flow gets the Flow ID `flowId`, a new run ID, and run attempt 1, and continues on its
   * own from the copied state. The source run keeps running and never changes. A typical use is a
   * session that branches into a new session while the old one continues.
   *
   * `flow` must be the registered Flow type of the source run. The new Flow keeps that Flow type,
   * and the call uses `flow` to encode `options.attributes`, which Dex writes after the copy.
   * `flowId` must differ from `sourceFlowId`; to return a Flow to an earlier point, use
   * `timeTravel`.
   *
   * Steps that were running at the point start again in the new Flow. Steps that waited keep
   * waiting, and their timers keep their fire times. The new Flow copies no history, Stream
   * messages, request IDs of RPCs and Channel publications, parent Flow, or sticky Worker. Input
   * that the source run received after the point, such as RPCs and Channel publications, is not
   * applied. `options.subFlowResetPolicy` decides what happens to SubFlow conditions of copied
   * Steps.
   *
   * The call requires Server protocol version 6, which server-zd 0.1.33 and later provide.
   *
   * @example
   * ```ts
   * const result = await client.cloneForkFlow(sessionFlow, "session-1", "session-1-branch", {
   *   type: TimeTravelType.STEP_TYPE,
   *   stepType: "AnswerQuestion",
   *   reason: "explore another answer",
   * });
   * console.log(`branch run ${result.runId} copies source event ${result.sourceEventId}`);
   * ```
   * @typeParam StartInput - Starting Step input type of `flow`.
   * @param flow - Exact Flow instance registered with this Client; the source run's Flow type.
   * @param sourceFlowId - Non-empty Flow ID of the source run.
   * @param flowId - Non-empty Flow ID of the new Flow; must differ from `sourceFlowId`.
   * @param options - Copied point, start options of the new Flow, and SubFlow reset policy.
   * @returns The new run ID and the source run ID, run attempt, and last event ID of the copied point.
   * @throws {@link FlowDefinitionError} when `flow` is not registered.
   * @throws {@link TypeError} when the Flow IDs are empty or equal, the point options are invalid,
   * `options.requestId` is empty, `options.taskQueue` is not a valid task queue name, or an enum
   * option is unknown.
   * @throws {@link RangeError} when `options.timeoutMs` is not a non-negative whole number of
   * seconds within int32, or `options.sourceRunAttempt` is not a non-negative int32.
   * @throws {@link Error} when the Server negotiated a protocol older than 6, before the request is sent.
   * @throws {@link FlowAlreadyStartedError} when the ID reuse policy rejects a run of `flowId`.
   * @throws {@link FlowNotFoundError} when the source run does not exist.
   * @throws {@link DexServiceError} for other failures, including FAILED_PRECONDITION when the point is
   * outside the source run's history window or the state at the point is not running.
   * @since 1.45.5
   */
  public async cloneForkFlow<StartInput>(
    flow: Flow<StartInput>,
    sourceFlowId: string,
    flowId: string,
    options: CloneForkFlowOptions = {},
  ): Promise<CloneForkFlowResult> {
    const registered = registeredFlow(this.registry, flow);
    requireName(sourceFlowId);
    requireName(flowId);
    if (sourceFlowId === flowId) {
      throw new TypeError(
        "cloneForkFlow flowId must differ from sourceFlowId; use timeTravel to return a Flow to an earlier point",
      );
    }
    const request = mapCloneForkFlowRequest(registered, sourceFlowId, flowId, options);
    requireCloneForkFlowSupport(await this.negotiateServerProtocol());
    const payloadFlow = { flowId, flowType: registered.name };
    const batch = this.payloadEncryption.createSealBatch();
    batch.sealAttributeWrites(
      payloadFlow,
      request.attributes,
      (key) => isPlaintextAttributeKey(registered.persistence, key),
    );
    batch.sealText(payloadFlow, request.reason, this.payloadEncryption.settings.encryptErrorText, (sealed) => {
      request.reason = sealed;
    });
    await batch.run();
    try {
      const response = await this.unary<CloneForkFlowResponse>(
        { operation: "cloneForkFlow", flowId, requirement: "none" },
        (callback) => this.service.cloneForkFlow(request, callback),
      );
      return mapCloneForkFlowResult(response);
    } catch (failure) {
      throw attributeCloneForkFlowNotFound(failure, sourceFlowId);
    }
  }

  /**
   * Makes one waiting Timer condition immediately ready.
   * @param flowId - Non-empty active Flow ID.
   * @param stepExecutionId - Step type and positive execution number.
   * @param timerId - Exactly one Timer condition ID or zero-based index.
   */
  public async skipTimer(
    flowId: string,
    stepExecutionId: StepExecutionId,
    timerId: TimerId,
  ): Promise<void> {
    await this.unary<Empty>(
      { operation: "skipTimer", flowId, requirement: "active" },
      (callback) =>
      this.service.skipTimer(
        {
          flowId: requireName(flowId),
          runId: "",
          stepExecutionId: `${stepExecutionId.stepType}-${stepExecutionId.number ?? 1}`,
          timerConditionId: timerId.conditionId ?? "",
          timerConditionIndex: timerId.conditionIndex,
        },
        callback,
      ),
    );
  }

  /**
   * Waits until one Step execution completes or its request budget expires.
   * The Server does not read requestId for this wait.
   * All long-poll waits on one Flow share a cap that defaults to 1,000 (`limits.maxLongPollWaitersPerFlow`).
   * A wait over the cap fails with RESOURCE_EXHAUSTED. A wait frees its slot when it returns or the caller disconnects.
   * An omitted or zero request timeout waits indefinitely across transparent reattachments.
   * @param flowId - Non-empty active Flow ID.
   * @param stepExecutionId - Step type and positive execution number.
   * @param options - Optional Request ID and request timeout.
   * @throws {@link FlowClosingError} when Flow close cleanup rejects the wait.
   * @throws {@link FlowNotActiveOrNotFoundError} when no active target exists.
   * @throws {@link RequestTimeoutError} when a positive request timeout expires first.
   */
  public async waitForStepCompletion(
    flowId: string,
    stepExecutionId: StepExecutionId,
    options: WaitForStepCompletionOptions,
  ): Promise<void> {
    const requestBudget = new ClientRequestBudget(options.requestTimeoutMs);
    while (true) {
      await this.negotiateServerProtocolWithinBudget(requestBudget, "waitForStepCompletion", flowId);
      const requestAttempt = requestBudget.nextAttempt("waitForStepCompletion", flowId);
      try {
        await unary<WaitForStepCompletionResponse>(
          { operation: "waitForStepCompletion", flowId, requirement: "active" },
          (callback) => {
            const request = {
              flowId: requireName(flowId),
              stepType: stepExecutionId.stepType,
              stepExecutionNumber: String(stepExecutionId.number ?? 1),
              requestTimeoutSeconds: requestAttempt.requestTimeoutSeconds,
              requestId: options.requestId ?? "",
            };
            if (requestAttempt.deadline === undefined) {
              return this.service.waitForStepCompletion(request, callback);
            }
            return this.service.waitForStepCompletion(
              request,
              new Metadata(),
              { deadline: requestAttempt.deadline },
              callback,
            );
          },
          this.payloadEncryption,
        );
        return;
      } catch (error) {
        if (error instanceof LongPollTimeoutError) {
          continue;
        }
        if (
          error instanceof DexServiceError
          && (error.code === status.DEADLINE_EXCEEDED || error.code === status.CANCELLED)
          && requestBudget.hasDeadline()
        ) {
          throw requestBudget.timeoutError("waitForStepCompletion", flowId);
        }
        throw error;
      }
    }
  }

  /**
   * Waits until a singleton Attribute in the current run satisfies a match.
   * Returns the current value observed by the successful wait operation.
   * The Server does not read requestId for this wait.
   * All long-poll waits on one Flow share a cap that defaults to 1,000 (`limits.maxLongPollWaitersPerFlow`).
   * A wait over the cap fails with RESOURCE_EXHAUSTED. A wait frees its slot when it returns or the caller disconnects.
   * Request timeout covers transparent long-poll retries.
   * Only inline scalar values can be compared. Blob-backed or noncomparable values fail with
   * FAILED_PRECONDITION; keep a separate small scalar Attribute for the condition.
   * An omitted or zero request timeout waits indefinitely.
   * @throws {@link DexServiceError} when the value cannot be compared or another service failure occurs.
   * @throws {@link RequestTimeoutError} when the request budget expires.
   * @throws {@link FlowClosingError} when Flow close cleanup rejects the wait.
   * @throws {@link FlowNotActiveOrNotFoundError} when no active target exists.
   * @typeParam T - Attribute value type.
   * @param flowId - Non-empty active Flow ID.
   * @param attribute - Registered singleton Attribute to observe.
   * @param match - Scalar predicate whose operand has the Attribute value type.
   * @param options - Optional request ID and request timeout.
   * @returns The matched current Attribute value.
   * @throws {@link TypeError} when `attribute` uses {@link Attribute.hardDeleteOnNull}; no request is sent.
   * @throws {@link TypeError} when the Client has a `payloadCodec` and `attribute` is not registered,
   * or is neither indexed nor declared {@link Attribute.plaintext} while its value kind is encrypted.
   * Dex cannot compare ciphertext, so no request is sent.
   * Changed in 1.45.16: rejects encrypted Attributes when a `payloadCodec` is set.
   */
  public waitForAttributeMatch<T>(
    flowId: string,
    attribute: Attribute<T>,
    match: AttributeMatch<T>,
    options: WaitForAttributeOptions,
  ): Promise<T>;

  /**
   * Waits until one AttributeMap instance in the current run satisfies a match.
   * Primitive-value restrictions, options, and timeout errors match `waitForAttributeMatch`.
   * @typeParam T - AttributeMap value type.
   * @param flowId - Non-empty active Flow ID.
   * @param attribute - Registered AttributeMap to observe.
   * @param instance - The map instance to observe. Slash is prohibited because it is a reserved character.
   * @param match - Scalar predicate whose operand has the AttributeMap value type.
   * @param options - Optional request ID and request timeout.
   * @returns The matched current AttributeMap value.
   * @throws {@link TypeError} when `attribute` uses {@link AttributeMap.hardDeleteOnNull}; no request is sent.
   * @throws {@link TypeError} when the Client has a `payloadCodec` and the AttributeMap would be
   * encrypted, as for the singleton overload. Changed in 1.45.16.
   */
  public waitForAttributeMatch<T>(
    flowId: string,
    attribute: AttributeMap<T>,
    instance: string,
    match: AttributeMatch<T>,
    options: WaitForAttributeOptions,
  ): Promise<T>;

  /**
   * Waits until a singleton Attribute or AttributeMap instance satisfies a match.
   * @param flowId - Non-empty active Flow ID.
   * @param attribute - Registered Attribute or AttributeMap to observe.
   * @param args - Match and options, optionally preceded by a map instance.
   * @returns The matched current value.
   */
  public async waitForAttributeMatch(
    flowId: string,
    attribute: Attribute<unknown> | AttributeMap<unknown>,
    ...args: unknown[]
  ): Promise<unknown> {
    requireNotHardDeleteOnNull(attribute, "waitForAttributeMatch");
    if (attribute instanceof Attribute) {
      if (args.length !== 2 || !isWaitForAttributeOptions(args[1])) {
        throw new TypeError("waitForAttributeMatch received invalid Attribute arguments");
      }
      return this.waitForAttributeValue(
        flowId,
        attribute,
        undefined,
        args[0] as AttributeMatch<unknown>,
        args[1],
      );
    }
    if (attribute instanceof AttributeMap) {
      if (args.length !== 3 || typeof args[0] !== "string" || !isWaitForAttributeOptions(args[2])) {
        throw new TypeError("waitForAttributeMatch received invalid AttributeMap arguments");
      }
      return this.waitForAttributeValue(
        flowId,
        attribute,
        args[0],
        args[1] as AttributeMatch<unknown>,
        args[2],
      );
    }
    throw new TypeError("waitForAttributeMatch received an invalid Attribute definition");
  }

  private async waitForAttributeValue(
    flowId: string,
    attribute: Attribute<unknown> | AttributeMap<unknown>,
    instance: string | undefined,
    match: AttributeMatch<unknown>,
    options: WaitForAttributeOptions,
  ): Promise<unknown> {
    if (!(match instanceof AttributeMatch)) {
      throw new TypeError("waitForAttributeMatch requires an AttributeMatch");
    }
    const encoded = match.encode(attribute.codec);
    this.requireComparableAttribute(attribute);
    const requestBudget = new ClientRequestBudget(options.requestTimeoutMs);
    while (true) {
      await this.negotiateServerProtocolWithinBudget(requestBudget, "waitForAttributeMatch", flowId);
      const requestAttempt = requestBudget.nextAttempt("waitForAttributeMatch", flowId);
      try {
        const response = await unary<WaitForAttributeResponse>(
          { operation: "waitForAttributeMatch", flowId, requirement: "active" },
          (callback) => {
            const request = {
              flowId: requireName(flowId),
              match: {
                key: physicalName(attribute.name, instance),
                operator: encoded.operator,
                operand: encoded.operand,
              },
              requestTimeoutSeconds: requestAttempt.requestTimeoutSeconds,
              requestId: options.requestId ?? "",
            };
            if (requestAttempt.deadline === undefined) {
              return this.service.waitForAttribute(request, callback);
            }
            return this.service.waitForAttribute(
              request,
              new Metadata(),
              { deadline: requestAttempt.deadline },
              callback,
            );
          },
          this.payloadEncryption,
        );
        if (response.matchedValue === undefined) {
          throw new Error("waitForAttributeMatch response is incomplete");
        }
        return decodeValue(
          attribute.codec,
          await this.openValue({ flowId, flowType: undefined }, response.matchedValue),
        );
      } catch (error) {
        if (error instanceof LongPollTimeoutError) {
          continue;
        }
        if (
          error instanceof DexServiceError
          && (error.code === status.DEADLINE_EXCEEDED || error.code === status.CANCELLED)
          && requestBudget.hasDeadline()
        ) {
          throw requestBudget.timeoutError("waitForAttributeMatch", flowId);
        }
        throw error;
      }
    }
  }

  /**
   * Updates mutable configuration for an active Flow.
   * The update affects later decisions and does not recall dispatched work.
   * Updates preserve the existing Worker target, including when config is empty.
   * @param flowId - Non-empty active Flow ID.
   * @param config - New optional Flow configuration fields.
   */
  public async updateFlowConfig(flowId: string, config: FlowConfig): Promise<void> {
    await this.unary<Empty>(
      { operation: "updateFlowConfig", flowId, requirement: "active" },
      (callback) =>
      this.service.updateFlowConfig(
        {
          flowId: requireName(flowId),
          runId: "",
          flowConfig: mapFlowConfig(config),
        },
        callback,
      ),
    );
  }

  /**
   * Stores Flow Definition Graph documents on the Server for Dex Web.
   *
   * Use it from a CI or deploy script to publish definitions without starting a Worker. A Worker
   * configured with `flowDefinitionPaths` or `flowDefinitions` uploads its own definitions at start
   * instead.
   *
   * The Server keeps one document for each Flow type. It stores an uploaded document when none
   * exists, or when the stored one has a different digest and an earlier `generatedAt`. Otherwise it
   * keeps the stored document and reports `KEPT_EXISTING`. With `force`, it replaces every stored
   * document whose digest differs, whatever its `generatedAt`; use that to roll a definition back on
   * purpose. An identical document is always `UNCHANGED`.
   *
   * The SDK validates every document first and rewrites an absolute `source.path` as
   * {@link FlowDefinitionDocument} describes. It sends at most 256 documents, and at most 16 MiB of
   * content, in each request; a larger single document goes alone. A larger upload therefore takes
   * several requests and is not atomic: an error can leave earlier batches stored. An outcome this
   * SDK does not know is reported as `UNSPECIFIED`. The Server rejects a whole request, storing nothing from it, when any of its documents
   * is invalid.
   *
   * @since 1.45.0
   * @example
   * ```ts
   * import { readFileSync, statSync } from "node:fs";
   *
   * const file = "build/flow-definitions/order-flow.json";
   * const results = await client.uploadFlowDefinitions([
   *   { flowType: "OrderFlow", content: readFileSync(file), generatedAt: statSync(file).mtime },
   * ]);
   * for (const result of results) console.log(result.flowType, result.outcome);
   * ```
   * @param documents - Documents to store, each with a distinct Flow type. The Flow types do not
   * need to be registered in this Client's Registry. An empty array sends no request.
   * @param force - Whether to replace stored documents with a different digest even when they were
   * generated later. Defaults to `false`.
   * @returns One result for each document, in the order given.
   * @throws {Error} When a document is not a JSON object whose `schemaVersion` starts with `"2."` and
   * whose `flow.name` equals its Flow type, or two documents share a Flow type.
   * @throws {@link DexServiceError} When FlowService rejects or cannot store a batch, for example
   * with INVALID_ARGUMENT for a document the Server rejects or UNIMPLEMENTED for a Server without
   * this API.
   * @throws {@link Error} When the Server is incompatible with required protocol version 4.
   */
  public async uploadFlowDefinitions(
    documents: readonly FlowDefinitionDocument[],
    force = false,
  ): Promise<FlowDefinitionUploadResult[]> {
    const definitions = prepareFlowDefinitions([], documents);
    const results: FlowDefinitionUploadResult[] = [];
    for (const { request } of uploadRequests(definitions, flowDefinitionUploader(sdkVersion), force)) {
      const response = await this.unary<UploadFlowDefinitionsResponse>(
        { operation: "uploadFlowDefinitions", requirement: "none" },
        (callback) => this.service.uploadFlowDefinitions(request, callback),
      );
      results.push(...uploadResultsFromResponse(response));
    }
    return results;
  }

  /**
   * Closes the owned FlowService connection.
   * Registry and BlobCache ownership remains with the caller.
   */
  public async close(): Promise<void> {
    this.service.close();
  }
}

/**
 * Maps explicit options, or the target's default options when `explicit` is nullish.
 * Only default options use the target's registered lock snapshot; `explicit` is read once.
 */
function mapDefaultableStepOptions(
  explicit: StepOptions | undefined,
  target: RegisteredStep,
  flow: RegisteredFlow,
): ProtoStepOptions {
  const usesDefault = explicit === undefined || explicit === null;
  return mapStepOptions(
    explicit ?? target.step.getStepOptions?.(),
    target.step.waitFor === undefined,
    flow,
    usesDefault ? registeredStepLockSnapshot(flow, target) : undefined,
  );
}

/**
 * Maps Step options for a start.
 * A registered lock snapshot, when given, supplies both lock fields instead of `options`.
 */
function mapStepOptions(
  options: StepOptions | undefined,
  skipWaitFor: boolean,
  flow: RegisteredFlow,
  lockSnapshot?: RegisteredStepLocks,
): ProtoStepOptions {
  const executeFailureStep = options?.executeFailure?.step;
  const executeFailureDefinition = executeFailureStep === undefined
    ? undefined
    : registeredStepTarget(flow, executeFailureStep);
  const explicitExecuteFailureOptions = options?.executeFailure?.options;
  const executeFailureOptions =
    explicitExecuteFailureOptions ?? executeFailureDefinition?.step.getStepOptions?.();
  const executeFailureLockSnapshot =
    (explicitExecuteFailureOptions === undefined || explicitExecuteFailureOptions === null)
      && executeFailureDefinition !== undefined
      ? registeredStepLockSnapshot(flow, executeFailureDefinition)
      : undefined;
  const waitForLoads = mapHandlerStateLoads(flow, {
    attributeMaps: options?.waitForLoadAttributeMaps,
    attributeMapInstances: options?.waitForLoadAttributeMapInstances,
    channels: options?.waitForLoadChannels,
    channelMaps: options?.waitForLoadChannelMaps,
    channelMapInstances: options?.waitForLoadChannelMapInstances,
  }, "WaitFor");
  const executeLoads = mapHandlerStateLoads(flow, {
    attributeMaps: options?.executeLoadAttributeMaps,
    attributeMapInstances: options?.executeLoadAttributeMapInstances,
    channels: options?.executeLoadChannels,
    channelMaps: options?.executeLoadChannelMaps,
    channelMapInstances: options?.executeLoadChannelMapInstances,
  }, "Execute");
  return ProtoStepOptions.create({
    waitForTimeoutSeconds: seconds(options?.waitForMethodTimeoutMs),
    executeTimeoutSeconds: seconds(options?.executeMethodTimeoutMs),
    heartbeatTimeoutSeconds: heartbeatSeconds(options?.heartbeatTimeoutMs),
    waitForRetryPolicy: mapRetryPolicy(options?.waitForRetry),
    executeRetryPolicy: mapRetryPolicy(options?.executeRetry),
    waitForFailurePolicy:
      options?.waitForFailure === "proceed"
        ? WaitForMethodFailurePolicy.WAIT_FOR_METHOD_FAILURE_POLICY_PROCEED_ON_FAILURE
        : options?.waitForFailure === "failFlow"
          ? WaitForMethodFailurePolicy.WAIT_FOR_METHOD_FAILURE_POLICY_FAIL_FLOW_ON_FAILURE
          : WaitForMethodFailurePolicy.WAIT_FOR_METHOD_FAILURE_POLICY_UNSPECIFIED,
    executeFailurePolicy:
      executeFailureDefinition === undefined
        ? ExecuteMethodFailurePolicy.EXECUTE_METHOD_FAILURE_POLICY_UNSPECIFIED
        : ExecuteMethodFailurePolicy.EXECUTE_METHOD_FAILURE_POLICY_PROCEED_TO_CONFIGURED_STEP,
    executeFailureProceedStepType: executeFailureDefinition?.name ?? "",
    executeFailureProceedStepOptions:
      executeFailureDefinition === undefined
        ? undefined
        : mapStepOptions(
            executeFailureOptions,
            executeFailureDefinition.step.waitFor === undefined,
            flow,
            executeFailureLockSnapshot,
          ),
    skipWaitFor,
    waitForDurabilityOverride: mapDurability(options?.waitForDurability),
    executeDurabilityOverride: mapDurability(options?.executeDurability),
    // Locks are read here, in their original order relative to the other fields.
    waitForLockAttributeKeys: ((lockSnapshot === undefined ? options?.waitForLockAttributes : lockSnapshot.waitFor)
      ?? []).map((lock) =>
      physicalName(lock.attribute.name, lock.instance),
    ),
    executeLockAttributeKeys: ((lockSnapshot === undefined ? options?.executeLockAttributes : lockSnapshot.execute)
      ?? []).map((lock) =>
      physicalName(lock.attribute.name, lock.instance),
    ),
    waitForLoadAttributeMapInstances: waitForLoads.attributeMaps,
    waitForLoadChannelNames: waitForLoads.channels,
    waitForLoadChannelMapInstances: waitForLoads.channelMaps,
    executeLoadAttributeMapInstances: executeLoads.attributeMaps,
    executeLoadChannelNames: executeLoads.channels,
    executeLoadChannelMapInstances: executeLoads.channelMaps,
  });
}

function mapFlowTimeoutHandlerOptions(
  flow: RegisteredFlow,
  timeoutSeconds: number,
  timeoutPolicy: ProtoFlowTimeoutPolicy,
  options: FlowTimeoutHandlerOptions | undefined,
): ProtoFlowTimeoutHandlerOptions | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (
    timeoutSeconds <= 0 ||
    timeoutPolicy !== ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_HANDLER
  ) {
    throw new TypeError(
      "timeout handler options require a positive timeout with handler policy",
    );
  }
  const failureStep = options.failure?.step;
  const failureDefinition = failureStep === undefined
    ? undefined
    : registeredStepTarget(flow, failureStep);
  if (failureDefinition !== undefined && failureDefinition.step.inputCodec !== voidCodec) {
    throw new TypeError("timeout handler failure Step must use voidCodec");
  }
  const loads = mapHandlerStateLoads(flow, {
    attributeMaps: options.loadAttributeMaps,
    attributeMapInstances: options.loadAttributeMapInstances,
    channels: options.loadChannels,
    channelMaps: options.loadChannelMaps,
    channelMapInstances: options.loadChannelMapInstances,
  }, "timeout handler");
  return ProtoFlowTimeoutHandlerOptions.create({
    methodTimeoutSeconds: seconds(options.methodTimeoutMs),
    heartbeatTimeoutSeconds: heartbeatSeconds(options.heartbeatTimeoutMs),
    retryPolicy: mapRetryPolicy(options.retry),
    failurePolicy: failureDefinition === undefined
      ? ExecuteMethodFailurePolicy.EXECUTE_METHOD_FAILURE_POLICY_UNSPECIFIED
      : ExecuteMethodFailurePolicy.EXECUTE_METHOD_FAILURE_POLICY_PROCEED_TO_CONFIGURED_STEP,
    failureProceedStepType: failureDefinition?.name ?? "",
    failureProceedStepOptions: failureDefinition === undefined
      ? undefined
      : mapDefaultableStepOptions(options.failure?.options, failureDefinition, flow),
    durabilityOverride: mapDurability(options.durability),
    lockAttributeKeys: mapAttributeLocks(flow, options.lockAttributes ?? [], "timeout handler"),
    loadAttributeMapInstances: loads.attributeMaps,
    loadChannelNames: loads.channels,
    loadChannelMapInstances: loads.channelMaps,
  });
}

interface HandlerStateLoads {
  readonly attributeMaps: readonly AttributeMap<unknown>[] | undefined;
  readonly attributeMapInstances: readonly {
    readonly attributeMap: AttributeMap<unknown>;
    readonly instance: string;
  }[] | undefined;
  readonly channels: readonly Channel<unknown>[] | undefined;
  readonly channelMaps: readonly ChannelMap<unknown>[] | undefined;
  readonly channelMapInstances: readonly {
    readonly channelMap: ChannelMap<unknown>;
    readonly instance: string;
  }[] | undefined;
}

function mapHandlerStateLoads(
  flow: RegisteredFlow,
  loads: HandlerStateLoads,
  source: string,
): { attributeMaps: string[]; channels: string[]; channelMaps: string[] } {
  const attributeMaps = mapDefinitionLoads(
    flow,
    loads.attributeMaps ?? [],
    AttributeMap,
    source,
    (definition) => `${definition.name}/`,
  );
  attributeMaps.push(...mapDefinitionLoads(
    flow,
    loads.attributeMapInstances ?? [],
    AttributeMap,
    source,
    (load) => physicalName(load.attributeMap.name, load.instance),
    (load) => load.attributeMap,
    new Set(attributeMaps),
  ));
  const channels = mapDefinitionLoads(
    flow,
    loads.channels ?? [],
    Channel,
    source,
    (definition) => definition.name,
  );
  const channelMaps = mapDefinitionLoads(
    flow,
    loads.channelMaps ?? [],
    ChannelMap,
    source,
    (definition) => `${definition.name}/`,
  );
  channelMaps.push(...mapDefinitionLoads(
    flow,
    loads.channelMapInstances ?? [],
    ChannelMap,
    source,
    (load) => physicalName(load.channelMap.name, load.instance),
    (load) => load.channelMap,
    new Set(channelMaps),
  ));
  return {
    attributeMaps: attributeMaps.sort(),
    channels: channels.sort(),
    channelMaps: channelMaps.sort(),
  };
}

function mapDefinitionLoads<Load, Definition extends { readonly name: string }>(
  flow: RegisteredFlow,
  loads: readonly Load[],
  expected: abstract new (...arguments_: any[]) => Definition,
  source: string,
  physicalNameFor: (load: Load) => string,
  definitionFor: (load: Load) => Definition = (load) => load as unknown as Definition,
  seen = new Set<string>(),
): string[] {
  const mapped: string[] = [];
  for (const load of loads) {
    const definition = definitionFor(load);
    if (
      !(definition instanceof expected) ||
      flow.persistence.get(definition.name) !== (definition as unknown)
    ) {
      throw new TypeError(`${source} state load does not belong to Flow ${flow.name}`);
    }
    const name = physicalNameFor(load);
    if (seen.has(name)) {
      throw new TypeError(`${source} has duplicate state load ${name}`);
    }
    seen.add(name);
    mapped.push(name);
  }
  return mapped;
}

function mapAttributeLocks(
  flow: RegisteredFlow,
  locks: readonly AttributeLock[],
  source: string,
): string[] {
  return locks.map((lock) => {
    if (flow.persistence.get(lock.attribute.name) !== lock.attribute) {
      throw new TypeError(`${source} lock does not belong to Flow ${flow.name}`);
    }
    return physicalName(lock.attribute.name, lock.instance);
  });
}

function mapRetryPolicy(retry: RetryPolicy | undefined) {
  if (retry === undefined) {
    return undefined;
  }
  return {
    initialIntervalSeconds: seconds(retry.initialIntervalMs),
    backoffCoefficient: retry.backoffCoefficient ?? 0,
    maximumIntervalSeconds: seconds(retry.maximumIntervalMs),
    maximumAttempts: retry.maximumAttempts ?? 0,
    totalDurationSeconds: seconds(retry.totalDurationMs),
  };
}

function mapFlowRetryPolicy(retry: RetryPolicy | undefined) {
  if (retry === undefined) {
    return undefined;
  }
  return {
    initialIntervalSeconds: seconds(retry.initialIntervalMs),
    backoffCoefficient: retry.backoffCoefficient ?? 0,
    maximumIntervalSeconds: seconds(retry.maximumIntervalMs),
    maximumAttempts: retry.maximumAttempts ?? 0,
  };
}

function mapFlowConfig(
  config: FlowConfig | undefined,
): ProtoFlowConfig {
  return {
    activeStepSearchMode: mapActiveStepSearchMode(config),
    attributeStoreNames: mapAttributeStoreNames(config),
    historyWindowEvents: config?.historyWindowEvents,
    offloadHistory: config?.offloadHistory,
    stepDurability:
      config?.stepDurability === undefined ? undefined : mapDurability(config.stepDurability),
    workerTarget: undefined,
  };
}

function mapInitialAttributeWrite(
  registered: RegisteredFlow,
  initial: InitialAttribute<unknown>,
): AttributeWrite {
  const attribute = initial.attribute;
  const registeredDefinition = registered.persistence.get(attribute.name);
  const isHardDeleteOnNull = isHardDeleteOnNullDefinition(attribute);
  if (
    (isHardDeleteOnNull
      || (registeredDefinition !== undefined && isHardDeleteOnNullDefinition(registeredDefinition)))
    && registeredDefinition !== attribute
  ) {
    throw new TypeError(
      `hard-delete Attribute ${attribute.name} must use the definition registered with Flow ${registered.name}`,
    );
  }
  const key = physicalName(attribute.name, initial.instance);
  return {
    key,
    value: requireHardDeleteOnNullValueKind(attribute, key, encodeValue(attribute.codec, initial.value)),
    indexConfig: mapIndex(attribute.index),
    syncConfig: mapAttributeStoreSync(attribute),
    isHardDeleteOnNull,
  };
}

function mapIndex(index: Attribute<unknown>["index"] | undefined): IndexConfig | undefined {
  if (index === undefined) {
    return undefined;
  }
  const types: Record<IndexType, ProtoIndexType> = {
    [IndexType.KEYWORD]: ProtoIndexType.INDEX_TYPE_KEYWORD,
    [IndexType.FULL_TEXT]: ProtoIndexType.INDEX_TYPE_TEXT,
    [IndexType.KEYWORD_ARRAY]: ProtoIndexType.INDEX_TYPE_KEYWORD_ARRAY,
    [IndexType.INT]: ProtoIndexType.INDEX_TYPE_INT,
    [IndexType.DOUBLE]: ProtoIndexType.INDEX_TYPE_DOUBLE,
    [IndexType.BOOL]: ProtoIndexType.INDEX_TYPE_BOOL,
    [IndexType.DATETIME]: ProtoIndexType.INDEX_TYPE_DATETIME,
  };
  return {
    enable: true,
    type: types[index.type],
    indexKey: index.indexKey ?? "",
  };
}

function mapIdReusePolicy(policy: IdReusePolicy | undefined): ProtoIdReusePolicy {
  switch (policy) {
    case IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED:
      return ProtoIdReusePolicy.ID_REUSE_POLICY_ALLOW_IF_PREVIOUS_EXISTS_ABNORMALLY;
    case IdReusePolicy.ALLOW_IF_NOT_RUNNING:
      return ProtoIdReusePolicy.ID_REUSE_POLICY_ALLOW_IF_NO_RUNNING;
    case IdReusePolicy.ALLOW_TERMINATE_IF_RUNNING:
      return ProtoIdReusePolicy.ID_REUSE_POLICY_ALLOW_TERMINATE_IF_RUNNING;
    case IdReusePolicy.DISALLOW:
      return ProtoIdReusePolicy.ID_REUSE_POLICY_DISALLOW_REUSE;
    default:
      return ProtoIdReusePolicy.ID_REUSE_POLICY_UNSPECIFIED;
  }
}

function mapStopFlowRequest(flowId: string, options: StopFlowOptions): StopFlowRequest {
  const request: StopFlowRequest = {
    flowId: requireName(flowId),
    runId: options.runId ?? "",
    reason: options.reason ?? "",
    stopType: mapStopType(options.type),
    output: undefined,
  };
  if (options.output === undefined) {
    return request;
  }
  if (options.type !== StopType.GRACEFUL_COMPLETE && options.type !== StopType.FORCE_COMPLETE) {
    throw new TypeError(
      "StopFlowOptions.output requires StopType.GRACEFUL_COMPLETE or StopType.FORCE_COMPLETE",
    );
  }
  return { ...request, output: encodeUnknown(options.output) };
}

function mapStopType(type: StopType | undefined): ProtoStopType {
  switch (type) {
    case StopType.TERMINATE:
      return ProtoStopType.STOP_TYPE_TERMINATE;
    case StopType.FAIL:
      return ProtoStopType.STOP_TYPE_FAIL;
    case StopType.GRACEFUL_COMPLETE:
      return ProtoStopType.STOP_TYPE_GRACEFUL_COMPLETE;
    case StopType.FORCE_COMPLETE:
      return ProtoStopType.STOP_TYPE_FORCE_COMPLETE;
    default:
      return ProtoStopType.STOP_TYPE_CANCEL;
  }
}

function timeTravelEventId(options: TimeTravelOptions): bigint {
  if (options.type !== TimeTravelType.EVENT_ID) {
    return 0n;
  }
  return BigInt(options.eventId!);
}

function mapCloneForkFlowRequest(
  registered: RegisteredFlow,
  sourceFlowId: string,
  flowId: string,
  options: CloneForkFlowOptions,
): CloneForkFlowRequest {
  const type = options.type ?? TimeTravelType.CURRENT;
  validateHistoryPointSelection("clone fork", {
    type,
    historyEventTime: options.historyEventTime,
    stepType: options.stepType,
    stepExecutionId: options.stepExecutionId,
    stepMethod: options.stepMethod,
    eventId: options.eventId,
  });
  const sourceRunAttempt = options.sourceRunAttempt ?? 0;
  if (!Number.isSafeInteger(sourceRunAttempt) || sourceRunAttempt < 0 || sourceRunAttempt > 2_147_483_647) {
    throw new RangeError("clone fork sourceRunAttempt must be a non-negative int32");
  }
  if (type === TimeTravelType.CURRENT && sourceRunAttempt !== 0) {
    throw new TypeError("clone fork type CURRENT accepts only sourceRunAttempt zero");
  }
  if (options.requestId === "") {
    throw new TypeError("clone fork requestId must not be empty");
  }
  const taskQueue = options.taskQueue ?? "";
  validateFlowTaskQueue(taskQueue);
  return {
    sourceFlowId,
    sourceRunId: options.sourceRunId ?? "",
    flowId,
    requestId: options.requestId ?? crypto.randomUUID(),
    idReusePolicy: mapIdReusePolicy(options.idReusePolicy),
    flowAlreadyStartedOptions: options.ignoreAlreadyStarted === undefined
      ? undefined
      : { ignoreAlreadyStartedError: options.ignoreAlreadyStarted },
    flowConfigOverride: mapCloneForkFlowConfigOverride(options.configOverride, taskQueue),
    attributes: (options.attributes ?? []).map((initial) => mapInitialAttributeWrite(registered, initial)),
    flowTimeoutSeconds: seconds32(options.timeoutMs),
    reason: options.reason ?? "",
    pointType: mapCloneForkPointType(type),
    historyEventTime: options.historyEventTime?.toISOString() ?? "",
    stepType: options.stepType ?? "",
    stepExecutionId: options.stepExecutionId ?? "",
    stepMethod: mapTimeTravelStepMethod(options.stepMethod),
    eventId: BigInt(options.eventId ?? 0),
    runAttempt: sourceRunAttempt,
    subFlowResetPolicy: mapSubFlowResetPolicy(options.subFlowResetPolicy),
  };
}

// Sends no override when nothing changes, so the new Flow keeps every copied FlowConfig field.
function mapCloneForkFlowConfigOverride(
  config: FlowConfig | undefined,
  taskQueue: string,
): ProtoFlowConfig | undefined {
  if (config === undefined && taskQueue === "") {
    return undefined;
  }
  return {
    ...mapFlowConfig(config),
    workerTarget: taskQueue === "" ? undefined : { isPullMode: true, taskQueue },
  };
}

// Not-found concerns the source Flow; every other error concerns the new Flow.
function attributeCloneForkFlowNotFound(failure: unknown, sourceFlowId: string): unknown {
  if (
    failure instanceof DexServiceError
    && failure.subStatus === ErrorSubStatus.FLOW_NOT_EXISTS
    && isGrpcServiceError(failure.cause)
  ) {
    return translateServiceError(failure.cause, "cloneForkFlow", sourceFlowId, "existing");
  }
  return failure;
}

function mapCloneForkFlowResult(response: CloneForkFlowResponse): CloneForkFlowResult {
  if (response.runId === "") {
    throw new Error("cloneForkFlow response has no run ID");
  }
  return {
    runId: response.runId,
    sourceRunId: response.sourceRunId,
    sourceRunAttempt: response.sourceRunAttempt,
    sourceEventId: number64(response.sourceEventId),
  };
}

function mapTimeTravelStepMethod(
  method: TimeTravelStepMethod | undefined,
): ProtoFlowResetStepMethod {
  switch (method) {
    case TimeTravelStepMethod.WAIT_FOR:
      return ProtoFlowResetStepMethod.FLOW_RESET_STEP_METHOD_WAIT_FOR;
    case TimeTravelStepMethod.EXECUTE:
      return ProtoFlowResetStepMethod.FLOW_RESET_STEP_METHOD_EXECUTE;
    default:
      return ProtoFlowResetStepMethod.FLOW_RESET_STEP_METHOD_UNSPECIFIED;
  }
}

function mapDurability(value: "sync" | "async" | undefined): ProtoStepDurability {
  if (value === "sync") {
    return ProtoStepDurability.STEP_DURABILITY_SYNC;
  }
  if (value === "async") {
    return ProtoStepDurability.STEP_DURABILITY_ASYNC;
  }
  return ProtoStepDurability.STEP_DURABILITY_UNSPECIFIED;
}

function mapActiveStepExecution(
  flowId: string,
  step: ProtoActiveStepExecutionState,
): ActiveStepExecution {
  const separator = step.stepExecutionId.lastIndexOf("-");
  const executionNumber = Number(step.stepExecutionId.slice(separator + 1));
  if (separator <= 0 || !Number.isSafeInteger(executionNumber) || executionNumber < 1) {
    throw new TypeError(
      `Dex returned a malformed Step execution ID ${JSON.stringify(step.stepExecutionId)} for Flow ${flowId}`,
    );
  }
  const waitFor = mapStepMethodInvocation("waitFor", step.waitForInvocation);
  return {
    stepExecutionId: step.stepExecutionId,
    stepType: step.stepType,
    executionNumber,
    phase: step.phase === ProtoActiveStepPhase.ACTIVE_STEP_PHASE_WAITING ? "waiting" : "active",
    invocation: waitFor ?? mapStepMethodInvocation("execute", step.executeInvocation),
    lastFailure: mapStepMethodFailure(step.lastFailureInfo),
  };
}

function mapStepMethodInvocation(
  method: StepMethodName,
  invocation: ProtoStepMethodInvocationState | undefined,
): StepMethodInvocation | undefined {
  if (invocation === undefined) {
    return undefined;
  }
  return {
    method,
    phase: mapStepMethodInvocationPhase(invocation.phase),
    attempt: invocation.attempt,
    pendingReason: mapStepMethodPendingReason(invocation.pendingReason),
    pendingSince: invocation.pendingSinceTime,
    attemptStartedAt: invocation.attemptStartedTime,
    backoffFiresAt: invocation.backoffFiresAtTime,
  };
}

function mapStepMethodInvocationPhase(
  phase: ProtoStepMethodInvocationPhase,
): StepMethodInvocation["phase"] {
  switch (phase) {
    case ProtoStepMethodInvocationPhase.STEP_METHOD_INVOCATION_PHASE_PENDING:
      return "pending";
    case ProtoStepMethodInvocationPhase.STEP_METHOD_INVOCATION_PHASE_RUNNING:
      return "running";
    case ProtoStepMethodInvocationPhase.STEP_METHOD_INVOCATION_PHASE_BACKOFF:
      return "backoff";
    default:
      return "unspecified";
  }
}

function mapStepMethodPendingReason(
  reason: ProtoStepMethodPendingReason,
): StepMethodInvocation["pendingReason"] {
  switch (reason) {
    case ProtoStepMethodPendingReason.STEP_METHOD_PENDING_REASON_WAITING_FOR_WORKER:
      return "waitingForWorker";
    case ProtoStepMethodPendingReason.STEP_METHOD_PENDING_REASON_WAITING_FOR_SUPPORTING_WORKER:
      return "waitingForSupportingWorker";
    case ProtoStepMethodPendingReason.STEP_METHOD_PENDING_REASON_WAITING_FOR_LOCKS:
      return "waitingForLocks";
    default:
      return undefined;
  }
}

function mapStepMethodFailure(
  failure: ProtoStepMethodFailure | undefined,
): StepMethodFailureInfo | undefined {
  if (failure === undefined) {
    return undefined;
  }
  const details = failure.details;
  return {
    attempt: failure.attempt,
    errorType: details?.originalWorkerErrorType ?? "",
    detail: details?.originalWorkerErrorDetail || details?.detail || "",
    stackTrace: details?.originalWorkerErrorStackTrace ?? "",
    backendError: failure.backendError,
  };
}

function mapFlowStatus(status: ProtoFlowStatus): FlowStatus {
  switch (status) {
    case ProtoFlowStatus.FLOW_STATUS_RUNNING:
      return "running";
    case ProtoFlowStatus.FLOW_STATUS_COMPLETED:
      return "completed";
    case ProtoFlowStatus.FLOW_STATUS_FAILED:
      return "failed";
    case ProtoFlowStatus.FLOW_STATUS_SERVER_SIDE_TIMEOUT_INTERNAL_ONLY:
      return "serverSideTimeoutInternalOnly";
    case ProtoFlowStatus.FLOW_STATUS_TERMINATED:
      return "terminated";
    case ProtoFlowStatus.FLOW_STATUS_CANCELED:
      return "cancelled";
    default:
      throw new TypeError(`unsupported Flow status ${status}`);
  }
}

function mapFlowErrorType(type: ProtoFlowErrorType): FlowErrorTypeValue | undefined {
  switch (type) {
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_STEP_DECISION_FAILING_FLOW:
      return FlowErrorType.STEP_DECISION_FAILED;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_CLIENT_API_FAILING_FLOW:
      return FlowErrorType.CLIENT_API_FAILED;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_WORKER_API_FAIL:
      return FlowErrorType.WORKER_API_FAILED;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_INVALID_USER_FLOW_CODE:
      return FlowErrorType.INVALID_USER_FLOW_CODE;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_INTERNAL:
      return FlowErrorType.INTERNAL;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_FLOW_TIMEOUT:
      return FlowErrorType.FLOW_TIMEOUT;
    case ProtoFlowErrorType.FLOW_ERROR_TYPE_SUB_FLOW_ABANDONED:
      return FlowErrorType.SUB_FLOW_ABANDONED;
    default:
      return undefined;
  }
}

function resolveFlowTimeoutPolicy(
  flow: RegisteredFlow,
  timeoutSeconds: number,
  policy: FlowTimeoutPolicy | undefined,
): ProtoFlowTimeoutPolicy {
  const requested = policy ?? FlowTimeoutPolicy.DEFAULT;
  if (timeoutSeconds === 0) {
    if (requested !== FlowTimeoutPolicy.DEFAULT) {
      throw new RangeError("Flow timeout policy requires a positive timeout");
    }
    return ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_UNSPECIFIED;
  }
  const resolved = requested === FlowTimeoutPolicy.DEFAULT
    ? flow.hasTimeoutHandler
      ? FlowTimeoutPolicy.HANDLER
      : FlowTimeoutPolicy.FAIL
    : requested;
  if (resolved === FlowTimeoutPolicy.HANDLER && !flow.hasTimeoutHandler) {
    throw new TypeError(`Flow ${flow.name} does not implement handleTimeout`);
  }
  return {
    [FlowTimeoutPolicy.DEFAULT]: ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_UNSPECIFIED,
    [FlowTimeoutPolicy.FAIL]: ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_FAIL,
    [FlowTimeoutPolicy.CANCEL]: ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_CANCEL,
    [FlowTimeoutPolicy.HANDLER]: ProtoFlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_HANDLER,
  }[resolved];
}

function physicalName(name: string, instance?: string): string {
  if (instance === undefined) {
    return name;
  }
  return physicalMapName(name, instance);
}

interface SelectedAttributeRead {
  readonly definition: Attribute<unknown> | AttributeMap<unknown>;
  readonly codec: Codec<unknown>;
  readonly key: string;
}

function selectAttributeRead(
  flowId: string,
  read: AttributeRead<unknown>,
  position: number,
): SelectedAttributeRead {
  if (read instanceof Attribute) {
    return { definition: read, codec: read.codec, key: physicalName(read.name) };
  }
  if (read instanceof AttributeMapInstance) {
    return {
      definition: read.attributeMap,
      codec: read.attributeMap.codec,
      key: physicalName(read.attributeMap.name, read.instance),
    };
  }
  const value: unknown = read;
  if (value instanceof AttributeMap) {
    throw new TypeError(
      `getAttributes Flow ${flowId} AttributeMap ${value.name} requires an instance; ` +
        "pass attributeMap.instance(key)",
    );
  }
  throw new TypeError(
    `getAttributes Flow ${flowId} read ${position} must be an Attribute or an AttributeMap instance selection`,
  );
}

function isGrpcServiceError(failure: unknown): failure is ServiceError {
  return failure instanceof Error
    && typeof (failure as Partial<ServiceError>).code === "number"
    && (failure as Partial<ServiceError>).metadata instanceof Metadata;
}

function valueMappingDetail(failure: unknown): string {
  if (failure instanceof ValueMappingError) {
    const prefix = `Cannot ${failure.operation} Dex Value: `;
    return failure.message.startsWith(prefix) ? failure.message.slice(prefix.length) : failure.message;
  }
  return failure instanceof Error ? failure.message : String(failure);
}

function requireRPCInvokeDefinition(
  flow: RegisteredFlow,
  definition: { readonly name: string },
  kind: string,
): void {
  if (flow.persistence.get(definition.name) !== definition) {
    throw new FlowDefinitionError(
      `Flow ${flow.name} does not register ${kind} ${definition.name}`,
    );
  }
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function seconds(milliseconds: number | undefined): number {
  if (milliseconds === undefined) {
    return 0;
  }
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 0 || milliseconds % 1_000 !== 0) {
    throw new RangeError("duration must be a non-negative whole number of seconds");
  }
  return milliseconds / 1_000;
}

function isWaitForAttributeOptions(value: unknown): value is WaitForAttributeOptions {
  return typeof value === "object" && value !== null;
}

interface ClientRequestAttempt {
  readonly requestTimeoutSeconds: number;
  readonly deadline?: Date;
}

class ClientRequestBudget {
  private readonly deadlineMs: number | undefined;

  public constructor(requestTimeoutMs: number | undefined) {
    const requestTimeoutSeconds = seconds32(requestTimeoutMs);
    this.deadlineMs = requestTimeoutSeconds === 0
      ? undefined
      : performance.now() + requestTimeoutSeconds * 1_000;
  }

  public remainingMs(operation: string, flowId: string): number | undefined {
    if (this.deadlineMs === undefined) {
      return undefined;
    }
    const remainingMs = this.deadlineMs - performance.now();
    if (remainingMs <= 0) {
      throw this.timeoutError(operation, flowId);
    }
    return remainingMs;
  }

  public nextAttempt(operation: string, flowId: string): ClientRequestAttempt {
    if (this.deadlineMs === undefined) {
      return { requestTimeoutSeconds: 0 };
    }
    const remainingMs = this.deadlineMs - performance.now();
    if (remainingMs <= 0) {
      throw this.timeoutError(operation, flowId);
    }
    return {
      requestTimeoutSeconds: Math.ceil(remainingMs / 1_000),
      deadline: new Date(Date.now() + remainingMs),
    };
  }

  public hasDeadline(): boolean {
    // Trust the transport's deadline expiry; its timer can precede the monotonic budget.
    return this.deadlineMs !== undefined;
  }

  public timeoutError(operation: string, flowId: string): RequestTimeoutError {
    return new RequestTimeoutError(
      status.DEADLINE_EXCEEDED,
      ErrorSubStatus.REQUEST_TIMEOUT,
      "request timed out",
      operation,
      flowId,
    );
  }
}

function seconds32(milliseconds: number | undefined): number {
  const value = seconds(milliseconds);
  if (value > 2_147_483_647) {
    throw new RangeError("duration exceeds the int32 seconds range");
  }
  return value;
}

function heartbeatSeconds(milliseconds: number | undefined): number {
  const value = seconds(milliseconds);
  if (value > 2_147_483_647) {
    throw new RangeError("heartbeat timeout exceeds int32 seconds");
  }
  return value;
}

function number64(value: bigint | undefined): number {
  if (value === undefined) {
    return 0;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number)) {
    throw new RangeError("history event ID exceeds JavaScript's safe integer range");
  }
  return number;
}

function unary<Response>(
  target: {
    readonly operation: string;
    readonly flowId?: string;
    readonly requirement: "none" | "existing" | "active";
    readonly messagePrefix?: string;
  },
  invoke: (callback: (error: ServiceError | null, response: Response) => void) => unknown,
  payloadEncryption?: PayloadEncryption,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    invoke((error, response) => {
      if (error !== null) {
        translateServiceErrorOpeningText(error, target, payloadEncryption).then(reject, reject);
        return;
      }
      resolve(response);
    });
  });
}
