// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { Metadata, type ClientUnaryCall } from "@grpc/grpc-js";

import type { BlobCache } from "./blob-cache.js";
import { credentialInterceptors } from "./credential.js";
import { createFlowServiceChannel } from "./flow-service-tls.js";
import {
  flowDefinitionUploader,
  prepareFlowDefinitions,
  uploadWorkerFlowDefinitions,
  type PreparedFlowDefinition,
} from "./flow-definition-upload.js";
import {
  FlowServiceClient,
  type ServerInfo,
  type UploadFlowDefinitionsRequest,
  type UploadFlowDefinitionsResponse,
} from "./gen/dex.js";
import { registeredAttributeIndexes, registeredFlowTypes, type Registry } from "./flow.js";
import type { WorkerOptions } from "./options.js";
import { negotiateServerProtocol } from "./server-protocol.js";
import { sdkVersion } from "./sdk-version.generated.js";
import { requireNamedTaskQueueSupport } from "./task-queue.js";
import { ValueHydrator } from "./value-mapper.js";
import { PayloadEncryption, payloadEncryptionSettings } from "./payload-value-encryption.js";
import { WorkerDispatcher } from "./worker-dispatcher.js";
import { PullWorker } from "./pull-worker.js";

export { PullRegistrationError } from "./pull-registration.js";
export type { PullRegistrationState, PullQueueRegistrationState, WaitPullRegisteredOptions } from "./pull-registration.js";
export type { PullSlotStreamState } from "./pull-slot-streams.js";
import { PullRegistrationError, type PullRegistrationState, type WaitPullRegisteredOptions } from "./pull-registration.js";
import type { PullSlotStreamState } from "./pull-slot-streams.js";

type WorkerState = "created" | "starting" | "running" | "stopping" | "stopped" | "closed";

/**
 * Hosts registered Step and RPC handlers through outbound pull streams.
 *
 * A Worker is one-shot. Call `start` to register a slot of each kind or `run` to await
 * shutdown, then call `close`. Concurrent handlers must synchronize shared state.
 * `close` stops new tasks, half-closes idle streams, and lets busy handlers send final output before half-closing.
 * It drains for `stopDrainTimeoutMs`, then resets streams whose handler has not written final output,
 * cancels those handlers, and waits for them to return. Half-closed streams wait for server EOF until
 * the drain deadline and are then reset. A stream whose final output Dex has not yet confirmed, by ending
 * the stream or assigning its next task, gets 5 more seconds, so `close` can return up to 5 seconds later.
 * A handler that ignores cancellation can delay shutdown.
 * Changed in SDK v1.35.0: reserved RPC slots and protocol 4 require server-zd v0.1.17 or later.
 * Upgrade the Server first. See PullWorkerOptions for defaults, concurrency caps, and slot selection.
 *
 * @example
 * ```ts
 * const worker = new Worker(registry, cache);
 * await worker.start();
 * try { await worker.waitPullRegistered({ timeoutMs: 10_000 }); } finally { await worker.close(); }
 * ```
 */
export class Worker {
  private readonly flowService: InstanceType<typeof FlowServiceClient>;
  private readonly flowDefinitions: readonly PreparedFlowDefinition[];
  private flowDefinitionUploadCall: ClientUnaryCall | undefined;
  /** The in-flight GetServerInfo or SyncAttributeIndexes call that close cancels. */
  private startupCall: ClientUnaryCall | undefined;
  private readonly pullWorker: PullWorker;
  private readonly stopped: Promise<void>;
  private resolveStopped!: () => void;
  private state: WorkerState = "created";
  private negotiatedProtocolVersion = 0;
  private shutdownError: unknown;

  /**
   * Constructs a Worker without starting its task streams. Workers need only an outbound connection to the Dex Server.
   * Changed in 1.38.0: the default gRPC receive limit rose from 4 MiB to
   * `DEFAULT_GRPC_MAX_MESSAGE_BYTES` on FlowService calls and task streams, and a LoadBlobs
   * batch over the SDK's gRPC limit is split instead of failing.
   * @param registry - Flow definitions served by this Worker.
   * @param blobCache - Open cache used to hydrate large handler values. Only one open cache may
   * use its directory at a time; see {@link openBlobCache}.
   * @param options - Server connectivity, task capacity, bearer credential, startup settings, and gRPC message size limit; uses local defaults when omitted.
   * @throws {TypeError} When the Worker ID or `pull.taskQueue` is invalid, or `flowServiceTls` is set and the address or TLS settings are invalid.
   * @throws {RangeError} When a pull capacity or drain timeout is invalid, or `grpcMaxMessageBytes` is negative or not an integer.
   * @throws {Error} When a configured Flow definition cannot be loaded or two Flow definitions describe the same Flow type.
   * Changed in 1.45.0: loads `flowDefinitionPaths` and `flowDefinitions` and throws for an invalid or duplicate Flow definition.
   * Changed in 1.45.16: with `options.payloadCodec`, handlers receive decrypted Values, and the Worker
   * encrypts the Values, heartbeats, Stream messages, and error text it sends; see
   * {@link PayloadEncryptionOptions}. A decryption failure, or a handler result that sends an
   * Action permission mapping for an encrypted Attribute, fails the attempt. The constructor throws
   * {@link RangeError} when a payload encryption size limit is not a positive safe integer.
   */
  public constructor(
    public readonly registry: Registry,
    public readonly blobCache: BlobCache,
    public readonly options: WorkerOptions = {},
  ) {
    const payloadSettings = payloadEncryptionSettings(options);
    this.flowDefinitions = prepareFlowDefinitions(options.flowDefinitionPaths ?? [], options.flowDefinitions ?? []);
    const channel = createFlowServiceChannel(
      options.serverAddress ?? "localhost:8801",
      options.flowServiceTls,
      options.grpcMaxMessageBytes,
    );
    this.flowService = new FlowServiceClient(
      channel.target,
      channel.channelCredentials,
      { ...channel.channelOptions, interceptors: credentialInterceptors(options.credential) },
    );
    const payloadEncryption = new PayloadEncryption(payloadSettings);
    const dispatcher = new WorkerDispatcher(
      registry,
      new ValueHydrator(this.flowService, blobCache),
      () => this.negotiatedProtocolVersion,
      payloadEncryption,
    );
    try {
      this.pullWorker = new PullWorker(
        registry, dispatcher, channel, options.pull ?? {},
        options.credential, () => this.stopAfterPermanentRejection(),
        payloadEncryption,
      );
    } catch (failure) {
      this.flowService.close();
      throw failure;
    }
    this.stopped = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  /**
   * Negotiates the Server protocol, synchronizes indexes, and starts polling.
   * The promise resolves after one stream of each configured slot kind registers and the Server concurrency
   * limit is checked; call exactly once.
   * @returns A promise resolved after protocol negotiation, index synchronization, and the registration of each slot kind.
   * @throws {Error} The Server is incompatible, unreachable (the gRPC error is the cause), or startup fails.
   * @throws {Error} An explicit maxConcurrentTasks of a fixed Worker exceeds matching.maxConcurrentTasksCap, or the
   * cap leaves the clamped ceiling at or below reservedRpcTasks or below minOpenSlots; the Worker half-closes its streams.
   * @throws {PullRegistrationError} The Server permanently rejects every stream of a slot kind before any of that kind registers.
   * Changed in 1.45.0: uploads the configured Flow definitions before opening task streams, within
   * `attributeIndexSyncTimeoutMs` in total. An upload failure is logged and does not fail start;
   * `close` cancels an upload in flight.
   * Changed in 1.45.2: with a non-empty `pull.taskQueue`, start fails before opening task streams
   * when the Server protocol is older than 5. It rejects with {@link PullRegistrationError} when
   * the Server confirms every stream for a different task queue.
   * Changed in 1.45.7: start resolves after one stream of each slot kind has registered, as in the other
   * SDKs, instead of after the first stream of any kind, so it now resolves when `waitPullRegistered` does.
   * With `maxConcurrentTasks` unset, the default of 100 is clamped to the Server cap with a warning.
   * An unset `minOpenSlots` then defaults to `min(T, max(R + 1, CPU count))`, where T is the clamped
   * ceiling and R is the resolved `reservedRpcTasks`. The Worker is fixed when this floor equals T.
   * A Worker whose defaults may drop with the clamp opens one stream first;
   * see `PullWorkerOptions.maxConcurrentTasks` and `PullWorkerOptions.minOpenSlots`.
   * Changed in 1.45.17: `maxConcurrentTasks` defaults to 100, and an unset `minOpenSlots` makes most
   * Workers adaptive. A Worker whose unset `minOpenSlots` may drop with the clamp also opens one
   * stream first and clamps the default of 100 to the Server cap with a warning.
   * Changed in 1.45.18: `close` during protocol negotiation or Attribute index synchronization cancels
   * that request. Start then rejects at once with an error whose message ends with
   * "Worker stopped during startup", instead of waiting for the request and reporting its gRPC error.
   */
  public async start(): Promise<void> {
    if (this.state !== "created") {
      throw new Error(`Worker cannot start from state ${this.state}`);
    }
    this.state = "starting";
    try {
      const timeoutMs = this.options.attributeIndexSyncTimeoutMs ?? 120_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new RangeError("attributeIndexSyncTimeoutMs must be positive");
      }
      const trackStartupCall = (call: ClientUnaryCall | undefined) => { this.startupCall = call; };
      try {
        const serverInfo = await getServerInfo(this.flowService, timeoutMs, trackStartupCall);
        // `close` may run between the response and this continuation.
        this.throwIfStoppedDuringStartup();
        this.negotiatedProtocolVersion = negotiateServerProtocol(serverInfo, sdkVersion);
        requireNamedTaskQueueSupport(this.negotiatedProtocolVersion, this.pullWorker.taskQueue, "a pull Worker");
        await syncAttributeIndexes(this.flowService, this.registry, timeoutMs, trackStartupCall);
      } catch (failure) {
        // `close` changed the state and cancelled the request; report that instead of its gRPC error.
        this.throwIfStoppedDuringStartup(failure);
        throw failure;
      }
      this.throwIfStoppedDuringStartup();
      await uploadWorkerFlowDefinitions(
        (request, deadline) => this.uploadFlowDefinitions(request, deadline),
        this.flowDefinitions,
        registeredFlowTypes(this.registry),
        flowDefinitionUploader(sdkVersion),
        timeoutMs,
      );
      this.throwIfStoppedDuringStartup();
      this.pullWorker.start();
      await this.pullWorker.waitStarted();
      this.throwIfStoppedDuringStartup();
      this.state = "running";
    } catch (failure) {
      const endpoint = `pull Worker for ${this.options.serverAddress ?? "localhost:8801"}`;
      const startupError = failure instanceof PullRegistrationError ? failure
        : new Error(`cannot start TypeScript ${endpoint}: ${failure instanceof Error ? failure.message : String(failure)}`, { cause: failure });
      this.pullWorker.registration.stopped(startupError);
      // A concurrent close already released resources and owns the final state.
      if (this.state === "starting") {
        this.state = "stopped";
        await this.pullWorker.close();
        this.flowService.close();
        this.resolveStopped();
      }
      throw startupError;
    }
  }

  /**
   * Starts the Worker and waits until `close` completes shutdown.
   * @returns A promise resolved after graceful shutdown and handler completion.
   * @throws {Error} Startup or shutdown fails.
   * @throws {PullRegistrationError} A permanent rejection leaves a slot kind without registered streams when stopOnPermanentStreamRejection is enabled.
   */
  public async run(): Promise<void> {
    await this.start();
    await this.stopped;
    if (this.shutdownError !== undefined) throw this.shutdownError;
    if (this.options.pull?.stopOnPermanentStreamRejection === true && this.pullWorker.registration.permanentError !== undefined) {
      throw this.pullWorker.registration.permanentError;
    }
  }

  /**
   * Waits until at least one STEP_AND_RPC stream and, when reserved, one RPC_ONLY stream have registered.
   * Safe before or after start and for concurrent callers. Later calls resolve even after shutdown.
   * Reconnects do not reset completion. Use pullRegistrationState for ongoing readiness probes.
   * @param options - Optional AbortSignal and positive timeout in milliseconds; defaults to waiting indefinitely.
   * @returns A promise resolved after all configured slot kinds have registered once.
   * @throws {PullRegistrationError} A permanent rejection leaves a slot kind without another registered stream before readiness.
   * @throws {Error} Startup fails or the Worker stops before readiness.
   * @throws {RangeError} The timeout is invalid.
   * @throws {DOMException} The timeout expires; cancellation rejects with the signal's reason.
   * @example
   * ```ts
   * await worker.start();
   * await worker.waitPullRegistered({ timeoutMs: 10_000 });
   * console.log(worker.pullRegistrationState().isReady);
   * ```
   */
  public waitPullRegistered(options: WaitPullRegisteredOptions = {}): Promise<void> {
    return this.pullWorker.registration.wait(options);
  }

  /**
   * Returns the retained reserved RPC decline counter.
   * Changed in SDK v1.35.0: reserved slots accept only RPCs and this counter is always zero.
   * @deprecated Reserved slots never decline Steps for capacity. Always returns zero, including after close.
   * @returns The constant value zero.
   * @example
   * ```ts
   * const legacyCounter = worker.pullReservedRpcDeclines;
   * ```
   */
  public get pullReservedRpcDeclines(): number {
    return this.pullWorker.reservedRpcDeclines;
  }

  /**
   * Returns an independent snapshot of slot-kind registrations.
   * Readiness latches after every configured slot kind registers once. Only a permanent rejection with no
   * registered stream makes it false; re-registration clears the slot-kind error. Stop preserves readiness.
   * Changed in 1.45.2: each slot-kind snapshot carries the Worker's `taskQueue`.
   * @returns Current readiness and slot-kind snapshots.
   * See waitPullRegistered for a startup and readiness example. Treat errors as immutable.
   */
  public pullRegistrationState(): PullRegistrationState {
    return this.pullWorker.registration.snapshot();
  }

  /**
   * Returns an independent snapshot of the Worker's slot streams.
   *
   * Use it to observe how many Server streams the Worker holds and how many of them are busy, for
   * example in a debug endpoint or a periodic log line. It is most useful for an adaptive Worker,
   * whose `PullWorkerOptions.minOpenSlots` is below `maxConcurrentTasks` and whose stream count
   * varies with load. It is safe to call at any time, before, during, or after `start` and
   * `close`, and it never waits on the network. Readiness is separate: use
   * `pullRegistrationState` or `waitPullRegistered` for probes.
   *
   * Before `start` the counts are zero and the capacities come from the options. The first
   * registration may lower them to the Server's `matching.maxConcurrentTasksCap`. See
   * {@link PullSlotStreamState} for the meaning of each field.
   *
   * @returns A new snapshot object; changing it does not change the Worker.
   * @example
   * ```ts
   * const server = createServer((_request, response) => {
   *   const state = worker.pullSlotStreamState();
   *   response.end(`open=${state.open} busy=${state.busy} idle=${state.idle} rpcOnly=${state.rpcOnlyOpen} `
   *     + `orphaned=${state.orphanedHandlers} capacity=${state.totalCapacity}\n`);
   * });
   * ```
   * @since 1.45.7
   */
  public pullSlotStreamState(): PullSlotStreamState {
    return this.pullWorker.slotStreamState();
  }

  private uploadFlowDefinitions(
    request: UploadFlowDefinitionsRequest,
    deadline: Date,
  ): Promise<UploadFlowDefinitionsResponse> {
    return new Promise((resolve, reject) => {
      this.flowDefinitionUploadCall = this.flowService.uploadFlowDefinitions(
        request,
        new Metadata(),
        { deadline },
        (error, response) => {
          this.flowDefinitionUploadCall = undefined;
          if (error !== null) {
            reject(error);
            return;
          }
          resolve(response);
        },
      );
    });
  }

  private throwIfStoppedDuringStartup(cause?: unknown): void {
    if (this.state === "starting") return;
    throw cause === undefined
      ? new Error("Worker stopped during startup")
      : new Error("Worker stopped during startup", { cause });
  }

  private stopAfterPermanentRejection(): void {
    this.close().catch((failure: unknown) => {
      this.shutdownError = failure;
      this.resolveStopped();
    });
  }

  /**
   * Stops new tasks and drains handlers before releasing connections.
   * Idle streams half-close immediately. Busy streams send their final output before half-closing.
   * Tasks arriving after stop begins are dropped without running a handler, including after half-close.
   * Streams keep reading until the Server ends them.
   * After the drain timeout, streams whose handler has not written final output are reset, those handlers
   * are canceled, and close waits for them to return. A handler whose final output is written still half-closes.
   * Half-closed streams that the Server has not ended by the drain deadline are reset.
   * A stream whose final output the Server has not yet confirmed gets a 5-second flush grace after the deadline.
   * The Server confirms it by ending the stream or assigning the slot's next task.
   * Close can therefore return up to 5 seconds after the drain deadline.
   * Dex treats a task dropped on a reset stream as possibly run.
   * Changed in SDK v1.35.0: a graceful half-close returns unstarted tasks without consuming a retry.
   * Running handlers can finish and send output; a forced reset or disconnect loses this guarantee.
   * Calls before `start` and repeated calls after shutdown are safe.
   * Changed in 1.45.18: a close while `start` negotiates the Server protocol or synchronizes Attribute
   * indexes cancels that request, so the pending `start` rejects at once.
   */
  public async close(): Promise<void> {
    if (this.state === "closed") {
      return;
    }
    if (this.state === "created" || this.state === "starting") {
      this.state = "closed";
      this.startupCall?.cancel();
      this.flowDefinitionUploadCall?.cancel();
      await this.pullWorker.close();
      this.flowService.close();
      this.resolveStopped();
      return;
    }
    if (this.state === "running") {
      this.state = "stopping";
      try {
        await this.pullWorker.close();
      } finally {
        this.flowService.close();
        this.state = "stopped";
        this.resolveStopped();
      }
    } else {
      await this.stopped;
    }
    this.state = "closed";
  }
}

function getServerInfo(
  service: InstanceType<typeof FlowServiceClient>,
  timeoutMs: number,
  trackCall: (call: ClientUnaryCall | undefined) => void,
): Promise<ServerInfo> {
  return new Promise((resolve, reject) => {
    trackCall(service.getServerInfo({}, new Metadata(), { deadline: Date.now() + timeoutMs }, (error, info) => {
      trackCall(undefined);
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(info);
    }));
  });
}

function syncAttributeIndexes(
  service: InstanceType<typeof FlowServiceClient>,
  registry: Registry,
  timeoutMs: number,
  trackCall: (call: ClientUnaryCall | undefined) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    trackCall(service.syncAttributeIndexes(
      { attributeIndexes: Object.fromEntries(registeredAttributeIndexes(registry)) },
      new Metadata(),
      { deadline: Date.now() + timeoutMs },
      (error) => {
        trackCall(undefined);
        if (error !== null) {
          reject(error);
          return;
        }
        resolve();
      },
    ));
  });
}

