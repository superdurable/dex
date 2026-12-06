/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Sustainable Use License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0
 */

package io.superdurable.dex;

import com.google.protobuf.Empty;
import io.grpc.ManagedChannel;
import io.grpc.Server;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.netty.shaded.io.grpc.netty.NettyChannelBuilder;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.stub.ServerCallStreamObserver;
import io.grpc.stub.StreamObserver;
import io.superdurable.gen.FlowDefinitionUploadOutcome;
import io.superdurable.gen.FlowDefinitionUploadResult;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.ServerInfo;
import io.superdurable.gen.SyncAttributeIndexRequest;
import io.superdurable.gen.SyncAttributeIndexResponse;
import io.superdurable.gen.UploadFlowDefinitionsRequest;
import io.superdurable.gen.UploadFlowDefinitionsResponse;
import org.junit.jupiter.api.Test;

import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.logging.Handler;
import java.util.logging.LogRecord;
import java.util.logging.Logger;
import java.util.logging.SimpleFormatter;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class FlowDefinitionUploadDeadlineTest {
    private static final int LARGE_CONTENT_BYTES = 9 * 1024 * 1024;

    @Test
    void redactsAuthenticationDetailsFromWorkerUploadLogs() throws Exception {
        final String sentinel = "sentinel-server-detail";
        for (Status status : Arrays.asList(Status.UNAUTHENTICATED, Status.PERMISSION_DENIED,
                Status.INVALID_ARGUMENT)) {
            final Server server = startServer((request, observer) ->
                    observer.onError(status.withDescription(sentinel).asRuntimeException()));
            final ManagedChannel channel = NettyChannelBuilder.forAddress("127.0.0.1", server.getPort())
                    .usePlaintext()
                    .build();
            final Logger logger = Logger.getLogger(FlowDefinitionUploads.class.getName());
            final StringBuilder logs = new StringBuilder();
            final Handler capture = new Handler() {
                @Override
                public void publish(final LogRecord record) {
                    logs.append(new SimpleFormatter().format(record));
                }

                @Override
                public void flush() {
                }

                @Override
                public void close() {
                }
            };
            logger.addHandler(capture);
            try {
                final FlowServiceGrpc.FlowServiceBlockingStub stub = FlowServiceGrpc.newBlockingStub(channel);
                final FlowDefinitionDocument document = new FlowDefinitionDocument("UploadFlow",
                        "{\"schemaVersion\":\"2.0\",\"flow\":{\"name\":\"UploadFlow\"}}".getBytes(StandardCharsets.UTF_8),
                        Instant.parse("2026-11-01T00:00:00Z"));
                FlowDefinitionUploads.uploadAtWorkerStart(stub, null, Duration.ofSeconds(5),
                        Collections.singletonList(document), Collections.singleton("UploadFlow"));
                final String output = logs.toString();
                assertTrue(output.contains("cannot upload Flow definitions"), output);
                assertTrue(output.contains(status.getCode().name()), output);
                if (status == Status.INVALID_ARGUMENT) {
                    assertTrue(output.contains(sentinel), output);
                } else {
                    assertFalse(output.contains(sentinel), output);
                    assertTrue(output.contains(status == Status.UNAUTHENTICATED
                            ? "Check the credentials configured for Dex."
                            : "Check that the credentials have permission for this Dex operation."), output);
                }
                final StatusRuntimeException failure = assertThrows(StatusRuntimeException.class,
                        () -> stub.withDeadlineAfter(5, TimeUnit.SECONDS)
                                .uploadFlowDefinitions(UploadFlowDefinitionsRequest.getDefaultInstance()));
                assertEquals(status.getCode(), failure.getStatus().getCode());
                assertEquals(sentinel, failure.getStatus().getDescription());
            } finally {
                logger.removeHandler(capture);
                channel.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
                server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
            }
        }
    }

    @Test
    void sharesOneDeadlineAcrossUploadBatches() throws Exception {
        final List<Long> remainingMillis = new CopyOnWriteArrayList<Long>();
        final Server server = startServer((request, observer) -> {
            remainingMillis.add(io.grpc.Context.current().getDeadline().timeRemaining(TimeUnit.MILLISECONDS));
            sleepQuietly(600);
            respondCreated(request, observer);
        });
        final Worker worker = newWorker(server, Duration.ofMillis(1500));
        final Thread workerThread = startWorkerThread(worker);
        try {
            worker.waitPullRegistered(Duration.ofSeconds(10));
            assertEquals(2, remainingMillis.size());
            assertTrue(remainingMillis.get(0) > 1200, "first batch remaining " + remainingMillis.get(0));
            assertTrue(remainingMillis.get(1) < 1000, "second batch remaining " + remainingMillis.get(1));
        } finally {
            worker.close();
            workerThread.join(10_000L);
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void stopCancelsAnInFlightUpload() throws Exception {
        final CountDownLatch uploadStarted = new CountDownLatch(1);
        final Server server = startServer((request, observer) -> {
            uploadStarted.countDown();
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            while (!io.grpc.Context.current().isCancelled() && System.nanoTime() < deadline) {
                sleepQuietly(20);
            }
        });
        final Worker worker = newWorker(server, Duration.ofMinutes(2));
        final Thread workerThread = startWorkerThread(worker);
        try {
            assertTrue(uploadStarted.await(10, TimeUnit.SECONDS));
            final long stopStarted = System.nanoTime();
            worker.stop();
            workerThread.join(10_000L);
            assertFalse(workerThread.isAlive());
            assertTrue(System.nanoTime() - stopStarted < TimeUnit.SECONDS.toNanos(10));
        } finally {
            worker.close();
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    @Test
    void stopDuringServerInfoCancelsStartWithinTheStopDeadline() throws Exception {
        final CountDownLatch serverInfoStarted = new CountDownLatch(1);
        final CountDownLatch serverInfoCancelled = new CountDownLatch(1);
        final Server server = startServer(stallServerInfo(serverInfoStarted, serverInfoCancelled),
                (request, observer) -> respondCreated(request, observer));
        final Worker worker = newWorker(server, Duration.ofMinutes(1));
        final CompletableFuture<Void> started = CompletableFuture.runAsync(worker::start);
        try {
            assertTrue(serverInfoStarted.await(10, TimeUnit.SECONDS));
            final CompletableFuture<Void> stopped = CompletableFuture.runAsync(worker::stop);
            stopped.get(10, TimeUnit.SECONDS);
            final ExecutionException failure = assertThrows(ExecutionException.class,
                    () -> started.get(10, TimeUnit.SECONDS));
            assertTrue(failure.getCause() instanceof CancellationException, "start failure " + failure.getCause());
            assertTrue(serverInfoCancelled.await(10, TimeUnit.SECONDS));
        } finally {
            // Ends the held RPC first so cleanup never waits for its one-minute deadline.
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
            worker.close();
        }
    }

    @Test
    void callerContextCancellationDuringServerInfoKeepsItsOwnStartError() throws Exception {
        assertCallerCancellationKeepsItsOwnStartError(CallerCancellationStop.NONE);
    }

    @Test
    void stopAfterCallerContextCancellationKeepsTheCallerStartError() throws Exception {
        assertCallerCancellationKeepsItsOwnStartError(CallerCancellationStop.AFTER_CANCELLATION);
    }

    @Test
    void stopFromCallerCancellationListenerKeepsTheCallerStartError() throws Exception {
        assertCallerCancellationKeepsItsOwnStartError(CallerCancellationStop.IN_CANCELLATION_LISTENER);
    }

    // When the test calls Worker.stop relative to the caller Context cancellation.
    private enum CallerCancellationStop {
        NONE,
        AFTER_CANCELLATION,
        // The caller's own listener runs before gRPC propagates the cancellation to child Contexts.
        IN_CANCELLATION_LISTENER
    }

    private static void assertCallerCancellationKeepsItsOwnStartError(final CallerCancellationStop stop)
            throws Exception {
        final CountDownLatch serverInfoStarted = new CountDownLatch(1);
        final CountDownLatch serverInfoCancelled = new CountDownLatch(1);
        final Server server = startServer(stallServerInfo(serverInfoStarted, serverInfoCancelled),
                (request, observer) -> respondCreated(request, observer));
        final Worker worker = newWorker(server, Duration.ofMinutes(1));
        final io.grpc.Context.CancellableContext callerContext = io.grpc.Context.current().withCancellation();
        final CompletableFuture<Void> started = CompletableFuture.runAsync(() -> callerContext.run(worker::start));
        try {
            assertTrue(serverInfoStarted.await(10, TimeUnit.SECONDS));
            if (stop == CallerCancellationStop.IN_CANCELLATION_LISTENER) {
                callerContext.addListener(cancelled -> worker.stop(), Runnable::run);
            }
            callerContext.cancel(null);
            assertTrue(serverInfoCancelled.await(10, TimeUnit.SECONDS));
            if (stop == CallerCancellationStop.AFTER_CANCELLATION) {
                CompletableFuture.runAsync(worker::stop).get(10, TimeUnit.SECONDS);
            }
            final ExecutionException outcome = assertThrows(ExecutionException.class,
                    () -> started.get(10, TimeUnit.SECONDS));
            final Throwable failure = outcome.getCause();
            assertFalse(failure instanceof CancellationException, "start failure " + failure);
            assertTrue(failure instanceof IllegalStateException, "start failure " + failure);
            assertEquals(Status.Code.CANCELLED, Status.fromThrowable(failure).getCode(), "start failure " + failure);
        } finally {
            callerContext.cancel(null);
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
            worker.close();
        }
    }

    // Holds GetServerInfo open without completing it and records its cancellation.
    private static ServerInfoHandler stallServerInfo(
            final CountDownLatch serverInfoStarted, final CountDownLatch serverInfoCancelled) {
        return observer -> {
            ((ServerCallStreamObserver<ServerInfo>) observer).setOnCancelHandler(serverInfoCancelled::countDown);
            serverInfoStarted.countDown();
        };
    }

    private static Worker newWorker(final Server server, final Duration timeout) {
        final List<Flow<?>> flows = Arrays.<Flow<?>>asList(
                new DeadlineFlow("DeadlineFirstFlow"), new DeadlineFlow("DeadlineSecondFlow"));
        return new Worker(new Registry(flows), new EmptyBlobCache(), WorkerOptions.newBuilder()
                .serverAddress("127.0.0.1:" + server.getPort())
                .attributeIndexSyncTimeout(timeout)
                .flowDefinitions(Arrays.asList(
                        largeDocument("DeadlineFirstFlow"), largeDocument("DeadlineSecondFlow")))
                .build());
    }

    private static FlowDefinitionDocument largeDocument(final String flowType) {
        final StringBuilder content = new StringBuilder("{\"schemaVersion\":\"2.0\",\"flow\":{\"name\":\"")
                .append(flowType).append("\"},\"padding\":\"");
        while (content.length() < LARGE_CONTENT_BYTES) {
            content.append("xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
        }
        content.append("\"}");
        return new FlowDefinitionDocument(flowType, content.toString().getBytes(StandardCharsets.UTF_8),
                Instant.parse("2026-11-01T00:00:00Z"));
    }

    private static Thread startWorkerThread(final Worker worker) {
        final Thread thread = new Thread(() -> {
            try {
                worker.start();
            } catch (RuntimeException ignored) {
                // A stopped Worker may end start with a shutdown failure; the test checks liveness.
            }
        }, "flow-definition-deadline-worker");
        thread.start();
        return thread;
    }

    private static Server startServer(final UploadHandler uploadHandler) throws Exception {
        return startServer(observer -> {
            observer.onNext(ServerInfo.newBuilder()
                    .setServerVersion("test")
                    .setMinimumSupportedProtocolVersion(1)
                    .setCurrentProtocolVersion(4)
                    .build());
            observer.onCompleted();
        }, uploadHandler);
    }

    private static Server startServer(final ServerInfoHandler serverInfoHandler, final UploadHandler uploadHandler)
            throws Exception {
        return NettyServerBuilder.forAddress(new java.net.InetSocketAddress("127.0.0.1", 0))
                .maxInboundMessageSize(64 * 1024 * 1024)
                .addService(new PullTaskTestService())
                .addService(new FlowServiceGrpc.FlowServiceImplBase() {
                    @Override
                    public void getServerInfo(final Empty request, final StreamObserver<ServerInfo> observer) {
                        serverInfoHandler.handle(observer);
                    }

                    @Override
                    public void syncAttributeIndexes(final SyncAttributeIndexRequest request,
                            final StreamObserver<SyncAttributeIndexResponse> observer) {
                        observer.onNext(SyncAttributeIndexResponse.getDefaultInstance());
                        observer.onCompleted();
                    }

                    @Override
                    public void uploadFlowDefinitions(final UploadFlowDefinitionsRequest request,
                            final StreamObserver<UploadFlowDefinitionsResponse> observer) {
                        uploadHandler.handle(request, observer);
                    }
                })
                .build()
                .start();
    }

    private static void respondCreated(
            final UploadFlowDefinitionsRequest request,
            final StreamObserver<UploadFlowDefinitionsResponse> observer) {
        final UploadFlowDefinitionsResponse.Builder response = UploadFlowDefinitionsResponse.newBuilder();
        for (io.superdurable.gen.FlowDefinitionUpload upload : request.getDefinitionsList()) {
            response.addResults(FlowDefinitionUploadResult.newBuilder()
                    .setFlowType(upload.getFlowType())
                    .setOutcome(FlowDefinitionUploadOutcome.FLOW_DEFINITION_UPLOAD_OUTCOME_CREATED));
        }
        observer.onNext(response.build());
        observer.onCompleted();
    }

    private static void sleepQuietly(final long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }

    private interface ServerInfoHandler {
        void handle(StreamObserver<ServerInfo> observer);
    }

    private interface UploadHandler {
        void handle(UploadFlowDefinitionsRequest request, StreamObserver<UploadFlowDefinitionsResponse> observer);
    }

    private static final class DeadlineFlow implements Flow<String> {
        private final String flowType;
        private final DeadlineStep step = new DeadlineStep();

        private DeadlineFlow(final String flowType) {
            this.flowType = flowType;
        }

        @Override
        public String getFlowType() {
            return flowType;
        }

        @Override
        public StepList<String> getSteps() {
            return StepList.startStep(step);
        }
    }

    private static final class DeadlineStep implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String input) {
            return StepDecision.gracefulComplete(input);
        }
    }

    private static final class EmptyBlobCache implements BlobCache {
        @Override
        public Optional<byte[]> get(final String blobId) {
            return Optional.empty();
        }

        @Override
        public boolean put(final String blobId, final byte[] payload) {
            return true;
        }

        @Override
        public void delete(final String blobId) {
        }

        @Override
        public void deleteAll() {
        }

        @Override
        public void close() {
        }
    }
}
