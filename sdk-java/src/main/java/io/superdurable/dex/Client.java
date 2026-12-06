/*
 * Legacy Materials in this file remain under their original licenses.
 * See LEGACY_NOTICES.md.
 */

/*
 * Modifications Copyright (c) 2026 Super Durable, Inc.
 *
 * Modifications after the Legacy Cutoff are licensed under the
 * Sustainable Use License 1.0.
 * Legacy Materials remain under their original licenses.
 * See LICENSE and LEGACY_NOTICES.md.
 */

package io.superdurable.dex;

import com.google.protobuf.Empty;
import com.google.protobuf.Timestamp;
import io.grpc.ManagedChannel;
import io.grpc.StatusRuntimeException;
import io.superdurable.dex.GrpcExceptionTranslator.FlowTargetRequirement;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowDefinitionException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.LongPollTimeoutException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import io.superdurable.dex.exceptions.WorkerInvocationException;
import io.superdurable.dex.exceptions.RequestTimeoutException;
import io.superdurable.dex.exceptions.ValueMappingException;
import io.superdurable.gen.AttributeSyncConfig;
import io.superdurable.gen.AttributeWrite;
import io.superdurable.gen.CloneForkFlowRequest;
import io.superdurable.gen.CloneForkFlowResponse;
import io.superdurable.gen.FlowAlreadyStartedOptions;
import io.superdurable.gen.FlowCloneForkPointType;
import io.superdurable.gen.FlowRunID;
import io.superdurable.gen.FlowResetStepMethod;
import io.superdurable.gen.FlowResetType;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.FlowStartOptions;
import io.superdurable.gen.GetAttributesRequest;
import io.superdurable.gen.GetAttributesResponse;
import io.superdurable.gen.GetFlowSummaryRequest;
import io.superdurable.gen.GetFlowSummaryResponse;
import io.superdurable.gen.IndexConfig;
import io.superdurable.gen.InvokeRPCRequest;
import io.superdurable.gen.KV;
import io.superdurable.gen.ReadStreamRequest;
import io.superdurable.gen.ReadStreamResponse;
import io.superdurable.gen.ListStreamMessagesRequest;
import io.superdurable.gen.ListStreamMessagesResponse;
import io.superdurable.gen.ResetFlowRequest;
import io.superdurable.gen.SearchFlowsRequest;
import io.superdurable.gen.SearchFlowsResponse;
import io.superdurable.gen.SearchFlowsResponseEntry;
import io.superdurable.gen.ServerInfo;
import io.superdurable.gen.SkipTimerRequest;
import io.superdurable.gen.StartFlowRequest;
import io.superdurable.gen.StopFlowRequest;
import io.superdurable.gen.UpdateFlowConfigRequest;
import io.superdurable.gen.Value;
import io.superdurable.gen.WaitForFlowRequest;
import io.superdurable.gen.WaitForStepCompletionRequest;
import io.superdurable.gen.AttributeMatchOperator;
import io.superdurable.gen.WaitForAttributeRequest;
import io.superdurable.gen.WaitForAttributeResponse;
import io.superdurable.gen.WriteStreamRequest;
import net.bytebuddy.ByteBuddy;
import net.bytebuddy.dynamic.loading.ClassLoadingStrategy;
import net.bytebuddy.dynamic.scaffold.subclass.ConstructorStrategy;
import net.bytebuddy.implementation.InvocationHandlerAdapter;
import net.bytebuddy.matcher.ElementMatchers;
import org.objenesis.ObjenesisStd;

import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Method;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.TreeSet;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;

/**
 * Provides synchronous, strongly typed operations for starting and controlling Dex Flows.
 *
 * <p>Construction is lazy and performs no network I/O. Every network method requires Server
 * protocol 4. The first network call reads the Server protocol and caches a compatible result.
 * An older Server causes {@link IllegalStateException} on that call and on every later call.
 * A Server that requires a newer protocol than this SDK supports causes the same error.
 * A failure to reach the Server during that check throws {@link DexServiceException}, as any
 * request does. The next call retries the check. The check counts against the call's request
 * timeout and gRPC Context deadline.
 *
 * <p>Changed in 1.35.0: the minimum server protocol is 4 (server-zd 0.1.17 or newer).
 * Upgrade the server before upgrading the SDK. A Step with no available Worker now waits in
 * Dex's durable queue without consuming a retry. RPC calls still require an available Worker
 * and fail rather than queue indefinitely.
 *
 * <p>All network methods block the calling thread until the gRPC request completes. Create one
 * client for a registered set of Flow definitions and reuse it across calls; the underlying gRPC
 * channel supports concurrent callers. The supplied {@link BlobCache} is borrowed and is not closed
 * by the client. Service failures use typed {@link DexServiceException} subclasses. Long-poll
 * operations can throw {@link LongPollTimeoutException}. {@link #waitForFlow(String)} returns a
 * {@link FlowResult} for every terminal status.
 *
 * <p>A {@link io.superdurable.dex.exceptions.FlowClosingException} means Dex rejected a request
 * during Flow close. Re-read retained terminal state before deciding what to do next. This error
 * does not prove an earlier request succeeded. Use named exception classes and their status
 * accessors rather than matching message text. Durable Step and Attribute waits transparently
 * reattach after transport long-poll expiry; {@link RequestTimeoutException} means the total
 * caller-visible request budget expired, not that the Flow or awaited condition failed.
 *
 * <pre>{@code
 * Registry registry = new Registry(Collections.<Flow<?>>singletonList(orderFlow));
 * try (Client client = new Client(registry, blobCache)) {
 *     String runId = client.startFlow(orderFlow, "order-123", input);
 *     OrderFlow rpc = client.newRpcStub(OrderFlow.class, "order-123", runId);
 *     OrderStatus status = client.invokeRPC(rpc::getStatus);
 *     OrderOutput output = client.waitForFlow("order-123").getSingleOutput(OrderOutput.class);
 * }
 * }</pre>
 */
public final class Client implements AutoCloseable {
    private static final long SERVER_INFO_TIMEOUT_SECONDS = 30L;
    private static final long NO_REQUEST_DEADLINE = 0L;
    // Bounds each wait for another caller's negotiation so Context cancellation is observed.
    private static final long NEGOTIATION_LOCK_POLL_NANOS = TimeUnit.MILLISECONDS.toNanos(50);

    private final Registry registry;
    private final BlobCache blobCache;
    private final ClientOptions options;
    private final ManagedChannel channel;
    private final FlowServiceGrpc.FlowServiceBlockingStub service;
    private final ValueMapper values;
    private final ValueHydrator hydrator;
    private final WorkerDispatcher mappings;
    private final NegotiatedServerProtocol serverProtocol = new NegotiatedServerProtocol();
    private final ReentrantLock serverProtocolNegotiationLock = new ReentrantLock();
    private volatile String serverProtocolIncompatibility;
    private final ThreadLocal<RPCInvokeOptions> rpcInvokeOptions =
            new ThreadLocal<RPCInvokeOptions>();

    /**
     * Creates a client using local development defaults.
     *
     * @param registry the nonnull registry of Flow definitions used for typed mapping
     * @param blobCache the nonnull cache used to hydrate blob-backed values
     * @throws IllegalArgumentException if either argument is {@code null}
     */
    public Client(final Registry registry, final BlobCache blobCache) {
        this(registry, blobCache, new ClientOptions());
    }

    /**
     * Creates a client with explicit connection, routing, and serialization options.
     *
     * @param registry the nonnull registry of Flow definitions used for typed mapping
     * @param blobCache the nonnull cache used to hydrate blob-backed values
     * @param options the nonnull client options
     * @throws IllegalArgumentException if any argument is {@code null}, or TLS settings or the TLS address are invalid
     */
    public Client(
            final Registry registry,
            final BlobCache blobCache,
            final ClientOptions options) {
        if (registry == null || blobCache == null || options == null) {
            throw new IllegalArgumentException("registry, blobCache, and options are required");
        }
        this.registry = registry;
        this.blobCache = blobCache;
        this.options = options;
        this.values = new ValueMapper(options.getObjectMapper());
        this.channel = GrpcMessageLimits.configureChannel(
                FlowServiceTlsTransport.channelBuilder(options.getServerAddress(), options.getFlowServiceTls()),
                options.getGrpcMaxMessageBytes())
                .build();
        final FlowServiceGrpc.FlowServiceBlockingStub serviceStub = FlowServiceGrpc.newBlockingStub(channel);
        this.service = options.getCredential() == null ? serviceStub
                : serviceStub.withCallCredentials(new GrpcCredential(options.getCredential()));
        this.hydrator = new ValueHydrator(service, blobCache, options.getCredential());
        this.mappings = new WorkerDispatcher(registry, values, hydrator, serverProtocol);
    }

    Registry getRegistry() {
        return registry;
    }

    BlobCache getBlobCache() {
        return blobCache;
    }

    ClientOptions getOptions() {
        return options;
    }

    /**
     * Starts a registered Flow using default start options.
     *
     * <p>Returns after Dex accepts the start, without waiting for a Step to run or the Flow to
     * complete. No Flow timeout is set by default. Use {@link StartFlowOptions} for timeouts,
     * request deduplication, and Flow ID reuse, then {@link #waitForFlow(String)} for completion.
     * The class example shows this start, RPC, and completion lifecycle.
     *
     * @param flow the exact Flow instance registered with this client
     * @param flowId the nonblank application-assigned Flow ID
     * @param input the typed start-Step input, or {@code null} for a Flow without a start Step
     * @param <I> the Flow start input type
     * @return the server-assigned run ID
     * @throws IllegalArgumentException if the Flow is unregistered, the ID is invalid, or the input
     *     does not match the registered start Step
     * @throws FlowAlreadyStartedException if the Flow ID conflicts with an existing execution
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the request
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <I> String startFlow(
            final Flow<I> flow,
            final String flowId,
            final I input) {
        return startFlow(flow, flowId, input, new StartFlowOptions());
    }

    /**
     * Starts a registered Flow with explicit start options.
     *
     * <p>Acceptance and completion have the same meaning as
     * {@link #startFlow(Flow, String, Object)}. Initial Attributes are part of the accepted start.
     * Reuse a request ID only for the same logical start; see {@link StartFlowOptions}.
     * To make a lost-response retry return the existing run, supply that same request ID and
     * enable {@link StartFlowOptions.Builder#ignoreAlreadyStarted(boolean)} together.
     *
     * @param flow the exact Flow instance registered with this client
     * @param flowId the nonblank application-assigned Flow ID
     * @param input the typed start-Step input, or {@code null} for a Flow without a start Step
     * @param startOptions timeout, scheduling, initial state, routing, and idempotency settings
     * @param <I> the Flow start input type
     * @return the server-assigned run ID
     * @throws IllegalArgumentException if the Flow, ID, input, or duration settings are invalid, if
     *     an initial value targets a {@link Attribute#hardDeleteOnNull()} Attribute and maps to a
     *     number or a Boolean, or if an initial Attribute's hard-delete setting differs from the
     *     definition registered for the Flow
     * @throws IllegalStateException if the Dex Server does not support protocol version 4, or
     *     a task queue is set and the Server protocol is older than 5. Changed in 1.45.1: sends
     *     {@link StartFlowOptions.Builder#taskQueue(String)} as the Flow's task queue.
     * @throws FlowAlreadyStartedException if the Flow ID conflicts with an existing execution
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the request
     */
    public <I> String startFlow(
            final Flow<I> flow,
            final String flowId,
            final I input,
            final StartFlowOptions startOptions) {
        final Registry.RegisteredFlow registered = registry.getFlow(flow.getFlowType());
        if (registered.getFlow() != flow) {
            throw new FlowDefinitionException(
                    "Flow instance is not registered: " + flow.getFlowType());
        }
        requireRegisteredHardDeleteSettings(registered, startOptions);
        final FlowTimeoutPolicy timeoutPolicy = resolveTimeoutPolicy(
                registered, startOptions.getTimeout(), startOptions.getTimeoutPolicy());
        final FlowStartOptions.Builder flowStartOptions = mapStartOptions(startOptions).toBuilder();
        for (AttributeWrite initialAttribute : flowStartOptions.getAttributesList()) {
            if (initialAttribute.getIsHardDeleteOnNull()) {
                negotiateServerProtocol();
                serverProtocol.requireHardDeleteAttributeSupport(initialAttribute.getKey());
            }
        }
        if (!startOptions.getTaskQueue().isEmpty()) {
            negotiateServerProtocol();
            serverProtocol.requireNamedTaskQueueSupport(startOptions.getTaskQueue(), "startFlow");
        }
        final io.superdurable.gen.FlowTimeoutHandlerOptions timeoutHandlerOptions =
                mappings.mapFlowTimeoutHandlerOptions(
                        registered,
                        startOptions.getTimeout(),
                        timeoutPolicy,
                        startOptions.getTimeoutHandlerOptions());
        if (timeoutHandlerOptions != null) {
            flowStartOptions.setTimeoutHandlerOptions(timeoutHandlerOptions);
        }
        final StartFlowRequest.Builder request = StartFlowRequest.newBuilder()
                .setFlowId(Attribute.requireName(flowId))
                .setFlowType(registered.getName())
                .setRequestId(startOptions.getRequestId() == null
                        ? UUID.randomUUID().toString()
                        : startOptions.getRequestId())
                .setFlowStartOptions(flowStartOptions);
        if (registered.getStartStep() != null) {
            final Class<?> inputType = registered.getStartStep().getStep().getInputType();
            if (input != null && !inputType.isInstance(input)) {
                throw new IllegalArgumentException(
                        "Flow input must be " + inputType.getName()
                                + ", got " + input.getClass().getName());
            }
            request.setStartStepType(registered.getStartStep().getName())
                    .setStepInput(values.encode(input));
            final io.superdurable.gen.StepOptions stepOptions = mappings.mapStepOptions(
                    registered,
                    registered.getStartStep().getDefaultStepOptions());
            final io.superdurable.gen.StepOptions.Builder mappedStep = stepOptions == null
                    ? io.superdurable.gen.StepOptions.newBuilder()
                    : stepOptions.toBuilder();
            mappedStep.setSkipWaitFor(registered.getStartStep().skipsWaitFor());
            request.setStepOptions(mappedStep);
        } else if (input != null) {
            throw new IllegalArgumentException("Flow without a start Step requires null input");
        }
        if (startOptions.getTimeout() != null) {
            request.setFlowTimeoutSeconds(seconds32(startOptions.getTimeout()));
        }
        if (timeoutPolicy != FlowTimeoutPolicy.DEFAULT) {
            request.setFlowTimeoutPolicy(mapFlowTimeoutPolicy(timeoutPolicy));
        }
        return call(() -> service.startFlow(request.build())).getRunId();
    }

    private static void requireRegisteredHardDeleteSettings(
            final Registry.RegisteredFlow flow,
            final StartFlowOptions startOptions) {
        for (StartFlowOptions.AttributeInitialization initialization : startOptions.getAttributes()) {
            final PersistenceDefinition definition = initialization.getDefinition();
            final PersistenceDefinition registered = flow.getPersistence().get(definition.getName());
            if (registered != null
                    && registered.isHardDeleteOnNull() != definition.isHardDeleteOnNull()) {
                throw new IllegalArgumentException(
                        "initial Attribute " + definition.getName()
                                + " hardDeleteOnNull setting differs from Flow " + flow.getName()
                                + " registration");
            }
        }
    }

    void negotiateServerProtocol() {
        negotiateServerProtocol(NO_REQUEST_DEADLINE);
    }

    void negotiateServerProtocol(final long deadlineNanos) {
        negotiateServerProtocol(deadlineNanos, null);
    }

    // deadlineNanos is a System.nanoTime() deadline, or NO_REQUEST_DEADLINE.
    // A non-null detailPrefix starts the detail of a translated failure.
    private void negotiateServerProtocol(final long deadlineNanos, final String detailPrefix) {
        if (serverProtocol.isNegotiated()) {
            return;
        }
        throwIfServerProtocolIncompatible();
        acquireServerProtocolNegotiationLock(deadlineNanos, detailPrefix);
        try {
            if (serverProtocol.isNegotiated()) {
                return;
            }
            throwIfServerProtocolIncompatible();
            final ServerInfo serverInfo = readServerInfo(deadlineNanos, detailPrefix);
            try {
                serverProtocol.recordNegotiatedVersion(ServerProtocolCompatibility.negotiate(
                        serverInfo, ServerProtocolCompatibility.sdkVersion()));
            } catch (ServerProtocolCompatibility.IncompatibleServerProtocolException incompatible) {
                serverProtocolIncompatibility = incompatible.getMessage();
                throw incompatible;
            }
        } finally {
            serverProtocolNegotiationLock.unlock();
        }
    }

    private void throwIfServerProtocolIncompatible() {
        final String incompatibility = serverProtocolIncompatibility;
        if (incompatibility != null) {
            throw new IllegalStateException(incompatibility);
        }
    }

    private void acquireServerProtocolNegotiationLock(final long deadlineNanos,
            final String detailPrefix) {
        final io.grpc.Context callerContext = io.grpc.Context.current();
        final long lockDeadlineNanos = earliestCallerDeadline(deadlineNanos);
        try {
            while (true) {
                if (callerContext.isCancelled()) {
                    throw GrpcExceptionTranslator.translate(
                            io.grpc.Contexts.statusFromCancelled(callerContext).asRuntimeException(),
                            FlowTargetRequirement.NONE, null, detailPrefix);
                }
                long waitNanos = NEGOTIATION_LOCK_POLL_NANOS;
                if (lockDeadlineNanos != NO_REQUEST_DEADLINE) {
                    final long remainingNanos = lockDeadlineNanos - System.nanoTime();
                    if (remainingNanos <= 0) {
                        break;
                    }
                    waitNanos = Math.min(waitNanos, remainingNanos);
                }
                if (serverProtocolNegotiationLock.tryLock(waitNanos, TimeUnit.NANOSECONDS)) {
                    return;
                }
            }
        } catch (InterruptedException interruption) {
            Thread.currentThread().interrupt();
            throw GrpcExceptionTranslator.translate(io.grpc.Status.CANCELLED
                    .withDescription("interrupted while waiting for Server protocol negotiation")
                    .withCause(interruption).asRuntimeException(), FlowTargetRequirement.NONE, null, detailPrefix);
        }
        throw GrpcExceptionTranslator.translate(io.grpc.Status.DEADLINE_EXCEEDED
                .withDescription("request deadline expired during Server protocol negotiation")
                .asRuntimeException(), FlowTargetRequirement.NONE, null, detailPrefix);
    }

    // Combines the request budget with the caller's gRPC Context deadline.
    private static long earliestCallerDeadline(final long deadlineNanos) {
        final io.grpc.Deadline contextDeadline = io.grpc.Context.current().getDeadline();
        if (contextDeadline == null) {
            return deadlineNanos;
        }
        final long contextDeadlineNanos = System.nanoTime()
                + contextDeadline.timeRemaining(TimeUnit.NANOSECONDS);
        return deadlineNanos == NO_REQUEST_DEADLINE
                ? contextDeadlineNanos : Math.min(deadlineNanos, contextDeadlineNanos);
    }

    private ServerInfo readServerInfo(final long deadlineNanos, final String detailPrefix) {
        long timeoutNanos = TimeUnit.SECONDS.toNanos(SERVER_INFO_TIMEOUT_SECONDS);
        if (deadlineNanos != NO_REQUEST_DEADLINE) {
            timeoutNanos = Math.min(timeoutNanos, deadlineNanos - System.nanoTime());
        }
        if (timeoutNanos <= 0) {
            throw GrpcExceptionTranslator.translate(io.grpc.Status.DEADLINE_EXCEEDED
                    .withDescription("request deadline expired before Server protocol negotiation")
                    .asRuntimeException(), FlowTargetRequirement.NONE, null, detailPrefix);
        }
        final FlowServiceGrpc.FlowServiceBlockingStub serverInfoService =
                service.withDeadlineAfter(timeoutNanos, TimeUnit.NANOSECONDS);
        try {
            return GrpcCredential.callUnaryWithRetry(options.getCredential(),
                    () -> serverInfoService.getServerInfo(Empty.getDefaultInstance()));
        } catch (StatusRuntimeException failure) {
            throw GrpcExceptionTranslator.translate(failure, FlowTargetRequirement.NONE, null, detailPrefix);
        }
    }

    static FlowTimeoutPolicy resolveTimeoutPolicy(
            final Registry.RegisteredFlow flow,
            final Duration timeout,
            final FlowTimeoutPolicy policy) {
        final boolean hasPositiveTimeout = timeout != null
                && !timeout.isZero()
                && !timeout.isNegative();
        if (!hasPositiveTimeout) {
            if (policy != FlowTimeoutPolicy.DEFAULT) {
                throw new IllegalArgumentException(
                        "Flow timeout policy requires a positive timeout");
            }
            return FlowTimeoutPolicy.DEFAULT;
        }
        final FlowTimeoutPolicy resolved = policy == FlowTimeoutPolicy.DEFAULT
                ? (flow.hasTimeoutHandler() ? FlowTimeoutPolicy.HANDLER : FlowTimeoutPolicy.FAIL)
                : policy;
        if (resolved == FlowTimeoutPolicy.HANDLER && !flow.hasTimeoutHandler()) {
            throw new IllegalArgumentException(
                    "Flow " + flow.getName() + " does not override handleTimeout");
        }
        return resolved;
    }

    static io.superdurable.gen.FlowTimeoutPolicy mapFlowTimeoutPolicy(
            final FlowTimeoutPolicy policy) {
        switch (policy) {
            case FAIL:
                return io.superdurable.gen.FlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_FAIL;
            case CANCEL:
                return io.superdurable.gen.FlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_CANCEL;
            case HANDLER:
                return io.superdurable.gen.FlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_HANDLER;
            default:
                return io.superdurable.gen.FlowTimeoutPolicy.FLOW_TIMEOUT_POLICY_UNSPECIFIED;
        }
    }

    /**
     * Creates a strongly typed RPC stub targeting the current run of a Flow.
     *
     * @param rpcClass the non-final registered Flow class containing {@link RPC} methods
     * @param flowId the target Flow ID
     * @param <T> the concrete Flow class
     * @return a constructor-free stub whose RPC methods perform client requests
     * @throws IllegalArgumentException if the class is unregistered, final, or cannot be subclassed
     */
    public <T> T newRpcStub(final Class<T> rpcClass, final String flowId) {
        return newRpcStub(rpcClass, flowId, "");
    }

    /**
     * Creates a strongly typed RPC stub targeting a specific Flow run.
     *
     * <p>Dex subclasses the class with ByteBuddy and allocates the stub without invoking a
     * constructor. RPC methods and the containing class must therefore be non-final. Kotlin classes
     * and methods are final by default and must be declared {@code open}.
     *
     * <p>A non-empty run ID makes every {@code invokeRPC} call through this stub target that one
     * run instead of the active or latest run. Use it when the caller tracks one run, such as a
     * parent that started a child Flow and recorded the run ID that {@link #startFlow} returned.
     * A query-only RPC, one without locks, transactional execution, or durable effects, can read
     * a closed run that Dex still retains. An RPC that needs an active execution throws
     * {@link FlowNotActiveOrNotFoundException} when that run is closed; it never runs on a newer
     * run of the same Flow ID. A run that does not exist or belongs to another Flow ID also throws
     * {@link FlowNotActiveOrNotFoundException}. Request IDs are recorded per run, so a retry with
     * the same {@link RPCInvokeOptions.Builder#requestId(String) request ID} deduplicates against
     * that run only. A run ID that is not in canonical 36-character lowercase hyphenated UUID form
     * makes the call throw a {@link DexServiceException} whose code is {@code INVALID_ARGUMENT}.
     *
     * <pre>{@code
     * OrderFlow trackedRun = client.newRpcStub(OrderFlow.class, "order-42", childRunId);
     * OrderStatus status = client.invokeRPC(trackedRun::getStatus);
     * }</pre>
     *
     * @param rpcClass the non-final registered Flow class containing {@link RPC} methods
     * @param flowId the target Flow ID
     * @param runId the target run ID, or an empty string for the current run
     * @param <T> the concrete Flow class
     * @return a constructor-free typed RPC stub
     * @throws IllegalArgumentException if the class is unregistered, final, or cannot be subclassed
     */
    public <T> T newRpcStub(
            final Class<T> rpcClass,
            final String flowId,
            final String runId) {
        final Registry.RegisteredFlow flow = registry.getFlow(rpcClass);
        try {
            final Class<? extends T> stubClass = new ByteBuddy()
                    .subclass(rpcClass, ConstructorStrategy.Default.NO_CONSTRUCTORS)
                    .method(ElementMatchers.isAnnotatedWith(RPC.class))
                    .intercept(InvocationHandlerAdapter.of(
                            new RpcInvocationHandler(new RpcTarget(flow, flowId, runId))))
                    .make()
                    .load(rpcClass.getClassLoader(), ClassLoadingStrategy.Default.INJECTION)
                    .getLoaded();
            return new ObjenesisStd().newInstance(stubClass);
        } catch (RuntimeException exception) {
            throw new FlowDefinitionException(
                    "RPC stub could not subclass " + rpcClass.getName(), exception);
        }
    }

    /**
     * Invokes a function-style RPC with one input and returns its typed output.
     *
     * <p>A non-transactional RPC without Attribute locks starts with a read-only invocation. A
     * retained terminal execution can serve the query when the handler returns no durable effects.
     * Locks, transactional execution, returned effects, or server policy can require an active
     * execution.
     *
     * <p>The call blocks until the output is decoded. RPCs do not use Step retry policies.
     * If the lock wait expires or the queue is full, retry the lock-conflict exception with application
     * backoff and keep the operation idempotent. No available Worker produces a service error after the dispatch
     * wait, which is bounded by the caller's deadline. The class example shows a typed stub call.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param input the typed RPC input
     * @param <I> the RPC input type
     * @param <O> the RPC output type
     * @return the decoded RPC output
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <I, O> O invokeRPC(
            final RpcDefinitions.RpcFunc1<I, O> rpcStubMethod,
            final I input) {
        return rpcStubMethod.execute(null, input).getOutput();
    }

    /**
     * Invokes a function-style RPC with one input and runtime-selected map instances.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param input the typed RPC input
     * @param invokeOptions additive Attribute-map locks, exact map-instance loads, and a request ID
     * @param <I> the RPC input type
     * @param <O> the RPC output type
     * @return the decoded RPC output
     * @throws FlowDefinitionException if an option references a definition outside the RPC Flow
     * @throws IllegalArgumentException if {@code invokeOptions} is {@code null}
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <I, O> O invokeRPC(
            final RpcDefinitions.RpcFunc1<I, O> rpcStubMethod,
            final I input,
            final RPCInvokeOptions invokeOptions) {
        return withRPCInvokeOptions(
                invokeOptions,
                () -> rpcStubMethod.execute(null, input).getOutput());
    }

    /**
     * Invokes a function-style RPC without application input.
     *
     * <p>A retained terminal execution can serve a query-only RPC. Locks, transactional
     * execution, returned effects, or server policy can require an active execution.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param <O> the RPC output type
     * @return the decoded RPC output
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <O> O invokeRPC(final RpcDefinitions.RpcFunc0<O> rpcStubMethod) {
        return rpcStubMethod.execute(null).getOutput();
    }

    /**
     * Invokes a function-style RPC without application input and adds map-instance selections.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param invokeOptions additive Attribute-map locks, exact map-instance loads, and a request ID
     * @param <O> the RPC output type
     * @return the decoded RPC output
     * @throws FlowDefinitionException if an option references a definition outside the RPC Flow
     * @throws IllegalArgumentException if {@code invokeOptions} is {@code null}
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <O> O invokeRPC(
            final RpcDefinitions.RpcFunc0<O> rpcStubMethod,
            final RPCInvokeOptions invokeOptions) {
        return withRPCInvokeOptions(
                invokeOptions,
                () -> rpcStubMethod.execute(null).getOutput());
    }

    /**
     * Invokes a procedure-style RPC with one input.
     *
     * <p>A retained terminal execution can serve a query-only RPC. Locks, transactional
     * execution, returned effects, or server policy can require an active execution.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param input the typed RPC input
     * @param <I> the RPC input type
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <I> void invokeRPC(
            final RpcDefinitions.RpcProc1<I> rpcStubMethod,
            final I input) {
        rpcStubMethod.execute(null, input);
    }

    /**
     * Invokes a procedure-style RPC with one input and runtime-selected map instances.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param input the typed RPC input
     * @param invokeOptions additive Attribute-map locks, exact map-instance loads, and a request ID
     * @param <I> the RPC input type
     * @throws FlowDefinitionException if an option references a definition outside the RPC Flow
     * @throws IllegalArgumentException if {@code invokeOptions} is {@code null}
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <I> void invokeRPC(
            final RpcDefinitions.RpcProc1<I> rpcStubMethod,
            final I input,
            final RPCInvokeOptions invokeOptions) {
        withRPCInvokeOptions(invokeOptions, () -> {
            rpcStubMethod.execute(null, input);
            return null;
        });
    }

    /**
     * Invokes a procedure-style RPC without application input.
     *
     * <p>A retained terminal execution can serve a query-only RPC. Locks, transactional
     * execution, returned effects, or server policy can require an active execution.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void invokeRPC(final RpcDefinitions.RpcProc0 rpcStubMethod) {
        rpcStubMethod.execute(null);
    }

    /**
     * Invokes a procedure-style RPC without input and adds map-instance selections.
     *
     * @param rpcStubMethod a direct method reference from a stub created by this client
     * @param invokeOptions additive Attribute-map locks, exact map-instance loads, and a request ID
     * @throws FlowDefinitionException if an option references a definition outside the RPC Flow
     * @throws IllegalArgumentException if {@code invokeOptions} is {@code null}
     * @throws FlowNotActiveOrNotFoundException if the Flow is missing or the selected path cannot use
     *     its closed execution
     * @throws RpcLockConflictException if the RPC cannot acquire its Attribute locks
     * @throws WorkerInvocationException if worker code fails while executing the RPC
     * @throws DexServiceException if Dex otherwise rejects or cannot complete the RPC
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void invokeRPC(
            final RpcDefinitions.RpcProc0 rpcStubMethod,
            final RPCInvokeOptions invokeOptions) {
        withRPCInvokeOptions(invokeOptions, () -> {
            rpcStubMethod.execute(null);
            return null;
        });
    }

    /**
     * Appends one typed best-effort Stream message with producer metadata.
     *
     * <p>Each call appends a new message. The source is informational and may be reused, including
     * by concurrent producers. A source may contain {@code #}.
     *
     * @param flowId the logical Flow instance ID; the Flow need not exist or be active
     * @param stream the exact Stream registered in one Flow schema
     * @param source the nonblank producer description returned with the message
     * @param value the typed message to append
     * @param <T> the Stream message type
     * @throws FlowDefinitionException if the Stream is not registered
     * @throws IllegalArgumentException if the Flow ID or source is invalid
     * @throws DexServiceException if Dex cannot append the message
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> void writeStream(
            final String flowId,
            final Stream<T> stream,
            final String source,
            final T value) {
        final String validatedSource = Attribute.requireName(source);
        final Registry.RegisteredFlow flow = registry.getFlow(stream);
        call(() -> service.writeStream(WriteStreamRequest.newBuilder()
                .setFlowId(Attribute.requireName(flowId))
                .setFlowType(flow.getName())
                .setStreamName(stream.getStreamName())
                .setStreamCapacityBytes(stream.getStreamCapacityBytes())
                .setValue(values.encode(value))
                .setSource(validatedSource)
                .build()));
    }

    /**
     * Blocks for the next retained Stream message using the server default wait.
     *
     * @param flowId the logical Flow instance ID
     * @param stream the exact Stream registered in one Flow schema
     * @param resumeToken the prior token, or empty for the retained head
     * @param <T> the Stream message type
     * @return the decoded message and resumable metadata
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> StreamMessage<T> readStream(
            final String flowId,
            final Stream<T> stream,
            final String resumeToken) {
        return readStream(flowId, stream, resumeToken, null);
    }

    /**
     * Blocks for the next retained Stream message with an explicit long-poll duration.
     *
     * @param flowId the logical Flow instance ID
     * @param stream the exact Stream registered in one Flow schema
     * @param resumeToken the prior token, or empty for the retained head
     * @param timeout the nonnegative whole-second server wait, or {@code null} for its default
     * @param <T> the Stream message type
     * @return the decoded message and resumable metadata
     * @throws LongPollTimeoutException if no message arrives before the wait expires
     * @throws FlowDefinitionException if the Stream is not registered
     * @throws DexServiceException if Dex cannot read the Stream
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> StreamMessage<T> readStream(
            final String flowId,
            final Stream<T> stream,
            final String resumeToken,
            final Duration timeout) {
        final Registry.RegisteredFlow flow = registry.getFlow(stream);
        final ReadStreamRequest.Builder request = ReadStreamRequest.newBuilder()
                .setFlowId(Attribute.requireName(flowId))
                .setFlowType(flow.getName())
                .setStreamName(stream.getStreamName())
                .setResumeToken(resumeToken == null ? "" : resumeToken);
        if (timeout != null) {
            request.setWaitTimeSeconds(seconds32(timeout));
        }
        final ReadStreamResponse response = call(() -> service.readStream(request.build()));
        if (!response.hasMessage()
                || !response.getMessage().hasValue()
                || !response.getMessage().hasCreatedTime()
                || response.getMessage().getResumeToken().isEmpty()) {
            throw new IllegalStateException("Dex returned an incomplete Stream message");
        }
        @SuppressWarnings("unchecked")
        final T value = (T) values.decode(
                response.getMessage().getValue(),
                stream.getValueType());
        return new StreamMessage<T>(
                value,
                response.getMessage().getResumeToken(),
                instant(response.getMessage().getCreatedTime()),
                response.getMessage().getSource());
    }

    /**
     * Returns one newest-first page of retained Stream messages without waiting for writes.
     *
     * <p>An empty token starts at the retained tail. Pass the returned next-page token unchanged
     * to read older messages. Stream trimming may remove messages between pages.
     *
     * @param flowId the logical Flow instance ID used as the Stream instance key
     * @param stream the exact Stream registered in one Flow schema
     * @param pageSize the positive maximum count within the server-configured limit
     * @param beforePageToken the preceding page token, or empty for the first page
     * @param <T> the Stream message type
     * @return decoded messages in newest-first order and the next-page token
     * @throws IllegalArgumentException if {@code pageSize} is not positive
     * @throws FlowDefinitionException if the Stream is not registered
     * @throws DexServiceException if Dex cannot list the Stream
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> StreamMessagesPage<T> listStreamMessages(
            final String flowId,
            final Stream<T> stream,
            final int pageSize,
            final String beforePageToken) {
        if (pageSize < 1) {
            throw new IllegalArgumentException("Stream page size must be positive");
        }
        final Registry.RegisteredFlow flow = registry.getFlow(stream);
        final ListStreamMessagesResponse response = call(() -> service.listStreamMessages(
                ListStreamMessagesRequest.newBuilder()
                        .setFlowId(Attribute.requireName(flowId))
                        .setFlowType(flow.getName())
                        .setStreamName(stream.getStreamName())
                        .setPageSize(pageSize)
                        .setBeforePageToken(beforePageToken == null ? "" : beforePageToken)
                        .build()));
        final List<StreamMessage<T>> messages = new ArrayList<StreamMessage<T>>(
                response.getMessagesCount());
        for (io.superdurable.gen.StreamMessage message : response.getMessagesList()) {
            if (!message.hasValue()
                    || !message.hasCreatedTime()
                    || message.getResumeToken().isEmpty()) {
                throw new IllegalStateException("Dex returned an incomplete Stream message");
            }
            @SuppressWarnings("unchecked")
            final T value = (T) values.decode(message.getValue(), stream.getValueType());
            messages.add(new StreamMessage<T>(
                    value,
                    message.getResumeToken(),
                    instant(message.getCreatedTime()),
                    message.getSource()));
        }
        return new StreamMessagesPage<T>(messages, response.getNextPageToken());
    }

    /**
     * Cancels a running Flow without an explicit reason.
     *
     * @param flowId the target Flow ID
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot stop the Flow
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void stopFlow(final String flowId) {
        stopFlow(flowId, new StopFlowOptions());
    }

    /**
     * Stops a running Flow with explicit terminal behavior.
     *
     * <p>The default is cooperative cancellation; {@link StopType} also supports termination,
     * failure, and completion. {@link StopType#GRACEFUL_COMPLETE} and
     * {@link StopType#FORCE_COMPLETE} complete the Flow with the output of
     * {@link StopFlowOptions} as a result, like the graceful and force complete Step decisions.
     * This request does not wait for application threads or external side effects
     * to stop. Handlers must honor interruption and keep effects idempotent. Use
     * {@link #waitForFlow(String)} to observe the terminal Flow result. See
     * {@link StopFlowOptions} for a complete stop example.
     *
     * <p>{@link StopFlowOptions#withRunId(String)} stops one exact run instead of the active run.
     * Such a stop never affects a newer run of the same Flow ID. When that run has already
     * closed, this method throws {@link FlowNotActiveOrNotFoundException}.
     *
     * <p>Changed in 1.45.3: accepts {@link StopType#GRACEFUL_COMPLETE},
     * {@link StopType#FORCE_COMPLETE}, and a {@link StopFlowOptions} output.
     *
     * <p>Changed in 1.45.3: sends the run ID of {@link StopFlowOptions#withRunId(String)}.
     *
     * @param flowId the target Flow ID
     * @param stopOptions the stop mode, optional reason, optional output, and optional run ID
     * @throws IllegalArgumentException if the options carry an output for a stop type that does
     *     not complete the Flow; the Client sends no request
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution, or the
     *     run that the options select has closed, does not exist, or belongs to another Flow ID
     * @throws DexServiceException if Dex otherwise cannot stop the Flow; a run ID that is not in
     *     canonical UUID form fails with code {@code INVALID_ARGUMENT}
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void stopFlow(final String flowId, final StopFlowOptions stopOptions) {
        final StopFlowRequest request = mapStopFlowRequest(flowId, stopOptions);
        call(() -> service.stopFlow(request), FlowTargetRequirement.ACTIVE, flowId);
    }

    private StopFlowRequest mapStopFlowRequest(
            final String flowId,
            final StopFlowOptions stopOptions) {
        final StopType type = stopOptions.getType();
        final StopFlowRequest.Builder request = StopFlowRequest.newBuilder()
                .setFlowId(flowId)
                .setRunId(stopOptions.getRunId())
                .setReason(stopOptions.getReason() == null ? "" : stopOptions.getReason())
                .setStopType(mapStopType(type));
        if (stopOptions.getOutput() == null) {
            return request.build();
        }
        if (type != StopType.GRACEFUL_COMPLETE && type != StopType.FORCE_COMPLETE) {
            throw new IllegalArgumentException(
                    "StopFlowOptions output requires StopType.GRACEFUL_COMPLETE or "
                            + "StopType.FORCE_COMPLETE");
        }
        return request.setOutput(values.encode(stopOptions.getOutput())).build();
    }

    /**
     * Blocks until a Flow reaches any terminal status.
     *
     * <p>Returns failed, canceled, timed-out, and terminated results as well as successful ones;
     * inspect {@link FlowResult#getStatus()} before decoding completion outputs. This overload
     * imposes no overall timeout. A transport or caller deadline can still end the request.
     * Use the duration overload for a bounded long poll. The class example shows a completion wait.
     * To wait for one exact run, which may be older than the latest run, use
     * {@link #waitForFlowRun(String, String)}.
     *
     * @param flowId the target Flow ID
     * @return the terminal Flow result
     * @throws FlowNotFoundException if no matching Flow execution exists
     * @throws DexServiceException if Dex otherwise cannot complete the wait request
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public FlowResult waitForFlow(final String flowId) {
        return waitForFlow(flowId, null);
    }

    /**
     * Blocks for a bounded duration until a Flow reaches any terminal status.
     *
     * @param flowId the target Flow ID
     * @param timeout the nonnegative whole-second long-poll duration, or {@code null} for no bound
     * @return the terminal Flow result
     * @throws LongPollTimeoutException if {@code timeout} expires while the Flow remains running
     * @throws IllegalArgumentException if {@code timeout} is not a supported whole-second duration
     * @throws FlowNotFoundException if no matching Flow execution exists
     * @throws DexServiceException if Dex otherwise cannot complete the wait request
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public FlowResult waitForFlow(
            final String flowId,
            final Duration timeout) {
        return waitForFlowResult(flowId, "", timeout);
    }

    /**
     * Blocks until one exact run of a Flow ID reaches any terminal status.
     *
     * <p>Use it when the caller tracks one run, such as a parent that started a child Flow under
     * a business Flow ID and recorded the run ID that {@link #startFlow} returned.
     * {@link #waitForFlow(String)} waits for the latest run instead, which may be a newer run than
     * the tracked one. When the tracked run has already closed, this method returns its result at
     * once, even while a newer run of the same Flow ID is running.
     *
     * <p>Like {@link #waitForFlow(String)}, it returns failed, canceled, timed-out, and terminated
     * results as well as successful ones, and imposes no overall timeout. A transport or caller
     * deadline can still end the request. Use {@link #waitForFlowRun(String, String, Duration)}
     * for a bounded long poll.
     *
     * <pre>{@code
     * try {
     *     FlowResult result = client.waitForFlowRun("shipment-42", claimedRunId);
     *     if (result.getStatus() == FlowStatus.COMPLETED) {
     *         recordShipment(result.getSingleOutput(Receipt.class));
     *     }
     * } catch (FlowNotFoundException gone) {
     *     recordShipmentUnavailable();
     * }
     * }</pre>
     *
     * @param flowId the target Flow ID
     * @param runId the non-blank run ID, such as one {@link #startFlow} returned
     * @return the terminal result of that run
     * @throws IllegalArgumentException before any request if {@code runId} is null or blank
     * @throws FlowNotFoundException if the run does not exist, belongs to another Flow ID, or is
     *     being deleted after its retention period
     * @throws DexServiceException if Dex otherwise cannot complete the wait request; a run ID that
     *     is not in canonical 36-character lowercase hyphenated UUID form fails with code
     *     {@code INVALID_ARGUMENT}
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     * @since 1.45.3
     */
    public FlowResult waitForFlowRun(final String flowId, final String runId) {
        return waitForFlowRun(flowId, runId, null);
    }

    /**
     * Blocks for a bounded duration until one exact run of a Flow ID reaches any terminal status.
     *
     * <p>This overload behaves like {@link #waitForFlowRun(String, String)} and bounds the long
     * poll like {@link #waitForFlow(String, Duration)}. A run that has already closed returns its
     * result at once.
     *
     * <pre>{@code
     * FlowResult result = client.waitForFlowRun(
     *         "shipment-42", claimedRunId, Duration.ofSeconds(30));
     * }</pre>
     *
     * @param flowId the target Flow ID
     * @param runId the non-blank run ID, such as one {@link #startFlow} returned
     * @param timeout the nonnegative whole-second long-poll duration, or {@code null} for no bound
     * @return the terminal result of that run
     * @throws IllegalArgumentException before any request if {@code runId} is null or blank, or
     *     {@code timeout} is not a supported whole-second duration
     * @throws LongPollTimeoutException if {@code timeout} expires while the run remains running
     * @throws FlowNotFoundException if the run does not exist, belongs to another Flow ID, or is
     *     being deleted after its retention period
     * @throws DexServiceException if Dex otherwise cannot complete the wait request; a run ID that
     *     is not in canonical 36-character lowercase hyphenated UUID form fails with code
     *     {@code INVALID_ARGUMENT}
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     * @since 1.45.3
     */
    public FlowResult waitForFlowRun(
            final String flowId,
            final String runId,
            final Duration timeout) {
        requireRunId("waitForFlowRun", flowId, runId);
        return waitForFlowResult(flowId, runId, timeout);
    }

    private FlowResult waitForFlowResult(
            final String flowId,
            final String runId,
            final Duration timeout) {
        final io.superdurable.gen.FlowResult response = waitForFlowResponse(flowId, runId, timeout);
        return new FlowResult(
                mapFlowStatus(response.getFlowStatus()),
                mapNullableFlowErrorType(response.getErrorType()),
                response.getErrorMessage().isEmpty() ? null : response.getErrorMessage(),
                mapStepCompletions(flowId, response.getResultsList()));
    }

    /**
     * Returns a {@link FlowInfo} summary of the current Flow run.
     *
     * <p>The summary contains the Flow ID, run ID, Flow type, current status, and start time. It
     * reflects the execution when Dex handles this request; a running Flow may change afterward.
     * To read one exact run, which may be older than the latest run, use
     * {@link #describeFlowRun(String, String)}.
     *
     * @param flowId the target Flow ID
     * @return the current Flow run summary
     * @throws FlowNotFoundException if no matching Flow execution exists
     * @throws DexServiceException if Dex otherwise cannot describe the Flow
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public FlowInfo describeFlow(final String flowId) {
        return describeFlowSummary(flowId, "");
    }

    /**
     * Returns a {@link FlowInfo} summary of one exact run of a Flow ID without waiting.
     *
     * <p>Use it when the caller tracks one run, such as a parent that started a child Flow under
     * a business Flow ID and recorded the run ID that {@link #startFlow} returned. The summary
     * describes that run even when a newer run of the same Flow ID exists, so the caller does not
     * need to check that the latest run is still the tracked one. A closed run returns its final
     * status. Use {@link #describeFlow(String)} to read the latest run instead.
     *
     * <pre>{@code
     * try {
     *     FlowInfo info = client.describeFlowRun("shipment-42", claimedRunId);
     *     if (info.getStatus() == FlowStatus.RUNNING) {
     *         waitForShipment();
     *     }
     * } catch (FlowNotFoundException gone) {
     *     recordShipmentUnavailable();
     * }
     * }</pre>
     *
     * @param flowId the target Flow ID
     * @param runId the non-blank run ID, such as one {@link #startFlow} returned
     * @return the summary of that run, whose run ID equals {@code runId}
     * @throws IllegalArgumentException before any request if {@code runId} is null or blank
     * @throws FlowNotFoundException if the run does not exist, belongs to another Flow ID, or is
     *     being deleted after its retention period; treat it as "the tracked run is gone"
     * @throws DexServiceException if Dex otherwise cannot describe the run; a run ID that is not
     *     in canonical 36-character lowercase hyphenated UUID form fails with code
     *     {@code INVALID_ARGUMENT}
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     * @since 1.45.3
     */
    public FlowInfo describeFlowRun(final String flowId, final String runId) {
        requireRunId("describeFlowRun", flowId, runId);
        return describeFlowSummary(flowId, runId);
    }

    private static void requireRunId(
            final String operation,
            final String flowId,
            final String runId) {
        if (runId == null || runId.trim().isEmpty()) {
            throw new IllegalArgumentException(
                    operation + " Flow " + flowId + " requires a non-blank run ID");
        }
    }

    private FlowInfo describeFlowSummary(final String flowId, final String runId) {
        final GetFlowSummaryResponse response = call(() -> service.getFlowSummary(
                GetFlowSummaryRequest.newBuilder().setFlowId(flowId).setRunId(runId).build()),
                FlowTargetRequirement.EXISTING,
                flowId);
        final FlowRunID execution = response.getFlowRunId();
        return new FlowInfo(
                execution.getFlowId(),
                execution.getRunId(),
                response.getFlowType(),
                mapFlowStatus(response.getFlowStatus()),
                instant(response.getStartTime()));
    }

    /**
     * Reads committed Attribute and AttributeMap instance values from the current or latest Flow
     * run.
     *
     * <p>Use {@code getAttributes} to read Flow state from outside the Flow without defining an
     * RPC. Pass one read per value: a singleton {@link Attribute}, or an AttributeMap instance
     * selected with {@link AttributeMap#instance(String)}. To read one value, pass a single read.
     * The returned {@link AttributeValues} maps each read to an {@link Optional} of its typed
     * value. An unset Attribute or AttributeMap instance reads as {@link Optional#empty()}.
     * A stored value that decodes to null also reads as Optional.empty() because Optional cannot
     * hold null. Empty strings, zero, and false remain present values.
     * The read acquires no Attribute locks; use an RPC for an atomic read-modify-write.
     *
     * <p>The Client sends all keys in one FlowService request, so every value comes from the same
     * committed state. No Worker runs, so the call works while no Worker is available. The read
     * targets the current run, or the latest run when no run is open. A closed run stays readable
     * until Dex purges it. The call sees only committed state. It does not see writes that a
     * running Step or RPC has not committed yet. An Attribute read inside an RPC handler, by
     * contrast, also sees that RPC's own uncommitted writes. To read one exact run, which may be
     * older than the latest run, use {@link #getFlowRunAttributes(String, String, AttributeRead...)}.
     *
     * <p>Hard-delete Attributes from {@link Attribute#hardDeleteOnNull()} and
     * {@link AttributeMap#hardDeleteOnNull()} are supported. Dex returns their current committed
     * values, and a deleted value reads as {@link Optional#empty()}. The Client loads large values
     * through LoadBlobs and its {@link BlobCache}, then decodes every value with its definition's
     * value class and the Client's {@code ObjectMapper}. The call returns only after every value
     * decodes. On any error it throws and returns no values.
     *
     * <p>Every definition must be registered by some Flow in this Client's {@link Registry}.
     * Registered means the exact definition object that the Flow's
     * {@link Flow#getPersistenceSchema()} returns. Another object with the same name is rejected,
     * even when its value class is the same. A definition created by calling
     * {@code hardDeleteOnNull()} again is also another object. The definition need not belong to
     * the target Flow's type, because Dex reads each key by name. A same-named Attribute with an
     * incompatible value class in the target Flow fails to decode.
     *
     * <pre>{@code
     * final class OrderFlow implements Flow<Void> {
     *     final Attribute<String> orderStatus = Attribute.define("order-status", String.class);
     *     final AttributeMap<Note> notes = AttributeMap.define("notes", Note.class);
     *
     *     @Override
     *     public PersistenceSchema getPersistenceSchema() {
     *         return PersistenceSchema.of(orderStatus, notes);
     *     }
     * }
     *
     * OrderFlow orderFlow = new OrderFlow();
     * try (Client client = new Client(
     *         new Registry(Collections.<Flow<?>>singletonList(orderFlow)), blobCache)) {
     *     AttributeValues values = client.getAttributes(
     *             "order-42",
     *             orderFlow.orderStatus,
     *             orderFlow.notes.instance("n1"));
     *     String status = values.get(orderFlow.orderStatus).orElse("new");
     *     Optional<Note> note = values.get(orderFlow.notes.instance("n1"));
     * } catch (FlowNotFoundException missing) {
     *     log.info("order-42 does not exist");
     * }
     * }</pre>
     *
     * @param flowId the non-blank Flow ID
     * @param reads at least one {@link Attribute} or {@link AttributeMapInstance}; two reads of
     *     the same Attribute or AttributeMap instance are rejected
     * @return the decoded values, with one entry for every read
     * @throws IllegalArgumentException before any request when {@code flowId} is blank, no read is
     *     passed, a read is {@code null} or is not an {@link Attribute} or
     *     {@link AttributeMapInstance}, or two reads select the same physical key
     * @throws FlowDefinitionException before any request when a definition is not registered by a
     *     Flow in the Client's Registry, or differs from the registered definition object
     * @throws FlowNotFoundException when the Flow does not exist or its latest run is being purged,
     *     including when Dex purges it between the read and the LoadBlobs request
     * @throws ValueMappingException when a stored value cannot be loaded or decoded as its
     *     definition's value class
     * @throws IllegalStateException when Dex returns an unexpected key, a duplicate key, or a key
     *     without a value, or if the Dex Server does not support protocol version 4
     * @throws DexServiceException for other FlowService failures, including a failed LoadBlobs
     *     request; the exception keeps the gRPC code and Dex sub-status, and both its message and
     *     its {@link DexServiceException#getDetail() detail} start with the call context, such as
     *     {@code getAttributes Flow order-42 Attributes order-status}, before the Server detail
     * @since 1.31.0
     */
    public AttributeValues getAttributes(final String flowId, final AttributeRead<?>... reads) {
        return getAttributes(
                flowId,
                reads == null
                        ? Collections.<AttributeRead<?>>emptyList()
                        : Arrays.<AttributeRead<?>>asList(reads));
    }

    /**
     * Reads committed values for a list of Attribute and AttributeMap instance reads.
     *
     * <p>This overload behaves exactly like {@link #getAttributes(String, AttributeRead...)}. Use it
     * when the reads are assembled at runtime. The list is copied before the request, so later
     * changes to it do not affect the call.
     *
     * <pre>{@code
     * List<AttributeRead<?>> reads = new ArrayList<AttributeRead<?>>();
     * reads.add(orderFlow.orderStatus);
     * for (String noteId : noteIds) {
     *     reads.add(orderFlow.notes.instance(noteId));
     * }
     * AttributeValues values = client.getAttributes("order-42", reads);
     * }</pre>
     *
     * @param flowId the non-blank Flow ID
     * @param reads at least one {@link Attribute} or {@link AttributeMapInstance}; two reads of
     *     the same Attribute or AttributeMap instance are rejected
     * @return the decoded values, with one entry for every read
     * @throws IllegalArgumentException before any request when {@code flowId} is blank,
     *     {@code reads} is {@code null} or empty, a read is {@code null} or is not an
     *     {@link Attribute} or {@link AttributeMapInstance}, or two reads select the same physical
     *     key
     * @throws FlowDefinitionException before any request when a definition is not registered by a
     *     Flow in the Client's Registry, or differs from the registered definition object
     * @throws FlowNotFoundException when the Flow does not exist or its latest run is being purged,
     *     including when Dex purges it between the read and the LoadBlobs request
     * @throws ValueMappingException when a stored value cannot be loaded or decoded as its
     *     definition's value class
     * @throws IllegalStateException when Dex returns an unexpected key, a duplicate key, or a key
     *     without a value, or if the Dex Server does not support protocol version 4
     * @throws DexServiceException for other FlowService failures, including a failed LoadBlobs
     *     request; both its message and its detail start with the call context
     * @since 1.31.0
     */
    public AttributeValues getAttributes(
            final String flowId,
            final List<? extends AttributeRead<?>> reads) {
        return readAttributes("getAttributes", flowId, "", reads);
    }

    /**
     * Reads committed Attribute and AttributeMap instance values of one exact run of a Flow ID.
     *
     * <p>Use it when the caller tracks one run, such as a parent that started a child Flow under
     * a business Flow ID and recorded the run ID that {@link #startFlow} returned. It reads that
     * run's values even when a newer run of the same Flow ID exists. A closed run returns the
     * values it held when it closed. Use {@link #getAttributes(String, AttributeRead...)} to read
     * the latest run instead.
     *
     * <p>It validates, reads, loads, and decodes values exactly like
     * {@link #getAttributes(String, AttributeRead...)}. See that method for the read rules, the
     * returned {@link AttributeValues}, and the registration requirement. Error messages start
     * with {@code getFlowRunAttributes Flow <flowId> run <runId>}.
     *
     * <pre>{@code
     * try {
     *     AttributeValues values = client.getFlowRunAttributes(
     *             "shipment-42", claimedRunId, shipmentFlow.outcome);
     *     String outcome = values.get(shipmentFlow.outcome).orElse("unknown");
     * } catch (FlowNotFoundException gone) {
     *     recordShipmentUnavailable();
     * }
     * }</pre>
     *
     * @param flowId the non-blank Flow ID
     * @param runId the non-blank run ID, such as one {@link #startFlow} returned
     * @param reads at least one {@link Attribute} or {@link AttributeMapInstance}; two reads of
     *     the same Attribute or AttributeMap instance are rejected
     * @return the decoded values of that run, with one entry for every read
     * @throws IllegalArgumentException before any request when {@code flowId} or {@code runId} is
     *     null or blank, or the reads are invalid as for
     *     {@link #getAttributes(String, AttributeRead...)}
     * @throws FlowDefinitionException before any request when a definition is not registered by a
     *     Flow in the Client's Registry, or differs from the registered definition object
     * @throws FlowNotFoundException when the run does not exist, belongs to another Flow ID, or is
     *     being deleted after its retention period, including when Dex deletes it between the
     *     read and the LoadBlobs request
     * @throws ValueMappingException when a stored value cannot be loaded or decoded as its
     *     definition's value class
     * @throws IllegalStateException when Dex returns an unexpected key, a duplicate key, or a key
     *     without a value, or if the Dex Server does not support protocol version 4
     * @throws DexServiceException for other FlowService failures, including a failed LoadBlobs
     *     request; a run ID that is not in canonical 36-character lowercase hyphenated UUID form
     *     fails with code {@code INVALID_ARGUMENT}
     * @since 1.45.3
     */
    public AttributeValues getFlowRunAttributes(
            final String flowId,
            final String runId,
            final AttributeRead<?>... reads) {
        return getFlowRunAttributes(
                flowId,
                runId,
                reads == null
                        ? Collections.<AttributeRead<?>>emptyList()
                        : Arrays.<AttributeRead<?>>asList(reads));
    }

    /**
     * Reads committed values of one exact run for a list of Attribute and AttributeMap instance
     * reads.
     *
     * <p>This overload behaves exactly like
     * {@link #getFlowRunAttributes(String, String, AttributeRead...)}. Use it when the reads are
     * assembled at runtime. The list is copied before the request, so later changes to it do not
     * affect the call.
     *
     * <pre>{@code
     * List<AttributeRead<?>> reads = new ArrayList<AttributeRead<?>>();
     * reads.add(orderFlow.orderStatus);
     * AttributeValues values = client.getFlowRunAttributes("order-42", claimedRunId, reads);
     * }</pre>
     *
     * @param flowId the non-blank Flow ID
     * @param runId the non-blank run ID, such as one {@link #startFlow} returned
     * @param reads at least one {@link Attribute} or {@link AttributeMapInstance}; two reads of
     *     the same Attribute or AttributeMap instance are rejected
     * @return the decoded values of that run, with one entry for every read
     * @throws IllegalArgumentException before any request when {@code flowId} or {@code runId} is
     *     null or blank, {@code reads} is {@code null} or empty, a read is {@code null} or is not an
     *     {@link Attribute} or {@link AttributeMapInstance}, or two reads select the same physical
     *     key
     * @throws FlowDefinitionException before any request when a definition is not registered by a
     *     Flow in the Client's Registry, or differs from the registered definition object
     * @throws FlowNotFoundException when the run does not exist, belongs to another Flow ID, or is
     *     being deleted after its retention period
     * @throws ValueMappingException when a stored value cannot be loaded or decoded as its
     *     definition's value class
     * @throws IllegalStateException when Dex returns an unexpected key, a duplicate key, or a key
     *     without a value, or if the Dex Server does not support protocol version 4
     * @throws DexServiceException for other FlowService failures; a run ID that is not in
     *     canonical UUID form fails with code {@code INVALID_ARGUMENT}
     * @since 1.45.3
     */
    public AttributeValues getFlowRunAttributes(
            final String flowId,
            final String runId,
            final List<? extends AttributeRead<?>> reads) {
        requireRunId("getFlowRunAttributes", flowId, runId);
        return readAttributes("getFlowRunAttributes", flowId, runId, reads);
    }

    private AttributeValues readAttributes(
            final String operation,
            final String flowId,
            final String runId,
            final List<? extends AttributeRead<?>> reads) {
        if (flowId == null || flowId.trim().isEmpty()) {
            throw new IllegalArgumentException(
                    operation + " requires a non-blank Flow ID, got '" + flowId + "'");
        }
        final String context = runId.isEmpty()
                ? operation + " Flow " + flowId
                : operation + " Flow " + flowId + " run " + runId;
        final Map<String, PersistenceDefinition> requested = validateAttributeReads(context, reads);
        final Map<String, Value> setValues =
                fetchAttributeValues(context, flowId, runId, requested.keySet());
        final Map<String, AttributeValues.ReadValue> decoded =
                new LinkedHashMap<String, AttributeValues.ReadValue>();
        for (Map.Entry<String, PersistenceDefinition> read : requested.entrySet()) {
            final Value value = setValues.get(read.getKey());
            final Object decodedValue = value == null
                    ? null
                    : decodeAttributeValue(context, read.getKey(), read.getValue(), value);
            decoded.put(read.getKey(), new AttributeValues.ReadValue(read.getValue(), decodedValue));
        }
        return new AttributeValues(flowId, decoded);
    }

    // Returns each read's definition keyed by physical key, in read order.
    private Map<String, PersistenceDefinition> validateAttributeReads(
            final String context,
            final List<? extends AttributeRead<?>> reads) {
        if (reads == null || reads.isEmpty()) {
            throw new IllegalArgumentException(context + " requires at least one Attribute read");
        }
        final Map<String, PersistenceDefinition> requested =
                new LinkedHashMap<String, PersistenceDefinition>();
        for (int position = 0; position < reads.size(); position++) {
            final AttributeRead<?> read = reads.get(position);
            if (read == null) {
                throw new IllegalArgumentException(
                        context + " has a null Attribute read at position " + position);
            }
            final String key;
            final PersistenceDefinition definition;
            try {
                key = AttributeValues.physicalKey(read);
                definition = AttributeValues.definition(read);
            } catch (IllegalArgumentException invalid) {
                throw new IllegalArgumentException(
                        context + " read " + position + ": " + invalid.getMessage(), invalid);
            }
            try {
                registry.requireRegisteredAttribute(definition);
            } catch (FlowDefinitionException unregistered) {
                throw new FlowDefinitionException(
                        context + " Attribute " + key + ": " + unregistered.getMessage(),
                        unregistered);
            }
            if (requested.put(key, definition) != null) {
                throw new IllegalArgumentException(
                        context + " has duplicate Attribute read " + key);
            }
        }
        return requested;
    }

    // Returns the hydrated value of every set key; an absent key is unset.
    private Map<String, Value> fetchAttributeValues(
            final String readContext,
            final String flowId,
            final String runId,
            final Set<String> keys) {
        final String context = readContext + " Attributes " + String.join(", ", keys);
        negotiateServerProtocol(NO_REQUEST_DEADLINE, context);
        final GetAttributesResponse response;
        try {
            response = GrpcCredential.callUnaryWithRetry(
                    options.getCredential(),
                    () -> service.getAttributes(GetAttributesRequest.newBuilder()
                            .setFlowId(flowId)
                            .setRunId(runId)
                            .addAllKeys(keys)
                            .build()));
        } catch (StatusRuntimeException failure) {
            throw GrpcExceptionTranslator.translate(
                    failure, FlowTargetRequirement.EXISTING, flowId, context);
        }
        final List<String> returnedKeys = new ArrayList<String>(response.getAttributesCount());
        final Set<String> returnedKeySet = new HashSet<String>();
        final List<Value> returnedValues = new ArrayList<Value>(response.getAttributesCount());
        for (KV attribute : response.getAttributesList()) {
            if (!keys.contains(attribute.getKey())) {
                throw new IllegalStateException(readContext
                        + " returned unexpected Attribute " + attribute.getKey());
            }
            if (!returnedKeySet.add(attribute.getKey())) {
                throw new IllegalStateException(readContext
                        + " returned duplicate Attribute " + attribute.getKey());
            }
            if (!attribute.hasValue()
                    || attribute.getValue().getKindCase() == Value.KindCase.KIND_NOT_SET) {
                throw new IllegalStateException(readContext
                        + " returned Attribute " + attribute.getKey() + " without a value");
            }
            returnedKeys.add(attribute.getKey());
            returnedValues.add(attribute.getValue());
        }
        final List<Value> hydrated;
        try {
            hydrated = hydrator.hydrateAll(flowId, returnedValues);
        } catch (StatusRuntimeException failure) {
            throw GrpcExceptionTranslator.translate(
                    failure, FlowTargetRequirement.EXISTING, flowId, context + " LoadBlobs");
        } catch (IllegalArgumentException | IllegalStateException failure) {
            // ValueHydrator reports invalid, omitted, or mistyped blob values with these types.
            throw new ValueMappingException(
                    context + " returned a value that cannot be loaded: " + failure.getMessage(),
                    failure);
        }
        final Map<String, Value> values = new LinkedHashMap<String, Value>();
        for (int index = 0; index < returnedKeys.size(); index++) {
            values.put(returnedKeys.get(index), hydrated.get(index));
        }
        return values;
    }

    private Object decodeAttributeValue(
            final String readContext,
            final String key,
            final PersistenceDefinition definition,
            final Value value) {
        final String context = readContext + " Attribute " + key
                + " cannot be decoded as " + definition.getValueType().getName();
        try {
            return values.decode(value, definition.getValueType());
        } catch (ValueMappingException failure) {
            throw new ValueMappingException(context + ": " + failure.getMessage(), failure);
        } catch (RuntimeException failure) {
            // Third-party messages, such as a parser's, may quote the stored value.
            throw new ValueMappingException(context, failure);
        }
    }

    /**
     * Searches Flow executions and returns the first page.
     *
     * @param query the server search expression, or {@code null} for the default search
     * @param pageSize the nonnegative requested page size; zero uses the server default
     * @return the first immutable search-results page
     * @throws IllegalArgumentException if {@code pageSize} is negative
     * @throws DexServiceException if Dex cannot execute the search
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public SearchFlowsPage searchFlows(final String query, final int pageSize) {
        return searchFlows(query, pageSize, "");
    }

    /**
     * Searches Flow executions from a continuation token.
     *
     * @param query the same server search expression used for the previous page
     * @param pageSize the nonnegative requested page size; zero uses the server default
     * @param nextPageToken the prior page's token, or {@code null} for the first page
     * @return an immutable search-results page
     * @throws IllegalArgumentException if {@code pageSize} is negative
     * @throws DexServiceException if Dex cannot execute the search
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public SearchFlowsPage searchFlows(
            final String query,
            final int pageSize,
            final String nextPageToken) {
        if (pageSize < 0) {
            throw new IllegalArgumentException("search page size must not be negative");
        }
        final SearchFlowsResponse response = call(() -> service.searchFlows(
                SearchFlowsRequest.newBuilder()
                        .setQuery(query == null ? "" : query)
                        .setPageSize(pageSize)
                        .setNextPageToken(nextPageToken == null ? "" : nextPageToken)
                        .build()));
        final List<SearchFlowEntry> flows =
                new ArrayList<SearchFlowEntry>(response.getFlowRunsCount());
        for (final SearchFlowsResponseEntry entry : response.getFlowRunsList()) {
            flows.add(mapSearchEntry(entry));
        }
        return new SearchFlowsPage(flows, response.getNextPageToken());
    }

    private SearchFlowEntry mapSearchEntry(final SearchFlowsResponseEntry entry) {
        final Map<String, Object> attributes = new LinkedHashMap<String, Object>();
        for (final KV attribute : entry.getIndexedAttributesList()) {
            attributes.put(
                    attribute.getKey(),
                    values.decodeToObject(hydrator.hydrate(entry.getFlowId(), attribute.getValue())));
        }
        return new SearchFlowEntry(
                entry.getFlowId(),
                entry.getRunId(),
                entry.getFlowType(),
                mapFlowStatus(entry.getFlowStatus()),
                entry.hasStartTime() ? instant(entry.getStartTime()) : null,
                entry.hasCloseTime() ? instant(entry.getCloseTime()) : null,
                attributes);
    }

    /**
     * Creates a new run attempt from a selected point in an existing Flow's history.
     *
     * <p>The run ID stays the same and the run attempt increases by one. Step execution IDs
     * replayed after the selected point repeat, so effect keys built only from the Flow, run, and
     * Step execution IDs treat the re-run as a duplicate.
     *
     * <p>Changed in 1.45.2: accepts {@link TimeTravelType#EVENT_ID} and sends
     * {@link TimeTravelOptions.Builder#subFlowResetPolicy(SubFlowResetPolicy)}.
     *
     * @param flowId the target Flow ID
     * @param options the time travel point and replay behavior
     * @return the run ID of the time-traveled Flow, which is unchanged by time travel
     * @throws FlowNotFoundException if no matching Flow execution exists
     * @throws DexServiceException if Dex otherwise rejects or cannot perform time travel
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     * @throws IllegalArgumentException if the type is {@link TimeTravelType#CURRENT}, an event ID
     *     is set for another type, or {@link TimeTravelType#EVENT_ID} has an invalid selector.
     */
    public String timeTravel(final String flowId, final TimeTravelOptions options) {
        if (options.getType() == TimeTravelType.CURRENT) {
            throw new IllegalArgumentException(
                    "timeTravel point CURRENT is valid only for cloneForkFlow");
        }
        if (options.getType() != TimeTravelType.EVENT_ID && options.isEventIdSet()) {
            throw new IllegalArgumentException("timeTravel eventId requires EVENT_ID");
        }
        if (options.getType() == TimeTravelType.EVENT_ID) {
            validateHistoryPoint("timeTravel", options.getType(), options.getHistoryEventTime(),
                    options.getStepType(), options.getStepExecutionId(), options.getStepMethod(),
                    options.getEventId());
        }
        final ResetFlowRequest.Builder request = ResetFlowRequest.newBuilder()
                .setFlowId(flowId)
                .setResetType(mapTimeTravelType(options.getType()))
                .setReason(options.getReason() == null ? "" : options.getReason())
                .setSkipWritesReapply(options.isSkipWritesReapply())
                .setSubFlowResetPolicy(mapSubFlowResetPolicy(options.getSubFlowResetPolicy()));
        if (options.getType() == TimeTravelType.EVENT_ID) {
            request.setEventId(options.getEventId());
        }
        if (options.getHistoryEventTime() != null) {
            request.setHistoryEventTime(options.getHistoryEventTime().toString());
        }
        if (options.getStepType() != null) {
            request.setStepType(options.getStepType());
        }
        if (options.getStepExecutionId() != null) {
            request.setStepExecutionId(options.getStepExecutionId());
        }
        if (options.getStepMethod() != null) {
            request.setStepMethod(mapTimeTravelStepMethod(options.getStepMethod()));
        }
        return call(
                () -> service.resetFlow(request.build()),
                FlowTargetRequirement.EXISTING,
                flowId).getRunId();
    }

    /**
     * Creates a new Flow whose first run starts from a copy of another Flow run's state at one
     * point.
     *
     * <p>The source run is the run of {@code sourceFlowId} that
     * {@link CloneForkFlowOptions.Builder#sourceRunId(String)} selects; empty selects the latest
     * run. The options select the copied point, as for {@link #timeTravel}; the default copies the
     * latest committed state. Dex copies the source run's Attributes, pending Channel messages,
     * Step executions, waits, and timers at that point. The new Flow gets the Flow ID
     * {@code flowId}, the source run's Flow type, a new run ID, and run attempt 1, and continues on
     * its own from the copied state. The source run keeps running and never changes. A typical use
     * is a session that branches into a new session while the old one continues.
     *
     * <p>Steps that were running at the point start again in the new Flow. Steps that waited keep
     * waiting, and their timers keep their fire times. The new Flow copies no history, Stream
     * messages, request IDs of RPCs and Channel publications, parent Flow, or sticky Worker. Input
     * that the source run received after the point, such as RPCs and Channel publications, is not
     * applied. {@link CloneForkFlowOptions.Builder#subFlowResetPolicy(SubFlowResetPolicy)} decides
     * what happens to SubFlow conditions of copied Steps.
     *
     * <p>The call requires Server protocol version 6 or later, which server-zd 0.1.33 and later
     * releases provide.
     *
     * <pre>{@code
     * CloneForkFlowResult result = client.cloneForkFlow("session-1", "session-1-branch",
     *         CloneForkFlowOptions.newBuilder()
     *                 .pointType(TimeTravelType.STEP_TYPE)
     *                 .stepType("AnswerQuestion")
     *                 .reason("explore another answer")
     *                 .build());
     * String branchRunId = result.getRunId();
     * }</pre>
     *
     * @param sourceFlowId the nonblank Flow ID of the source run
     * @param flowId the nonblank Flow ID of the new Flow; it must differ from {@code sourceFlowId}.
     *     To return a Flow to an earlier point, use {@link #timeTravel}
     * @param options the copied point and the new Flow's start options
     * @return the new run ID and the copied point of the source run
     * @throws IllegalArgumentException if a Flow ID is invalid, the Flow IDs are equal, or the point
     *     selectors do not match the point type
     * @throws IllegalStateException if the Server negotiated a protocol older than version 6; the
     *     request is not sent
     * @throws FlowAlreadyStartedException if the ID reuse policy rejects a run of {@code flowId}
     * @throws FlowNotFoundException if the source run does not exist
     * @throws DexServiceException if Dex otherwise rejects the call, for example with
     *     {@code FAILED_PRECONDITION} when the point is outside the source run's history window or
     *     its state is not running
     * @since 1.45.2
     */
    public CloneForkFlowResult cloneForkFlow(
            final String sourceFlowId,
            final String flowId,
            final CloneForkFlowOptions options) {
        final String sourceId = Attribute.requireName(sourceFlowId);
        final String targetId = Attribute.requireName(flowId);
        if (sourceId.equals(targetId)) {
            throw new IllegalArgumentException(
                    "cloneForkFlow flow ID must differ from the source flow ID; "
                            + "use timeTravel to return a Flow to an earlier point");
        }
        final CloneForkFlowRequest.Builder request = mapCloneForkFlowOptions(options)
                .setSourceFlowId(sourceId)
                .setFlowId(targetId)
                .setRequestId(options.getRequestId() == null
                        ? UUID.randomUUID().toString()
                        : options.getRequestId());
        negotiateServerProtocol();
        serverProtocol.requireCloneForkFlowSupport();
        final CloneForkFlowResponse response = call(
                () -> service.cloneForkFlow(request.build()),
                FlowTargetRequirement.EXISTING,
                sourceId);
        if (response.getRunId().isEmpty()) {
            throw new IllegalStateException("cloneForkFlow response has no run ID");
        }
        return new CloneForkFlowResult(
                response.getRunId(),
                response.getSourceRunId(),
                response.getSourceRunAttempt(),
                response.getSourceEventId());
    }

    /**
     * Makes one durable timer condition fire immediately.
     *
     * @param flowId the target Flow ID
     * @param stepExecutionId the Step execution containing the timer
     * @param timerId the timer selected by condition ID or index
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot find or skip the timer
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void skipTimer(
            final String flowId,
            final StepExecutionId stepExecutionId,
            final TimerId timerId) {
        final SkipTimerRequest.Builder request = SkipTimerRequest.newBuilder()
                .setFlowId(flowId)
                .setStepExecutionId(stepExecutionId.getStepType()
                        + "-" + stepExecutionId.getExecutionNumber());
        if (timerId.getConditionId() != null) {
            request.setTimerConditionId(timerId.getConditionId());
        }
        if (timerId.getIndex() != null) {
            request.setTimerConditionIndex(timerId.getIndex());
        }
        call(
                () -> service.skipTimer(request.build()),
                FlowTargetRequirement.ACTIVE,
                flowId);
    }

    /**
     * Blocks until a specific Step execution completes or its caller-visible request expires.
     * The Server does not read the request ID for this wait.
     * All long-poll waits on one Flow share a cap that defaults to 1,000
     * ({@code limits.maxLongPollWaitersPerFlow}). A wait over the cap fails with a
     * {@link DexServiceException} whose status is RESOURCE_EXHAUSTED. A wait frees its slot
     * when it returns or the caller disconnects.
     * Request timeout covers transparent transport reattachments.
     *
     * @param flowId the target Flow ID
     * @param stepExecutionId the Step execution to observe
     * @param options the optional request ID and request timeout
     * @throws IllegalArgumentException if the request timeout is unsupported
     * @throws RequestTimeoutException if a positive request timeout expires first
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot complete the wait request
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void waitForStepCompletion(
            final String flowId,
            final StepExecutionId stepExecutionId,
            final WaitForStepCompletionOptions options) {
        final ClientRequestBudget requestBudget = new ClientRequestBudget(options.getRequestTimeout());
        while (true) {
            try {
                negotiateServerProtocol(requestBudget.getDeadlineNanos());
                final ClientRequestAttempt requestAttempt = requestBudget.nextAttempt();
                final FlowServiceGrpc.FlowServiceBlockingStub requestService = requestAttempt.hasDeadline()
                        ? service.withDeadlineAfter(
                                requestAttempt.getRemainingNanos(), TimeUnit.NANOSECONDS)
                        : service;
                call(() -> requestService.waitForStepCompletion(
                        WaitForStepCompletionRequest.newBuilder()
                        .setFlowId(flowId)
                        .setStepType(stepExecutionId.getStepType())
                        .setStepExecutionNumber(
                                Integer.toString(stepExecutionId.getExecutionNumber()))
                        .setRequestTimeoutSeconds(requestAttempt.getRemainingSeconds())
                        .setRequestId(options.getRequestId() == null ? "" : options.getRequestId())
                        .build()),
                        FlowTargetRequirement.ACTIVE,
                        flowId);
                return;
            } catch (LongPollTimeoutException timeout) {
                // Reattach to the same logical wait.
            } catch (DexServiceException failure) {
                if (requestBudget.isTimeout(failure.getCode())) {
                    throw new RequestTimeoutException(
                            io.grpc.Status.Code.DEADLINE_EXCEEDED,
                            "request timed out",
                            failure);
                }
                throw failure;
            }
        }
    }

    /**
     * Blocks until a singleton Attribute satisfies a scalar match or its request timeout expires.
     * The Server does not read the request ID for this wait.
     * All long-poll waits on one Flow share a cap that defaults to 1,000
     * ({@code limits.maxLongPollWaitersPerFlow}). A wait over the cap fails with a
     * {@link DexServiceException} whose status is RESOURCE_EXHAUSTED. A wait frees its slot
     * when it returns or the caller disconnects.
     * Missing Attributes never match. Strings and booleans support equality and inequality;
     * numeric values also support ordered comparisons. The returned value is current state when
     * the condition matches, so rapid revisions may coalesce. See {@link AttributeMatch} for
     * constructing typed conditions.
     * Request timeout covers transparent transport reattachments.
     *
     * @param flowId the target Flow ID
     * @param attribute the registered Attribute definition
     * @param match the scalar predicate to await
     * @param options the optional request ID and request timeout
     * @param <T> the Attribute value type
     * @return the current Attribute value that satisfied the match
     * @throws IllegalArgumentException if the budget, match operand, or operator is invalid, or if
     *     the definition uses {@link Attribute#hardDeleteOnNull()} or
     *     {@link AttributeMap#hardDeleteOnNull()}
     * @throws RequestTimeoutException if a positive request timeout expires first
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot complete the wait
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> T waitForAttributeMatch(
            final String flowId,
            final Attribute<T> attribute,
            final AttributeMatch<T> match,
            final WaitForAttributeOptions options) {
        return waitForAttributeValue(
                flowId, attribute, null, attribute.getValueType(), match, options);
    }

    /**
     * Blocks until an AttributeMap instance satisfies a scalar match.
     *
     * @param flowId the target Flow ID
     * @param attribute the registered Attribute-map definition
     * @param instance the map instance
     * @param match the scalar predicate to await
     * @param options the optional request ID and request timeout
     * @param <T> the Attribute value type
     * @return the current AttributeMap value that satisfied the match
     * @throws IllegalArgumentException if the budget, match operand, or operator is invalid, or if
     *     the definition uses {@link Attribute#hardDeleteOnNull()} or
     *     {@link AttributeMap#hardDeleteOnNull()}
     * @throws RequestTimeoutException if a positive request timeout expires first
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot complete the wait
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public <T> T waitForAttributeMatch(
            final String flowId,
            final AttributeMap<T> attribute,
            final String instance,
            final AttributeMatch<T> match,
            final WaitForAttributeOptions options) {
        return waitForAttributeValue(
                flowId, attribute, instance, attribute.getValueType(), match, options);
    }

    private <T> T waitForAttributeValue(
            final String flowId,
            final PersistenceDefinition attribute,
            final String instance,
            final Class<T> valueType,
            final AttributeMatch<T> match,
            final WaitForAttributeOptions options) {
        Objects.requireNonNull(match, "match");
        if (attribute.isHardDeleteOnNull()) {
            throw new IllegalArgumentException(
                    "waitForAttributeMatch does not support hard-delete Attribute "
                            + attribute.getName());
        }
        final Value encoded = values.encode(match.getOperand());
        validateAttributeMatch(match.getOperator(), encoded);
        final String key = instance == null
                ? attribute.getName()
                : Registry.physicalName(attribute.getName(), instance);
        final ClientRequestBudget requestBudget = new ClientRequestBudget(options.getRequestTimeout());
        while (true) {
            try {
                negotiateServerProtocol(requestBudget.getDeadlineNanos());
                final ClientRequestAttempt requestAttempt = requestBudget.nextAttempt();
                final FlowServiceGrpc.FlowServiceBlockingStub requestService = requestAttempt.hasDeadline()
                        ? service.withDeadlineAfter(
                                requestAttempt.getRemainingNanos(), TimeUnit.NANOSECONDS)
                        : service;
                final WaitForAttributeResponse response = call(
                        () -> requestService.waitForAttribute(WaitForAttributeRequest.newBuilder()
                        .setFlowId(flowId)
                        .setMatch(io.superdurable.gen.AttributeMatch.newBuilder()
                                .setKey(key)
                                .setOperator(match.getOperator())
                                .setOperand(encoded))
                        .setRequestTimeoutSeconds(requestAttempt.getRemainingSeconds())
                        .setRequestId(options.getRequestId() == null ? "" : options.getRequestId())
                        .build()),
                        FlowTargetRequirement.ACTIVE,
                        flowId);
                if (!response.hasMatchedValue()) {
                    throw new IllegalStateException("waitForAttributeMatch response is incomplete");
                }
                return values.decode(response.getMatchedValue(), valueType);
            } catch (LongPollTimeoutException timeout) {
                // Reattach to the same logical wait.
            } catch (DexServiceException failure) {
                if (requestBudget.isTimeout(failure.getCode())) {
                    throw new RequestTimeoutException(
                            io.grpc.Status.Code.DEADLINE_EXCEEDED,
                            "request timed out",
                            failure);
                }
                throw failure;
            }
        }
    }

    private static void validateAttributeMatch(
            final AttributeMatchOperator operator,
            final Value operand) {
        if (!isPrimitiveValue(operand)) {
            throw new IllegalArgumentException(
                    "AttributeMatch supports only string, Boolean, integer, or floating-point operands");
        }
        final boolean isOrdering =
                operator.getNumber()
                        >= AttributeMatchOperator.ATTRIBUTE_MATCH_OPERATOR_GREATER_THAN.getNumber();
        if (isOrdering
                && operand.getKindCase() != Value.KindCase.INT_VALUE
                && operand.getKindCase() != Value.KindCase.DOUBLE_VALUE) {
            throw new IllegalArgumentException(
                    "AttributeMatch ordering requires an integer or floating-point operand");
        }
        if (operand.getKindCase() == Value.KindCase.DOUBLE_VALUE
                && !Double.isFinite(operand.getDoubleValue())) {
            throw new IllegalArgumentException("AttributeMatch floating-point operand must be finite");
        }
    }

    private static boolean isPrimitiveValue(final Value value) {
        switch (value.getKindCase()) {
            case STRING_VALUE:
            case BOOL_VALUE:
            case INT_VALUE:
            case DOUBLE_VALUE:
                return true;
            default:
                return false;
        }
    }

    /**
     * Updates the supplied mutable Flow configuration fields for the current run.
     *
     * <p>Unset fields retain their existing values. Worker routing remains unchanged.
     *
     * @param flowId the target Flow ID
     * @param config the new Flow configuration
     * @throws FlowNotActiveOrNotFoundException if the target Flow has no active execution
     * @throws DexServiceException if Dex otherwise cannot update the Flow
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     */
    public void updateFlowConfig(final String flowId, final FlowConfig config) {
        call(
                () -> service.updateFlowConfig(UpdateFlowConfigRequest.newBuilder()
                        .setFlowId(flowId)
                        .setFlowConfig(mapFlowConfig(config))
                        .build()),
                FlowTargetRequirement.ACTIVE,
                flowId);
    }

    /**
     * Uploads Flow Definition Graph documents so Dex Web can draw their Flow types.
     *
     * <p>Use this from a deploy or CI script. Workers upload their configured documents at start;
     * see {@link WorkerOptions.Builder#flowDefinitionPaths(List)}. The Dex Server decides each Flow
     * type separately. It stores a document for a new Flow type, keeps an identical one, and
     * replaces a different one only when the uploaded generation time is strictly later. With
     * {@code force}, a different document always replaces the stored one; use it to roll a
     * definition back on purpose. Before sending, an absolute {@code source.path} in a document is
     * replaced by a path relative to the working directory, or by the file name when the file is
     * elsewhere, exactly as a Worker does. Documents are sent in requests of at most 256 documents
     * and 16 MiB of content; a larger document goes alone. A failed request throws; documents in earlier requests stay stored, and repeating the call is safe.
     *
     * <pre>{@code
     * byte[] content = Files.readAllBytes(Paths.get("flow-definitions/OrderFlow.json"));
     * List<FlowDefinitionUploadResult> results = client.uploadFlowDefinitions(
     *         Collections.singletonList(new FlowDefinitionDocument(
     *                 "OrderFlow", content, Instant.parse("2026-11-01T00:00:00Z"))),
     *         false);
     * for (FlowDefinitionUploadResult result : results) {
     *     if (result.getOutcome() == FlowDefinitionUploadOutcome.KEPT_EXISTING) {
     *         System.err.println(result.getFlowType() + " kept " + result.getStoredDigest());
     *     }
     * }
     * }</pre>
     *
     * @param documents the nonnull documents, each with a distinct Flow type; an empty list sends
     *     nothing
     * @param force whether a different document replaces the stored one whatever its generation
     *     time
     * @return one result for each document, in order
     * @throws IllegalArgumentException before any request if documents is null or contains null, or
     *     a document is not a UTF-8 JSON object whose {@code schemaVersion} starts with {@code 2.}
     *     and whose {@code flow.name} equals its Flow type
     * @throws DexServiceException if Dex rejects a request, for example with
     *     {@code INVALID_ARGUMENT} for an invalid document, or with {@code UNIMPLEMENTED} on a Server
     *     without Flow definition storage
     * @throws IllegalStateException if the Dex Server does not support protocol version 4
     * @since 1.45.0
     */
    public List<FlowDefinitionUploadResult> uploadFlowDefinitions(
            final List<FlowDefinitionDocument> documents,
            final boolean force) {
        if (documents == null) {
            throw new IllegalArgumentException("documents are required");
        }
        for (FlowDefinitionDocument document : documents) {
            if (document == null) {
                throw new IllegalArgumentException("documents must not contain null");
            }
            FlowDefinitionSources.requireValidDocument(document);
        }
        final List<FlowDefinitionDocument> prepared = FlowDefinitionUploads.rewriteSourcePaths(
                documents, FlowDefinitionUploads.workingDirectory());
        final List<FlowDefinitionUploadResult> results = new ArrayList<FlowDefinitionUploadResult>();
        for (io.superdurable.gen.UploadFlowDefinitionsRequest request
                : FlowDefinitionUploads.requests(prepared, force)) {
            results.addAll(FlowDefinitionUploads.results(
                    call(() -> service.uploadFlowDefinitions(request))));
        }
        return Collections.unmodifiableList(results);
    }

    boolean healthCheck() {
        final FlowServiceGrpc.FlowServiceBlockingStub healthCheckService =
                service.withDeadlineAfter(5, TimeUnit.SECONDS);
        call(() -> healthCheckService.healthCheck(Empty.getDefaultInstance()));
        return true;
    }

    /**
     * Shuts down the client's gRPC channel.
     *
     * <p>The method waits up to five seconds for channel termination and preserves interruption
     * status. The application owns any supplied {@link Credential} and the borrowed
     * {@link BlobCache}.
     */
    @Override
    public void close() {
        channel.shutdown();
        try {
            if (!channel.awaitTermination(5, TimeUnit.SECONDS)) {
                channel.shutdownNow();
            }
        } catch (InterruptedException exception) {
            channel.shutdownNow();
            Thread.currentThread().interrupt();
        }
    }

    private Object invokeRpc(
            final RpcTarget target,
            final Method method,
            final Object input,
            final RPCInvokeOptions invokeOptions) {
        final Registry.RegisteredRpc rpc = target.flow.getRpcByMethod(method.getName());
        final List<String> lockAttributeKeys = mergePhysicalNames(
                rpc.getLocks(),
                physicalMapInstanceNames(
                        target.flow,
                        invokeOptions.getLockAttributeMapInstances(),
                        AttributeMap.class));
        final List<String> loadAttributeMapInstances = mergePhysicalNames(
                rpc.getStateLoads().getAttributeMaps(),
                physicalMapInstanceNames(
                        target.flow,
                        invokeOptions.getLoadAttributeMapInstances(),
                        AttributeMap.class));
        final List<String> loadChannelMapInstances = mergePhysicalNames(
                rpc.getStateLoads().getChannelMaps(),
                physicalMapInstanceNames(
                        target.flow,
                        invokeOptions.getLoadChannelMapInstances(),
                        ChannelMap.class));
        final String requestId = invokeOptions.getRequestId();
        final InvokeRPCRequest.Builder requestBuilder = InvokeRPCRequest.newBuilder()
                .setFlowId(target.flowId)
                .setRunId(target.runId)
                .setRpcName(rpc.getName())
                .setInput(values.encode(input))
                .setTimeoutSeconds(rpc.getAnnotation().timeoutSeconds())
                .addAllLockAttributeKeys(lockAttributeKeys)
                .setRequestId(requestId == null ? UUID.randomUUID().toString() : requestId)
                .setIsTransactional(rpc.getAnnotation().isTransactional())
                .addAllLoadAttributeMapInstances(loadAttributeMapInstances)
                .addAllLoadChannelNames(rpc.getStateLoads().getChannels())
                .addAllLoadChannelMapInstances(loadChannelMapInstances);
        if (rpc.getAnnotation().lockWaitMillis() >= 0) {
            requestBuilder.setLockWaitMillis((int) rpc.getAnnotation().lockWaitMillis());
        }
        final InvokeRPCRequest request = requestBuilder.build();
        final io.superdurable.gen.Value output = hydrator.hydrate(
                target.flowId,
                call(
                        () -> service.invokeRPC(request),
                        FlowTargetRequirement.ACTIVE,
                        target.flowId).getOutput());
        if (rpc.getMethod().getReturnType() == Void.TYPE) {
            return null;
        }
        final Type returnType = rpc.getMethod().getGenericReturnType();
        final Type outputType = ((ParameterizedType) returnType).getActualTypeArguments()[0];
        if (!(outputType instanceof Class)) {
            throw new FlowDefinitionException("RPC output must be a concrete Class");
        }
        return values.decode(output, (Class<?>) outputType);
    }

    private <T> T withRPCInvokeOptions(
            final RPCInvokeOptions invokeOptions,
            final RpcInvocation<T> invocation) {
        if (invokeOptions == null) {
            throw new IllegalArgumentException("invokeOptions is required");
        }
        final RPCInvokeOptions previous = rpcInvokeOptions.get();
        rpcInvokeOptions.set(invokeOptions);
        try {
            return invocation.invoke();
        } finally {
            if (previous == null) {
                rpcInvokeOptions.remove();
            } else {
                rpcInvokeOptions.set(previous);
            }
        }
    }

    private static List<String> physicalMapInstanceNames(
            final Registry.RegisteredFlow flow,
            final List<RPCInvokeOptions.MapInstance> selections,
            final Class<? extends PersistenceDefinition> expectedType) {
        final List<String> names = new ArrayList<String>();
        for (RPCInvokeOptions.MapInstance selection : selections) {
            final PersistenceDefinition definition = selection.getDefinition();
            final PersistenceDefinition registered = flow.getPersistence().get(definition.getName());
            if (registered != definition || !expectedType.isInstance(definition)) {
                throw new FlowDefinitionException(
                        "Flow " + flow.getName() + " does not register "
                                + expectedType.getSimpleName() + " " + definition.getName());
            }
            names.add(Registry.physicalName(definition.getName(), selection.getInstance()));
        }
        return names;
    }

    private static List<String> mergePhysicalNames(
            final List<String> registeredNames,
            final List<String> invocationNames) {
        final TreeSet<String> merged = new TreeSet<String>();
        merged.addAll(registeredNames);
        merged.addAll(invocationNames);
        return new ArrayList<String>(merged);
    }

    private io.superdurable.gen.FlowResult waitForFlowResponse(
            final String flowId,
            final String runId,
            final Duration timeout) {
        final WaitForFlowRequest.Builder request = WaitForFlowRequest.newBuilder()
                .setFlowId(flowId)
                .setRunId(runId)
                .setNeedsResults(true);
        if (timeout != null) {
            request.setWaitTimeSeconds(seconds32(timeout));
        }
        return call(
                () -> service.waitForFlow(request.build()),
                FlowTargetRequirement.EXISTING,
                flowId);
    }

    private List<StepCompletion> mapStepCompletions(
            final String flowId,
            final List<io.superdurable.gen.StepCompletionOutput> outputs) {
        final List<StepCompletion> completions = new ArrayList<StepCompletion>();
        for (io.superdurable.gen.StepCompletionOutput completion
                : hydrator.hydrateStepOutputs(flowId, outputs)) {
            completions.add(new StepCompletion(
                    completion,
                    (value, outputType) -> values.decode(value, outputType)));
        }
        return completions;
    }

    FlowStartOptions mapStartOptions(final StartFlowOptions options) {
        final FlowStartOptions.Builder mapped = FlowStartOptions.newBuilder()
                .setIdReusePolicy(mapIdReuse(options.getIdReusePolicy()))
                .setFlowAlreadyStartedOptions(FlowAlreadyStartedOptions.newBuilder()
                        .setIgnoreAlreadyStartedError(options.isIgnoreAlreadyStarted()));
        if (options.getStartDelay() != null) {
            mapped.setFlowStartDelaySeconds(seconds32(options.getStartDelay()));
        }
        if (options.getRetryPolicy() != null) {
            mapped.setRetryPolicy(mapFlowRetry(options.getRetryPolicy()));
        }
        mapped.addAllAttributes(mapAttributeInitializations(options.getAttributes()));
        final FlowConfig config = options.getConfigOverride();
        mapped.setFlowConfigOverride(mapFlowConfig(config).toBuilder()
                .setWorkerTarget(io.superdurable.gen.WorkerTarget.newBuilder().setIsPullMode(true)
                        .setTaskQueue(options.getTaskQueue())));
        return mapped.build();
    }

    private List<AttributeWrite> mapAttributeInitializations(
            final List<StartFlowOptions.AttributeInitialization> initializations) {
        final List<AttributeWrite> writes = new ArrayList<AttributeWrite>(initializations.size());
        for (StartFlowOptions.AttributeInitialization initialization : initializations) {
            final PersistenceDefinition definition = initialization.getDefinition();
            final String key = initialization.getInstance() == null
                    ? definition.getName()
                    : Registry.physicalName(definition.getName(), initialization.getInstance());
            final AttributeWrite.Builder write = AttributeWrite.newBuilder()
                    .setKey(key)
                    .setValue(values.encode(initialization.getValue()));
            final AttributeIndex attributeIndex = definition instanceof Attribute
                    ? ((Attribute<?>) definition).getIndex()
                    : ((AttributeMap<?>) definition).getIndex();
            final IndexConfig indexConfig = values.indexConfig(
                    attributeIndex, definition instanceof AttributeMap);
            if (indexConfig != null) {
                write.setIndexConfig(indexConfig);
            }
            applyAttributeSync(write, definition);
            HardDeleteAttributes.applyHardDeleteOnNull(write, definition);
            writes.add(write.build());
        }
        return writes;
    }

    // Maps everything except the Flow IDs and the request ID.
    CloneForkFlowRequest.Builder mapCloneForkFlowOptions(final CloneForkFlowOptions options) {
        final TimeTravelType pointType = options.getPointType();
        validateHistoryPoint("cloneForkFlow", pointType, options.getHistoryEventTime(),
                options.getStepType(), options.getStepExecutionId(), options.getStepMethod(),
                options.getEventId());
        if (options.getSourceRunAttempt() < 0) {
            throw new IllegalArgumentException("cloneForkFlow source run attempt must not be negative");
        }
        if (pointType == TimeTravelType.CURRENT && options.getSourceRunAttempt() != 0) {
            throw new IllegalArgumentException(
                    "cloneForkFlow to the CURRENT point accepts only source run attempt zero");
        }
        final CloneForkFlowRequest.Builder request = CloneForkFlowRequest.newBuilder()
                .setSourceRunId(options.getSourceRunId())
                .setRunAttempt(options.getSourceRunAttempt())
                .setPointType(mapCloneForkPointType(pointType))
                .setEventId(options.getEventId())
                .setIdReusePolicy(mapIdReuse(options.getIdReusePolicy()))
                .setReason(options.getReason())
                .setSubFlowResetPolicy(mapSubFlowResetPolicy(options.getSubFlowResetPolicy()))
                .addAllAttributes(mapAttributeInitializations(options.getAttributes()));
        if (options.isIgnoreAlreadyStarted()) {
            request.setFlowAlreadyStartedOptions(FlowAlreadyStartedOptions.newBuilder()
                    .setIgnoreAlreadyStartedError(true));
        }
        if (options.getHistoryEventTime() != null) {
            request.setHistoryEventTime(options.getHistoryEventTime().toString());
        }
        if (options.getStepType() != null) {
            request.setStepType(options.getStepType());
        }
        if (options.getStepExecutionId() != null) {
            request.setStepExecutionId(options.getStepExecutionId());
        }
        if (options.getStepMethod() != null) {
            request.setStepMethod(mapTimeTravelStepMethod(options.getStepMethod()));
        }
        if (options.getTimeout() != null) {
            request.setFlowTimeoutSeconds(seconds32(options.getTimeout()));
        }
        if (options.getConfigOverride() != null || !options.getTaskQueue().isEmpty()) {
            final io.superdurable.gen.FlowConfig.Builder config =
                    mapFlowConfig(options.getConfigOverride()).toBuilder();
            if (!options.getTaskQueue().isEmpty()) {
                config.setWorkerTarget(io.superdurable.gen.WorkerTarget.newBuilder()
                        .setIsPullMode(true).setTaskQueue(options.getTaskQueue()));
            }
            request.setFlowConfigOverride(config);
        }
        return request;
    }

    // Rejects selector combinations the Server would reject, before sending the request.
    private static void validateHistoryPoint(
            final String operation,
            final TimeTravelType type,
            final Instant historyEventTime,
            final String stepType,
            final String stepExecutionId,
            final TimeTravelStepMethod stepMethod,
            final long eventId) {
        final boolean hasHistoryEventTime = historyEventTime != null;
        final boolean hasStepType = stepType != null && !stepType.isEmpty();
        final boolean hasStepExecutionId = stepExecutionId != null && !stepExecutionId.isEmpty();
        final boolean hasStepMethod = stepMethod != null;
        final boolean hasEventId = eventId != 0;
        final boolean isValid;
        switch (Objects.requireNonNull(type, "type")) {
            case BEGINNING:
            case CURRENT:
                isValid = !hasHistoryEventTime && !hasStepType && !hasStepExecutionId
                        && !hasStepMethod && !hasEventId;
                break;
            case HISTORY_EVENT_TIME:
                isValid = hasHistoryEventTime && !hasStepType && !hasStepExecutionId
                        && !hasStepMethod && !hasEventId;
                break;
            case STEP_TYPE:
                isValid = hasStepType && !hasHistoryEventTime && !hasStepExecutionId
                        && !hasStepMethod && !hasEventId;
                break;
            case STEP_EXECUTION_ID:
                isValid = hasStepExecutionId && hasStepMethod && !hasHistoryEventTime
                        && !hasStepType && !hasEventId;
                break;
            case EVENT_ID:
                isValid = eventId > 0 && !hasHistoryEventTime && !hasStepType
                        && !hasStepExecutionId && !hasStepMethod;
                break;
            default:
                isValid = false;
        }
        if (!isValid) {
            throw new IllegalArgumentException(operation + " point " + type
                    + " requires exactly its own selector: " + describeHistoryPointSelector(type));
        }
    }

    private static String describeHistoryPointSelector(final TimeTravelType type) {
        switch (type) {
            case HISTORY_EVENT_TIME:
                return "historyEventTime";
            case STEP_TYPE:
                return "stepType";
            case STEP_EXECUTION_ID:
                return "stepExecutionId and stepMethod";
            case EVENT_ID:
                return "a positive eventId";
            default:
                return "no selector";
        }
    }

    io.superdurable.gen.FlowConfig mapFlowConfig(final FlowConfig config) {
        final io.superdurable.gen.FlowConfig.Builder mapped =
                io.superdurable.gen.FlowConfig.newBuilder();
        if (config != null) {
            if (config.getActiveStepSearchMode() != null) {
                mapped.setActiveStepSearchMode(mapSearchMode(config.getActiveStepSearchMode()));
            }
            if (config.getStepDurability() != null) {
                mapped.setStepDurability(mapDurability(config.getStepDurability()));
            }
            if (config.getAttributeStoreNames() != null) {
                mapped.setAttributeStoreNames(io.superdurable.gen.AttributeStoreNames.newBuilder()
                        .addAllNames(config.getAttributeStoreNames()));
            }
            if (config.getHistoryWindowEvents() != null) {
                mapped.setHistoryWindowEvents(config.getHistoryWindowEvents());
            }
            if (config.getOffloadHistory() != null) {
                mapped.setOffloadHistory(config.getOffloadHistory());
            }
        }
        return mapped.build();
    }

    private static void applyAttributeSync(
            final AttributeWrite.Builder write,
            final PersistenceDefinition definition) {
        if (definition.isSyncToAttributeStore()) {
            write.setSyncConfig(AttributeSyncConfig.newBuilder().setEnabled(true));
        }
    }

    private static io.superdurable.gen.FlowRetryPolicy mapFlowRetry(final RetryPolicy retry) {
        final io.superdurable.gen.FlowRetryPolicy.Builder mapped =
                io.superdurable.gen.FlowRetryPolicy.newBuilder()
                        .setBackoffCoefficient((float) retry.getBackoffCoefficient())
                        .setMaximumAttempts(retry.getMaximumAttempts());
        if (retry.getInitialInterval() != null) {
            mapped.setInitialIntervalSeconds(seconds32(retry.getInitialInterval()));
        }
        if (retry.getMaximumInterval() != null) {
            mapped.setMaximumIntervalSeconds(seconds32(retry.getMaximumInterval()));
        }
        return mapped.build();
    }

    private static int seconds32(final Duration duration) {
        if (duration == null || duration.isNegative() || duration.getNano() != 0
                || duration.getSeconds() > Integer.MAX_VALUE) {
            throw new IllegalArgumentException("Duration must be whole seconds within int32");
        }
        return (int) duration.getSeconds();
    }

    private static final class ClientRequestBudget {
        private final long deadlineNanos;

        private ClientRequestBudget(final Duration requestTimeout) {
            final int requestTimeoutSeconds = seconds32(requestTimeout);
            deadlineNanos = requestTimeoutSeconds == 0
                    ? 0
                    : System.nanoTime() + requestTimeout.toNanos();
        }

        private long getDeadlineNanos() {
            return deadlineNanos;
        }

        private ClientRequestAttempt nextAttempt() {
            if (deadlineNanos == 0) {
                return new ClientRequestAttempt(0, 0);
            }
            final long remainingNanos = deadlineNanos - System.nanoTime();
            if (remainingNanos <= 0) {
                throw new RequestTimeoutException(
                        io.grpc.Status.Code.DEADLINE_EXCEEDED,
                        "request timed out",
                        null);
            }
            final int remainingSeconds = (int) Math.min(
                    Integer.MAX_VALUE,
                    (remainingNanos + TimeUnit.SECONDS.toNanos(1) - 1)
                            / TimeUnit.SECONDS.toNanos(1));
            return new ClientRequestAttempt(remainingSeconds, remainingNanos);
        }

        // The server can reset the stream with CANCEL as the shared deadline passes.
        private boolean isTimeout(final io.grpc.Status.Code code) {
            return (code == io.grpc.Status.Code.DEADLINE_EXCEEDED || code == io.grpc.Status.Code.CANCELLED)
                    && hasExpired();
        }

        private boolean hasExpired() {
            return deadlineNanos != 0 && System.nanoTime() >= deadlineNanos;
        }
    }

    private static final class ClientRequestAttempt {
        private final int remainingSeconds;
        private final long remainingNanos;

        private ClientRequestAttempt(final int remainingSeconds, final long remainingNanos) {
            this.remainingSeconds = remainingSeconds;
            this.remainingNanos = remainingNanos;
        }

        private int getRemainingSeconds() {
            return remainingSeconds;
        }

        private long getRemainingNanos() {
            return remainingNanos;
        }

        private boolean hasDeadline() {
            return remainingNanos != 0;
        }
    }

    private static Instant instant(final Timestamp timestamp) {
        return Instant.ofEpochSecond(timestamp.getSeconds(), timestamp.getNanos());
    }

    private static io.superdurable.gen.IdReusePolicy mapIdReuse(final IdReusePolicy policy) {
        switch (policy) {
            case ALLOW_IF_PREVIOUS_FAILED:
                return io.superdurable.gen.IdReusePolicy
                        .ID_REUSE_POLICY_ALLOW_IF_PREVIOUS_EXISTS_ABNORMALLY;
            case ALLOW_IF_NOT_RUNNING:
                return io.superdurable.gen.IdReusePolicy.ID_REUSE_POLICY_ALLOW_IF_NO_RUNNING;
            case DISALLOW:
                return io.superdurable.gen.IdReusePolicy.ID_REUSE_POLICY_DISALLOW_REUSE;
            case TERMINATE_IF_RUNNING:
                return io.superdurable.gen.IdReusePolicy
                        .ID_REUSE_POLICY_ALLOW_TERMINATE_IF_RUNNING;
            default:
                return io.superdurable.gen.IdReusePolicy.ID_REUSE_POLICY_UNSPECIFIED;
        }
    }

    private static io.superdurable.gen.StopType mapStopType(final StopType type) {
        switch (type) {
            case TERMINATE:
                return io.superdurable.gen.StopType.STOP_TYPE_TERMINATE;
            case FAIL:
                return io.superdurable.gen.StopType.STOP_TYPE_FAIL;
            case GRACEFUL_COMPLETE:
                return io.superdurable.gen.StopType.STOP_TYPE_GRACEFUL_COMPLETE;
            case FORCE_COMPLETE:
                return io.superdurable.gen.StopType.STOP_TYPE_FORCE_COMPLETE;
            default:
                return io.superdurable.gen.StopType.STOP_TYPE_CANCEL;
        }
    }

    private static FlowResetType mapTimeTravelType(final TimeTravelType type) {
        switch (type) {
            case BEGINNING:
                return FlowResetType.FLOW_RESET_TYPE_BEGINNING;
            case HISTORY_EVENT_TIME:
                return FlowResetType.FLOW_RESET_TYPE_HISTORY_EVENT_TIME;
            case STEP_TYPE:
                return FlowResetType.FLOW_RESET_TYPE_STEP_TYPE;
            case STEP_EXECUTION_ID:
                return FlowResetType.FLOW_RESET_TYPE_STEP_EXECUTION_ID;
            case EVENT_ID:
                return FlowResetType.FLOW_RESET_TYPE_EVENT_ID;
            default:
                return FlowResetType.FLOW_RESET_TYPE_UNSPECIFIED;
        }
    }

    private static FlowCloneForkPointType mapCloneForkPointType(final TimeTravelType type) {
        switch (type) {
            case BEGINNING:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_BEGINNING;
            case HISTORY_EVENT_TIME:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_HISTORY_EVENT_TIME;
            case STEP_TYPE:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_STEP_TYPE;
            case STEP_EXECUTION_ID:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_STEP_EXECUTION_ID;
            case EVENT_ID:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_EVENT_ID;
            default:
                return FlowCloneForkPointType.FLOW_CLONE_FORK_POINT_TYPE_CURRENT;
        }
    }

    static io.superdurable.gen.SubFlowResetPolicy mapSubFlowResetPolicy(
            final SubFlowResetPolicy policy) {
        switch (policy) {
            case ALWAYS_RESTART:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ALWAYS_RESTART;
            case ALWAYS_FAIL:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ALWAYS_FAIL;
            case ALWAYS_REJECT:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ALWAYS_REJECT;
            case ATTACH_ELSE_RESTART:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ATTACH_ELSE_RESTART;
            case ATTACH_ELSE_FAIL:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ATTACH_ELSE_FAIL;
            case ATTACH_ELSE_REJECT:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_ATTACH_ELSE_REJECT;
            default:
                return io.superdurable.gen.SubFlowResetPolicy.SUB_FLOW_RESET_POLICY_UNSPECIFIED;
        }
    }

    private static FlowResetStepMethod mapTimeTravelStepMethod(final TimeTravelStepMethod method) {
        switch (method) {
            case WAIT_FOR:
                return FlowResetStepMethod.FLOW_RESET_STEP_METHOD_WAIT_FOR;
            case EXECUTE:
                return FlowResetStepMethod.FLOW_RESET_STEP_METHOD_EXECUTE;
            default:
                return FlowResetStepMethod.FLOW_RESET_STEP_METHOD_UNSPECIFIED;
        }
    }

    static FlowStatus mapFlowStatus(final io.superdurable.gen.FlowStatus status) {
        switch (status) {
            case FLOW_STATUS_RUNNING:
                return FlowStatus.RUNNING;
            case FLOW_STATUS_COMPLETED:
                return FlowStatus.COMPLETED;
            case FLOW_STATUS_FAILED:
                return FlowStatus.FAILED;
            case FLOW_STATUS_SERVER_SIDE_TIMEOUT_INTERNAL_ONLY:
                return FlowStatus.SERVER_SIDE_TIMEOUT_INTERNAL_ONLY;
            case FLOW_STATUS_TERMINATED:
                return FlowStatus.TERMINATED;
            case FLOW_STATUS_CANCELED:
                return FlowStatus.CANCELED;
            default:
                throw new IllegalArgumentException("unknown Flow status " + status);
        }
    }

    static FlowErrorType mapNullableFlowErrorType(
            final io.superdurable.gen.FlowErrorType type) {
        switch (type) {
            case FLOW_ERROR_TYPE_STEP_DECISION_FAILING_FLOW:
                return FlowErrorType.STEP_DECISION_FAILED;
            case FLOW_ERROR_TYPE_CLIENT_API_FAILING_FLOW:
                return FlowErrorType.CLIENT_API_FAILED;
            case FLOW_ERROR_TYPE_WORKER_API_FAIL:
                return FlowErrorType.WORKER_API_FAILED;
            case FLOW_ERROR_TYPE_INVALID_USER_FLOW_CODE:
                return FlowErrorType.INVALID_USER_FLOW_CODE;
            case FLOW_ERROR_TYPE_INTERNAL:
                return FlowErrorType.INTERNAL;
            case FLOW_ERROR_TYPE_FLOW_TIMEOUT:
                return FlowErrorType.FLOW_TIMEOUT;
            case FLOW_ERROR_TYPE_SUB_FLOW_ABANDONED:
                return FlowErrorType.SUB_FLOW_ABANDONED;
            default:
                return null;
        }
    }

    private <T> T call(final RpcCall<T> rpc) {
        return call(rpc, FlowTargetRequirement.NONE, null);
    }

    private <T> T call(
            final RpcCall<T> rpc,
            final FlowTargetRequirement requirement,
            final String flowId) {
        negotiateServerProtocol();
        try {
            return GrpcCredential.callUnaryWithRetry(options.getCredential(), rpc::invoke);
        } catch (StatusRuntimeException exception) {
            throw GrpcExceptionTranslator.translate(exception, requirement, flowId);
        }
    }

    private static io.superdurable.gen.ActiveStepSearchMode mapSearchMode(
            final ActiveStepSearchMode mode) {
        switch (mode) {
            case ALL:
                return io.superdurable.gen.ActiveStepSearchMode
                        .ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_ALL;
            case WITH_WAIT_FOR:
                return io.superdurable.gen.ActiveStepSearchMode
                        .ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_STEPS_WITH_WAIT_FOR;
            case DISABLED:
                return io.superdurable.gen.ActiveStepSearchMode
                        .ACTIVE_STEP_SEARCH_MODE_DISABLED;
            default:
                return io.superdurable.gen.ActiveStepSearchMode
                        .ACTIVE_STEP_SEARCH_MODE_UNSPECIFIED;
        }
    }

    private static io.superdurable.gen.StepDurability mapDurability(
            final StepDurability durability) {
        if (durability == StepDurability.SYNC) {
            return io.superdurable.gen.StepDurability.STEP_DURABILITY_SYNC;
        }
        if (durability == StepDurability.ASYNC) {
            return io.superdurable.gen.StepDurability.STEP_DURABILITY_ASYNC;
        }
        return io.superdurable.gen.StepDurability.STEP_DURABILITY_UNSPECIFIED;
    }

    private final class RpcInvocationHandler implements InvocationHandler {
        private final RpcTarget target;

        private RpcInvocationHandler(final RpcTarget target) {
            this.target = target;
        }

        @Override
        public Object invoke(
                final Object stub,
                final Method method,
                final Object[] arguments) {
            final Object input = arguments.length == 2 ? arguments[1] : null;
            final RPCInvokeOptions invokeOptions = rpcInvokeOptions.get() == null
                    ? RPCInvokeOptions.newBuilder().build()
                    : rpcInvokeOptions.get();
            final Object output = invokeRpc(target, method, input, invokeOptions);
            return method.getReturnType() == Void.TYPE ? null : RPCResult.of(output);
        }
    }

    private interface RpcInvocation<T> {
        T invoke();
    }

    private static final class RpcTarget {
        private final Registry.RegisteredFlow flow;
        private final String flowId;
        private final String runId;

        private RpcTarget(
                final Registry.RegisteredFlow flow,
                final String flowId,
                final String runId) {
            this.flow = flow;
            this.flowId = flowId;
            this.runId = runId;
        }
    }

    private interface RpcCall<T> {
        T invoke();
    }
}
