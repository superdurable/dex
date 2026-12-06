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
import com.google.protobuf.Timestamp;
import io.grpc.Server;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.stub.ServerCallStreamObserver;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.stub.StreamObserver;
import io.superdurable.dex.exceptions.RetryAfterException;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.InvokeExecuteMethodRequest;
import io.superdurable.gen.InvokeWaitForMethodRequest;
import io.superdurable.gen.PollWorkerTask;
import io.superdurable.gen.PollWorkerTaskCancelTask;
import io.superdurable.gen.PollWorkerTaskReconnect;
import io.superdurable.gen.PollWorkerTaskRejectReason;
import io.superdurable.gen.PollWorkerTaskRequest;
import io.superdurable.gen.PollWorkerTaskResponse;
import io.superdurable.gen.ServerInfo;
import io.superdurable.gen.SyncAttributeIndexRequest;
import io.superdurable.gen.SyncAttributeIndexResponse;
import io.superdurable.gen.WorkerTaskServiceGrpc;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.lang.reflect.Field;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Collections;
import java.util.Optional;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.logging.Handler;
import java.util.logging.LogRecord;
import java.util.logging.Logger;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNotSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class PullWorkerTest {
    @Test
    void readinessRequiresBothGeneralAndReservedRpcSlotKinds() throws Exception {
        for (boolean shouldDelayRpc : new boolean[] {false, true}) {
            final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                    Collections.<Boolean>emptyList(), !shouldDelayRpc);
            pollServer.shouldDelayRpcRegistration = shouldDelayRpc;
            try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 2,
                    Duration.ofSeconds(5), false, 1, 1)) {
                final PollStream pending = pollServer.awaitQueue(shouldDelayRpc ? "RPC_ONLY" : "PullTestFlow");
                assertThrows(java.util.concurrent.TimeoutException.class,
                        () -> running.worker.waitPullRegistered(Duration.ofMillis(20)));
                assertFalse(running.worker.getPullRegistrationState().isReady());
                pending.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                        io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
                running.worker.waitPullRegistered(Duration.ofSeconds(5));
                assertTrue(running.worker.getPullRegistrationState().isReady());
                assertEquals(2, running.worker.getPullRegistrationState().getQueues().size());
            }
        }
    }

    @Test
    void stopDropsLateTasksAndHalfClosesOnlyAfterBusyFinalOutput() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(Duration.ofSeconds(1));
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2)) {
            final PollStream busy = pollServer.awaitQueue("PullTestFlow");
            final PollStream idle = pollServer.awaitQueue("PullTestFlow");
            busy.assign(executeTask("started", "block"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            final AtomicReference<Throwable> stopFailure = new AtomicReference<Throwable>();
            final Thread stopping = new Thread(() -> {
                try {
                    running.stop();
                } catch (Throwable failure) {
                    stopFailure.set(failure);
                }
            });
            stopping.start();
            assertTrue(idle.closed.await(5, TimeUnit.SECONDS));
            assertTrue(idle.isHalfClosed);
            assertFalse(busy.isHalfClosed);
            idle.assign(executeTask("late-idle", "small"));
            busy.assign(executeTask("late-busy", "small"));
            flow.release.countDown();
            assertEquals("started", busy.awaitFrame().getTaskFrame().getTaskId());
            assertTrue(busy.closed.await(5, TimeUnit.SECONDS));
            assertTrue(busy.isHalfClosed);
            assertTrue(busy.hasFinalFrameAtHalfClose);
            busy.assign(executeTask("late-half-closed", "small"));
            stopping.join(5000L);
            assertFalse(stopping.isAlive());
            assertEquals(null, stopFailure.get());
            assertEquals(1, flow.executeCalls.get());
            assertTrue(idle.frames.isEmpty());
            assertTrue(busy.frames.isEmpty());
        }
    }

    @Test
    void waitsForTheLastQueueAndSupportsTimeoutInterruptionAndEarlyStop() throws Exception {
        final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                Collections.<Boolean>emptyList(), true);
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            final PollStream pending = pollServer.awaitQueue("PullTestFlow");
            assertThrows(java.util.concurrent.TimeoutException.class,
                    () -> running.worker.waitPullRegistered(Duration.ofMillis(20)));
            assertFalse(running.worker.getPullRegistrationState().isReady());
            final AtomicReference<Throwable> waitingFailure = new AtomicReference<Throwable>();
            final Thread waiting = new Thread(() -> {
                try {
                    running.worker.waitPullRegistered(Duration.ofSeconds(5));
                } catch (Throwable failure) {
                    waitingFailure.set(failure);
                }
            });
            waiting.start();
            waiting.interrupt();
            waiting.join(5000L);
            assertTrue(waitingFailure.get() instanceof InterruptedException);
            pending.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                    io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            assertTrue(running.worker.getPullRegistrationState().isReady());
        }
        try (Worker worker = new Worker(new Registry(Collections.<Flow<?>>emptyList()), new EmptyBlobCache(),
                WorkerOptions.newBuilder().pull(PullWorkerOptions.newBuilder().build()).build())) {
            worker.stop();
            assertThrows(IllegalStateException.class, () -> worker.waitPullRegistered(Duration.ofSeconds(1)));
        }
    }

    @Test
    void waitsForEveryQueueAndKeepsReadinessAfterStop() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final PullRegistrationState snapshot = running.worker.getPullRegistrationState();
            assertTrue(snapshot.isReady());
            assertEquals(1, snapshot.getQueues().size());
            assertTrue(snapshot.getQueues().get(0).hasRegisteredStream());
            running.stop();
            running.worker.waitPullRegistered(Duration.ZERO);
            assertTrue(running.worker.getPullRegistrationState().isReady());
            assertFalse(running.worker.getPullRegistrationState().getQueues().get(0).hasRegisteredStream());
            assertTrue(snapshot.getQueues().get(0).hasRegisteredStream());
            assertThrows(UnsupportedOperationException.class, () -> snapshot.getQueues().clear());
        }
    }

    @Test
    void reportsEveryPermanentStatusBeforeReadinessWithoutStoppingByDefault() throws Exception {
        for (Status rejection : Arrays.asList(Status.INVALID_ARGUMENT, Status.RESOURCE_EXHAUSTED,
                Status.UNIMPLEMENTED, Status.PERMISSION_DENIED, Status.UNAUTHENTICATED)) {
            try (RunningWorker running = new RunningWorker(new PollServer(rejection), new TestFlow(), 1)) {
                final PullRegistrationError failure = assertThrows(PullRegistrationError.class,
                        () -> running.worker.waitPullRegistered(Duration.ofSeconds(5)));
                assertFalse(failure.getQueue().isEmpty());
                assertEquals(rejection.getCode(), Status.fromThrowable(failure.getCause()).getCode());
                assertFalse(running.worker.getPullRegistrationState().isReady());
                assertTrue(running.workerThread.isAlive());
            }
        }
    }

    @Test
    void serverResourceExhaustedDuringRegistrationFailsStartup() throws Exception {
        final PollServer pollServer = new PollServer(Status.RESOURCE_EXHAUSTED.withDescription("Worker stream limit"));
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1,
                Duration.ofSeconds(5), true, 1, 0)) {
            assertThrows(PullRegistrationError.class, () -> running.worker.waitPullRegistered(Duration.ofSeconds(5)));
            running.workerThread.join(5_000L);
            assertFalse(running.workerThread.isAlive());
            assertTrue(running.failure.get() instanceof PullRegistrationError);
            assertEquals(Status.Code.RESOURCE_EXHAUSTED,
                    Status.fromThrowable(running.failure.get().getCause()).getCode());
        }
    }

    @Test
    void readinessDoesNotFlapOnTransientDisconnectAndRegistrationClearsPermanentError() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            first.responses.onError(Status.UNAVAILABLE.asRuntimeException());
            awaitRegistrationState(running, "PullTestFlow", false, false);
            assertTrue(running.worker.getPullRegistrationState().isReady());
            final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ZERO);
            replacement.responses.onError(Status.INVALID_ARGUMENT.asRuntimeException());
            awaitRegistrationState(running, "PullTestFlow", false, true);
            assertFalse(running.worker.getPullRegistrationState().isReady());
            running.worker.waitPullRegistered(Duration.ZERO);
            final PullWorker pull = running.pullWorker();
            final Field streamsField = PullWorker.class.getDeclaredField("streams");
            streamsField.setAccessible(true);
            synchronized (pull) {
                for (Object stream : (java.util.List<?>) streamsField.get(pull)) {
                    final Field queueField = stream.getClass().getDeclaredField("slotKind");
                    queueField.setAccessible(true);
                    if (io.superdurable.gen.PollWorkerSlotKind.POLL_WORKER_SLOT_KIND_STEP_AND_RPC.equals(queueField.get(stream))) {
                        final java.lang.reflect.Method open = stream.getClass().getDeclaredMethod("open");
                        open.setAccessible(true);
                        open.invoke(stream);
                    }
                }
            }
            awaitRegistrationState(running, "PullTestFlow", true, false);
            assertTrue(running.worker.getPullRegistrationState().isReady());
        }
    }

    @Test
    void permanentRejectionOptionStopsBeforeAndAfterReadiness() throws Exception {
        for (boolean hasRegistered : new boolean[] {false, true}) {
            final PollServer pollServer = hasRegistered ? new PollServer() : new PollServer(Status.INVALID_ARGUMENT);
            try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1,
                    Duration.ofMillis(100), true, 1)) {
                if (hasRegistered) {
                    running.worker.waitPullRegistered(Duration.ofSeconds(5));
                    pollServer.awaitQueue("PullTestFlow").responses.onError(Status.PERMISSION_DENIED.asRuntimeException());
                } else {
                    assertThrows(PullRegistrationError.class,
                            () -> running.worker.waitPullRegistered(Duration.ofSeconds(5)));
                }
                running.workerThread.join(5000L);
                assertFalse(running.workerThread.isAlive());
                assertTrue(running.failure.get() instanceof PullRegistrationError);
                running.worker.stop();
            }
        }
    }

    @Test
    void rejectedSurplusStreamDoesNotStopOrClearReadiness() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 2,
                Duration.ofMillis(100), true, 2)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            final PollStream second = pollServer.awaitQueue("PullTestFlow");
            second.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(second.awaitFrame().hasPong());
            first.responses.onError(Status.PERMISSION_DENIED.asRuntimeException());
            awaitRegistrationState(running, "PullTestFlow", true, true);
            assertTrue(running.worker.getPullRegistrationState().isReady());
            assertTrue(running.workerThread.isAlive());
            second.responses.onError(Status.PERMISSION_DENIED.asRuntimeException());
            running.workerThread.join(5000L);
            assertFalse(running.workerThread.isAlive());
            assertTrue(running.failure.get() instanceof PullRegistrationError);
        }
    }

    @Test
    void startupFailureReachesRegistrationWaiters() throws Exception {
        try (Worker worker = new Worker(new Registry(Collections.<Flow<?>>emptyList()), new EmptyBlobCache(),
                WorkerOptions.newBuilder().serverAddress("127.0.0.1:1")
                        .attributeIndexSyncTimeout(Duration.ofMillis(100))
                        .pull(PullWorkerOptions.newBuilder().build()).build())) {
            final java.util.concurrent.CompletableFuture<Throwable> waiting =
                    java.util.concurrent.CompletableFuture.supplyAsync(() -> {
                        try {
                            worker.waitPullRegistered(Duration.ofSeconds(5));
                            return null;
                        } catch (Throwable failure) {
                            return failure;
                        }
                    });
            final IllegalStateException failure = assertThrows(IllegalStateException.class, worker::start);
            assertTrue(waiting.get(5, TimeUnit.SECONDS) == failure);
            assertFalse(failure.getMessage().contains("incompatible"), failure.getMessage());
            assertEquals(Status.Code.UNAVAILABLE, Status.fromThrowable(failure.getCause()).getCode());
        }
        try (Worker worker = new Worker(new Registry(Collections.<Flow<?>>emptyList()), new EmptyBlobCache())) {
            assertFalse(worker.getPullRegistrationState().isReady());
            // The default ceiling of 100 always reserves one RPC-only slot.
            assertEquals(2, worker.getPullRegistrationState().getQueues().size());
            assertThrows(java.util.concurrent.TimeoutException.class,
                    () -> worker.waitPullRegistered(Duration.ZERO));
        }
    }

    @Test
    void namedTaskQueueRegistersEveryStreamAndReportsItInReadiness() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 2,
                Duration.ofSeconds(5), false, 1, 1, "blue", 5)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            assertEquals("blue", pollServer.awaitQueue("PullTestFlow").registration.getTaskQueue());
            assertEquals("blue", pollServer.awaitQueue("RPC_ONLY").registration.getTaskQueue());
            final PullRegistrationState state = running.worker.getPullRegistrationState();
            assertTrue(state.isReady());
            assertEquals(2, state.getQueues().size());
            for (PullQueueRegistrationState registration : state.getQueues()) {
                assertEquals("blue", registration.getTaskQueue());
                assertTrue(registration.hasRegisteredStream());
            }
        }
        try (RunningWorker running = new RunningWorker(new PollServer(), new TestFlow(), 1)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            assertEquals("", running.worker.getPullRegistrationState().getQueues().get(0).getTaskQueue());
        }
    }

    @Test
    void taskQueueEchoMismatchHalfClosesAsPermanentRejection() throws Exception {
        for (boolean shouldStopOnRejection : new boolean[] {false, true}) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            pollServer.registeredTaskQueueEcho = "";
            pollServer.shouldAssignTaskAfterRegistered = true;
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1,
                    Duration.ofMillis(200), shouldStopOnRejection, 1, 0, "blue", 5)) {
                final PullRegistrationError rejection = assertThrows(PullRegistrationError.class,
                        () -> running.worker.waitPullRegistered(Duration.ofSeconds(5)));
                assertEquals("blue", rejection.getTaskQueue());
                assertTrue(rejection.getMessage().contains("task queue blue"), rejection.getMessage());
                assertEquals(Status.Code.FAILED_PRECONDITION,
                        Status.fromThrowable(rejection.getCause()).getCode());
                // awaitQueue skips closed streams, and a mismatched stream half-closes at once.
                assertEquals(1, pollServer.allStreams.size());
                final PollStream stream = pollServer.allStreams.get(0);
                assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
                assertEquals("blue", stream.registration.getTaskQueue());
                assertTrue(stream.isHalfClosed);
                assertTrue(stream.frames.isEmpty());
                assertEquals(0, flow.executeCalls.get());
                final PullRegistrationState state = running.worker.getPullRegistrationState();
                assertFalse(state.isReady());
                assertEquals("blue", state.getQueues().get(0).getTaskQueue());
                assertFalse(state.getQueues().get(0).hasRegisteredStream());
                assertEquals(Status.Code.FAILED_PRECONDITION,
                        Status.fromThrowable(state.getQueues().get(0).getLastPermanentError()).getCode());
                if (shouldStopOnRejection) {
                    running.workerThread.join(5000L);
                    assertFalse(running.workerThread.isAlive());
                    assertTrue(running.failure.get() instanceof PullRegistrationError);
                    assertEquals("blue", ((PullRegistrationError) running.failure.get()).getTaskQueue());
                } else {
                    assertTrue(running.workerThread.isAlive());
                    Thread.sleep(300L);
                    assertEquals(1, pollServer.allStreams.size(), "a mismatch retries only after the permanent backoff");
                }
            }
        }
    }

    @Test
    void namedTaskQueueRefusesProtocolFourBeforeOpeningStreams() throws Exception {
        final PollServer pollServer = new PollServer();
        final Server server = NettyServerBuilder.forAddress(new java.net.InetSocketAddress("127.0.0.1", 0))
                .addService(new FlowServiceGrpc.FlowServiceImplBase() {
                    @Override
                    public void getServerInfo(final Empty request, final StreamObserver<ServerInfo> observer) {
                        observer.onNext(ServerInfo.newBuilder().setServerVersion("test")
                                .setMinimumSupportedProtocolVersion(1).setCurrentProtocolVersion(4).build());
                        observer.onCompleted();
                    }
                })
                .addService(pollServer).build().start();
        try (Worker worker = new Worker(new Registry(Arrays.<Flow<?>>asList(new TestFlow())), new EmptyBlobCache(),
                WorkerOptions.newBuilder().serverAddress("127.0.0.1:" + server.getPort())
                        .pull(PullWorkerOptions.newBuilder().maxConcurrentTasks(1).taskQueue("blue").build())
                        .build())) {
            final java.util.concurrent.CompletableFuture<Throwable> waiting =
                    java.util.concurrent.CompletableFuture.supplyAsync(() -> {
                        try {
                            worker.waitPullRegistered(Duration.ofSeconds(5));
                            return null;
                        } catch (Throwable failure) {
                            return failure;
                        }
                    });
            final IllegalStateException failure = assertThrows(IllegalStateException.class, worker::start);
            assertTrue(failure.getMessage().contains("requires Server protocol version 5"), failure.getMessage());
            assertTrue(waiting.get(5, TimeUnit.SECONDS) == failure);
            assertTrue(pollServer.allStreams.isEmpty());
        } finally {
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
            pollServer.shutdown();
        }
    }

    private static void awaitRegistrationState(final RunningWorker running, final String queue,
            final boolean hasRegisteredStream, final boolean hasPermanentError) throws Exception {
        final PullWorker pull = running.pullWorker();
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        synchronized (pull) {
            while (System.nanoTime() < deadline) {
                for (PullQueueRegistrationState registration : running.worker.getPullRegistrationState().getQueues()) {
                    if (("PullTestFlow".equals(queue)
                            ? "POLL_WORKER_SLOT_KIND_STEP_AND_RPC" : queue).equals(registration.getQueue())
                            && registration.hasRegisteredStream() == hasRegisteredStream
                            && (registration.getLastPermanentError() != null) == hasPermanentError) {
                        return;
                    }
                }
                pull.wait(10L);
            }
        }
        throw new AssertionError("registration state did not converge for " + queue);
    }

    @Test
    void validatesOptionsAndGeneratesHostnameBasedIdentity() {
        assertThrows(IllegalArgumentException.class,
                () -> PullWorkerOptions.newBuilder().maxConcurrentTasks(-1));
        assertThrows(IllegalArgumentException.class,
                () -> PullWorkerOptions.newBuilder().idleStreamsPerQueue(-1));
        assertThrows(IllegalArgumentException.class,
                () -> PullWorkerOptions.newBuilder().appWorkerID("bad id"));
        assertThrows(IllegalArgumentException.class,
                () -> PullWorkerOptions.newBuilder().appWorkerID(repeat("a", 64)));
        assertThrows(IllegalArgumentException.class,
                () -> PullWorkerOptions.newBuilder().stopDrainTimeout(Duration.ofSeconds(-1)));
        assertNotNull(WorkerOptions.newBuilder().build().getPull());

        final PullWorkerOptions defaults = PullWorkerOptions.newBuilder()
                .maxConcurrentTasks(0).idleStreamsPerQueue(0)
                .stopDrainTimeout(Duration.ZERO).build();
        final int processors = Runtime.getRuntime().availableProcessors();
        assertEquals(100, defaults.getMaxConcurrentTasks());
        assertEquals(1, defaults.getReservedRpcTasks());
        assertEquals(Math.min(100, Math.max(2, processors)), defaults.getMinOpenSlots());
        final PullWorkerOptions ceilingOnly = PullWorkerOptions.newBuilder().maxConcurrentTasks(64).build();
        assertEquals(Math.min(64, Math.max(2, processors)), ceilingOnly.getMinOpenSlots());
        assertEquals(1, ceilingOnly.getReservedRpcTasks());
        final PullWorkerOptions reserveThree = PullWorkerOptions.newBuilder().reservedRpcTasks(3).build();
        assertEquals(Math.min(100, Math.max(4, processors)), reserveThree.getMinOpenSlots());
        final PullWorkerOptions fixed = PullWorkerOptions.newBuilder().minOpenSlots(100).build();
        assertEquals(100, fixed.getMinOpenSlots());
        assertEquals(1, fixed.getReservedRpcTasks());
        final PullWorkerOptions single = PullWorkerOptions.newBuilder().maxConcurrentTasks(1).build();
        assertEquals(1, single.getMinOpenSlots());
        assertEquals(0, single.getReservedRpcTasks());
        assertEquals(1, PullWorkerOptions.defaultMinOpenSlots(1, 0, processors));
        assertEquals(2, PullWorkerOptions.defaultMinOpenSlots(100, 1, 1));
        assertEquals(64, PullWorkerOptions.defaultMinOpenSlots(64, 1, 128));
        assertEquals(Duration.ofSeconds(30), defaults.getStopDrainTimeout());
        final String workerID = PullWorker.generateAppWorkerID("My.Host_Name");
        assertTrue(workerID.matches("my-host-name-[a-z2-7]{8}"));
        assertNotEquals(workerID, PullWorker.generateAppWorkerID("My.Host_Name"));
        final java.util.Map<String, String> environment =
                new java.util.HashMap<String, String>();
        final AtomicInteger hostnameCalls = new AtomicInteger();
        assertEquals("host-one", PullWorker.defaultWorkerIdentity(environment, () -> {
            hostnameCalls.incrementAndGet();
            return "host-one";
        }));
        assertEquals(1, hostnameCalls.get());
        environment.put("HOSTNAME", "env-host");
        environment.put("POD_NAME", "pod-host");
        environment.put("DEX_WORKER_INSTANCE", "instance-host");
        assertEquals("instance-host", PullWorker.defaultWorkerIdentity(environment, () -> {
            hostnameCalls.incrementAndGet();
            return "host-two";
        }));
        assertEquals(1, hostnameCalls.get());
        assertEquals("worker", PullWorker.defaultWorkerIdentity(
                new java.util.HashMap<String, String>(), () -> ""));
        assertTrue(PullWorker.generateAppWorkerID("###").startsWith("worker-"));
    }

    @Test
    void maintainsExactlyOneStreamPerSlotRegardlessOfLegacyIdleSetting() throws Exception {
        for (int idleStreams : new int[] {1, 2}) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            try (RunningWorker running = new RunningWorker(pollServer, flow, 3,
                    Duration.ofSeconds(5), false, idleStreams)) {
                running.worker.waitPullRegistered(Duration.ofSeconds(5));
                final java.util.List<PollStream> busyStreams = new java.util.ArrayList<PollStream>();
                for (int taskNumber = 0; taskNumber < 3; taskNumber++) {
                    final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                    busyStreams.add(stream);
                    stream.assign(executeTask("burst-" + taskNumber, "block"));
                }
                assertEquals(3, running.awaitStableStreamCount());
                assertEquals(3, flow.executeCalls.get());
                flow.release.countDown();
                for (PollStream stream : busyStreams) {
                    assertTrue(stream.awaitFrame().hasTaskFrame());
                    assertEquals(1L, stream.closed.getCount());
                }
                assertEquals(3, running.awaitStableStreamCount());
            }
        }
    }

    @Test
    void registersReservedSlotFieldsAndRoutesStepsAndRpcsWithoutDeclines() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 3,
                Duration.ofSeconds(5), false, 20, 1)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final java.util.List<PollStream> registeredStreams = Arrays.asList(
                    pollServer.awaitQueue("PullTestFlow"), pollServer.awaitQueue("PullTestFlow"),
                    pollServer.awaitQueue("RPC_ONLY"));
            int rpcSlots = 0;
            for (PollStream stream : registeredStreams) {
                final io.superdurable.gen.PollWorkerTaskRegister registration = stream.registration;
                assertTrue(registration.getSupportsReservedSlotDispatch());
                assertEquals("", registration.getQueue());
                assertEquals("pull-java-unit", registration.getAppWorkerId());
                assertEquals(Collections.singletonList("PullTestFlow"), registration.getFlowTypesList());
                if (registration.getSlotKind() == io.superdurable.gen.PollWorkerSlotKind
                        .POLL_WORKER_SLOT_KIND_RPC_ONLY) {
                    rpcSlots++;
                    stream.assign(reservedRpcTask("rpc"));
                } else {
                    stream.assign(executeTask("step-" + stream.hashCode(), "block"));
                }
            }
            assertEquals(1, rpcSlots);
            assertEquals(3, running.awaitStableStreamCount());
            flow.release.countDown();
            for (PollStream stream : registeredStreams) {
                assertTrue(stream.awaitFrame().hasTaskFrame());
            }
            assertEquals(0L, running.worker.getPullReservedRpcDeclines());
        }
    }

    @Test
    void executesEveryTaskEvenIfServerMisroutesStepToRpcOnlySlot() throws Exception {
        final PollServer pollServer = new PollServer();
        final TestFlow flow = new TestFlow();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2,
                Duration.ofSeconds(5), false, 1, 1)) {
            final PollStream reserved = pollServer.awaitQueue("RPC_ONLY");
            // Routing belongs to the Server; a delivered task must execute without a capacity rejection.
            reserved.assign(executeTask("misrouted", "small"));
            assertTrue(reserved.awaitFrame().getTaskFrame().getExecute().hasResult());
            assertEquals(1, flow.executeCalls.get());
        }
    }

    @Test
    void usesDefaultRpcReserveAndWarnsAtOneSlot() throws Exception {
        assertEquals(1, PullWorkerOptions.newBuilder().maxConcurrentTasks(4).build().getReservedRpcTasks());
        assertEquals(0, PullWorkerOptions.newBuilder().maxConcurrentTasks(1).build().getReservedRpcTasks());
        final AtomicInteger warnings = new AtomicInteger();
        final Logger logger = Logger.getLogger(PullWorker.class.getName());
        final Handler capture = new Handler() {
            @Override
            public void publish(final LogRecord record) {
                if (record.getMessage().contains("RPCs may wait")) {
                    warnings.incrementAndGet();
                }
            }
            @Override
            public void flush() {
            }
            @Override
            public void close() {
            }
        };
        logger.addHandler(capture);
        try (RunningWorker running = new RunningWorker(new PollServer(), new TestFlow(), 1,
                Duration.ofSeconds(5), false, 1, null)) {
            running.pollServer.awaitQueue("PullTestFlow");
            running.stop();
            assertEquals(1, warnings.get());
            assertEquals(0L, running.worker.getPullReservedRpcDeclines());
        } finally {
            logger.removeHandler(capture);
        }
    }

    @Test
    void validatesReservedRpcTasks() {
        for (int reserve : new int[] {-1, 2, 3}) {
            assertThrows(IllegalArgumentException.class, () -> PullWorkerOptions.newBuilder()
                    .maxConcurrentTasks(2).reservedRpcTasks(reserve).build());
        }
    }

    @Test
    void rejectsConfiguredConcurrencyAboveServerLimitWithoutRetry() throws Exception {
        final PollServer pollServer = new PollServer();
        pollServer.maxConcurrentTasks = 1;
        pollServer.shouldAssignTaskAfterRegistered = true;
        final TestFlow flow = new TestFlow();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2)) {
            running.workerThread.join(5000L);
            assertFalse(running.workerThread.isAlive());
            final IllegalStateException failure = (IllegalStateException) running.failure.get();
            assertTrue(failure.getMessage().contains("maxConcurrentTasks 2"));
            assertTrue(failure.getMessage().contains("matching.maxConcurrentTasksCap 1"));
            final IllegalStateException waitFailure = assertThrows(IllegalStateException.class,
                    () -> running.worker.waitPullRegistered(Duration.ZERO));
            assertEquals(failure.getMessage(), waitFailure.getMessage());
            assertNotSame(waitFailure, assertThrows(IllegalStateException.class,
                    () -> running.worker.waitPullRegistered(Duration.ZERO)));
            assertFalse(running.worker.getPullRegistrationState().isReady());
            assertEquals(2, pollServer.allStreams.size());
            for (PollStream stream : pollServer.allStreams) {
                assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
                assertTrue(stream.isHalfClosed);
                assertFalse(stream.isReset);
                assertTrue(stream.frames.isEmpty());
            }
            assertEquals(0, flow.executeCalls.get());
        }
    }

    @Test
    void lowerLimitOnReconnectLogsWarningAndKeepsWorkerRunning() throws Exception {
        final AtomicInteger warnings = new AtomicInteger();
        final Logger logger = Logger.getLogger(PullWorker.class.getName());
        final Handler capture = new Handler() {
            @Override
            public void publish(final LogRecord record) {
                if (record.getMessage().contains("reported on reconnect")) {
                    warnings.incrementAndGet();
                }
            }

            @Override
            public void flush() {
            }

            @Override
            public void close() {
            }
        };
        logger.addHandler(capture);
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2, Duration.ofSeconds(5), false, 1, 0)) {
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            final PollStream second = pollServer.awaitQueue("PullTestFlow");
            pollServer.maxConcurrentTasks = 1;
            first.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            assertTrue(first.closed.await(5, TimeUnit.SECONDS));
            final PollStream reconnected = pollServer.awaitQueue("PullTestFlow");
            assertNotSame(second, reconnected);
            reconnected.assign(executeTask("after-lower-limit", "small"));
            assertTrue(reconnected.awaitFrame().getTaskFrame().getExecute().hasResult());
            assertTrue(running.workerThread.isAlive());
            assertTrue(running.worker.getPullRegistrationState().isReady());
            assertTrue(warnings.get() >= 1);
        } finally {
            logger.removeHandler(capture);
        }
    }

    @Test
    void acceptsNextTaskSentRightAfterFinalOutput() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        final int taskCount = 200;
        final AtomicInteger assigned = new AtomicInteger(1);
        pollServer.finalFrameListener = stream -> {
            final int next = assigned.getAndIncrement();
            if (next < taskCount) {
                stream.assign(executeTask("chain-" + next, "small"));
            }
        };
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("chain-0", "small"));
            for (int index = 0; index < taskCount; index++) {
                final PollWorkerTaskRequest frame = stream.awaitFrame();
                assertEquals("chain-" + index, frame.getTaskFrame().getTaskId());
                assertTrue(frame.getTaskFrame().getExecute().hasResult());
            }
            assertEquals(taskCount, flow.executeCalls.get());
            assertFalse(stream.isReset);
            assertEquals(1L, stream.closed.getCount());
        }
    }

    @Test
    void stopRacingNextTaskAfterFinalOutputDropsItWithoutReset() throws Exception {
        for (int round = 0; round < 10; round++) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            final AtomicInteger assigned = new AtomicInteger(1);
            final CountDownLatch chainRunning = new CountDownLatch(5);
            pollServer.finalFrameListener = stream -> {
                chainRunning.countDown();
                if (stream.closed.getCount() > 0) {
                    try {
                        stream.assign(executeTask("race-" + assigned.getAndIncrement(), "small"));
                    } catch (IllegalStateException alreadyClosed) {
                        // The Worker half-closed after this final output; the stream takes no more tasks.
                    }
                }
            };
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                stream.assign(executeTask("race-0", "small"));
                assertTrue(chainRunning.await(5, TimeUnit.SECONDS));
                running.stop();
                assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
                assertTrue(stream.isHalfClosed);
                assertFalse(stream.isReset);
                assertTrue(stream.hasFinalFrameAtHalfClose);
                int finalFrames = 0;
                for (PollWorkerTaskRequest frame : stream.frames) {
                    assertTrue(isFinalFrame(frame), frame.toString());
                    assertEquals("race-" + finalFrames, frame.getTaskFrame().getTaskId());
                    finalFrames++;
                }
                assertEquals(finalFrames, flow.executeCalls.get());
            }
        }
    }

    @Test
    void cancelForTaskSentRightAfterFinalOutputIsHonored() throws Exception {
        for (int round = 0; round < 20; round++) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            final String cancelledTaskID = "cancel-next-" + round;
            final java.util.concurrent.atomic.AtomicBoolean hasAssignedNext =
                    new java.util.concurrent.atomic.AtomicBoolean();
            pollServer.finalFrameListener = stream -> {
                if (hasAssignedNext.compareAndSet(false, true)) {
                    stream.assign(executeTask(cancelledTaskID, "block"));
                    stream.respond(PollWorkerTaskResponse.newBuilder().setCancelTask(
                            PollWorkerTaskCancelTask.newBuilder().setTaskId(cancelledTaskID)).build());
                }
            };
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                stream.assign(executeTask("first-" + round, "small"));
                assertTrue(stream.awaitFrame().getTaskFrame().getExecute().hasResult());
                final PollWorkerTaskRequest cancelled = stream.awaitFrame(5);
                assertEquals(cancelledTaskID, cancelled.getTaskFrame().getTaskId());
                assertEquals(Status.Code.CANCELLED.value(),
                        cancelled.getTaskFrame().getWorkerError().getGrpcStatus());
                assertFalse(stream.isReset);
            }
        }
    }

    @Test
    void oversizedTaskFrameResetsIdleAndBusySlots() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2, Duration.ofSeconds(5), true, 1, 0)) {
            final PollStream busy = pollServer.awaitQueue("PullTestFlow");
            final PollStream idle = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            busy.assign(executeTask("busy", "block"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            for (PollStream stream : Arrays.asList(idle, busy)) {
                stream.assign(executeTask("oversized", repeat("x", 33 << 20)));
                assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
                assertTrue(stream.isReset);
                assertFalse(stream.isHalfClosed);
                assertTrue(stream.frames.isEmpty());
            }
            assertEquals(1, flow.executeCalls.get());
            final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
            pollServer.awaitQueue("PullTestFlow");
            replacement.assign(executeTask("after-reset", "small"));
            assertEquals("after-reset", replacement.awaitFrame().getTaskFrame().getTaskId());
            assertTrue(running.worker.getPullRegistrationState().isReady());
            assertTrue(running.workerThread.isAlive());
        }
    }

    @Test
    void oversizedFrameBeforeRegistrationDoesNotRejectStartup() throws Exception {
        final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                Collections.<Boolean>emptyList(), true);
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1,
                Duration.ofSeconds(5), true, 1, 0)) {
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            first.assign(executeTask("oversized", repeat("x", 33 << 20)));
            assertTrue(first.closed.await(5, TimeUnit.SECONDS));
            assertTrue(first.isReset);
            assertFalse(first.isHalfClosed);
            final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
            replacement.respond(PollWorkerTaskResponse.newBuilder()
                    .setRegistered(io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            assertTrue(running.worker.getPullRegistrationState().isReady());
        }
    }

    @Test
    void stopTimeoutFlushesQueuedFinalOutputInsteadOfResetting() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(true);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1, Duration.ofSeconds(1))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("queued-final", "large"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            final Thread stopping = new Thread(() -> running.worker.stop(), "dex-java-pull-unit-flush-stop");
            stopping.start();
            flow.release.countDown();
            pollServer.releasePendingReadsAfter(Duration.ofMillis(1600));
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertTrue(result.getTaskFrame().getExecute().hasResult());
            assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
            assertTrue(stream.isHalfClosed);
            assertTrue(stream.hasFinalFrameAtHalfClose);
            assertFalse(stream.isReset);
            stopping.join(10_000L);
            assertFalse(stopping.isAlive());
        }
    }

    @Test
    void blockedHalfCloseDoesNotDelayStopDeadlineReset() throws Exception {
        final PollServer pollServer = new PollServer();
        final CountDownLatch release = new CountDownLatch(1);
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1, Duration.ofMillis(100))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            running.wrapOnlyStreamRequests(new BlockingRequests(release, true));
            assertStopResetsByDeadline(running, stream);
        } finally {
            release.countDown();
        }
    }

    @Test
    void blockedSendDoesNotDelayStopDeadlineReset() throws Exception {
        final PollServer pollServer = new PollServer();
        final CountDownLatch release = new CountDownLatch(1);
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1, Duration.ofMillis(100))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final BlockingRequests blocking = new BlockingRequests(release, false);
            running.wrapOnlyStreamRequests(blocking);
            stream.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(blocking.blocked.await(5, TimeUnit.SECONDS));
            assertStopResetsByDeadline(running, stream);
        } finally {
            release.countDown();
        }
    }

    @Test
    void reconnectRegistersWhileOldConnectionWriterStaysBlocked() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        final CountDownLatch release = new CountDownLatch(1);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream old = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final BlockingRequests blocking = new BlockingRequests(release, false);
            running.wrapOnlyStreamRequests(blocking);
            old.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(blocking.blocked.await(5, TimeUnit.SECONDS));
            old.responses.onError(Status.UNAVAILABLE.asRuntimeException());
            final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
            assertNotSame(old, replacement);
            replacement.assign(executeTask("after-blocked-writer", "small"));
            assertTrue(replacement.awaitFrame().getTaskFrame().getExecute().hasResult());
        } finally {
            release.countDown();
        }
    }

    @Test
    void dequeuedWriteOvertakenByResetIsNeverSent() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        final CountDownLatch release = new CountDownLatch(1);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream old = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final BlockingRequests blocking = new BlockingRequests(release, false);
            running.wrapOnlyStreamRequests(blocking);
            old.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(blocking.blocked.await(5, TimeUnit.SECONDS));
            running.resetOnlyStream("test reset");
            awaitCancelled(old);
            release.countDown();
            final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
            replacement.assign(executeTask("after-overtaken-write", "small"));
            assertTrue(replacement.awaitFrame().getTaskFrame().getExecute().hasResult());
            assertTrue(old.frames.isEmpty());
            assertFalse(old.isHalfClosed);
        } finally {
            release.countDown();
        }
    }

    @Test
    void resetDuringAnActualTransportWriteRecoversTheSlot() throws Exception {
        for (int round = 0; round < 5; round++) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                final PollStream old = pollServer.awaitQueue("PullTestFlow");
                running.worker.waitPullRegistered(Duration.ofSeconds(5));
                final CountDownLatch writing = new CountDownLatch(1);
                running.wrapOnlyStreamRequests(delegate -> new StreamObserver<PollWorkerTaskRequest>() {
                    @Override
                    public void onNext(final PollWorkerTaskRequest request) {
                        writing.countDown();
                        delegate.onNext(request);
                    }

                    @Override
                    public void onError(final Throwable failure) {
                        delegate.onError(failure);
                    }

                    @Override
                    public void onCompleted() {
                        delegate.onCompleted();
                    }
                });
                old.assign(executeTask("reset-during-write-" + round, "large"));
                flow.release.countDown();
                assertTrue(writing.await(5, TimeUnit.SECONDS));
                running.resetOnlyStream("reset during write");
                awaitCancelled(old);
                assertFalse(old.isHalfClosed);
                final PollStream replacement = pollServer.awaitQueue("PullTestFlow");
                replacement.assign(executeTask("after-reset-write-" + round, "small"));
                assertTrue(replacement.awaitFrame().getTaskFrame().getExecute().hasResult());
            }
        }
    }

    @Test
    void missingTaskIdResetsWithoutHandlerOrLeakedSlot() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1, Duration.ofMillis(100))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("ignored", "small").toBuilder().clearTaskId().build());
            awaitCancelled(stream);
            assertFalse(stream.isHalfClosed);
            assertTrue(stream.frames.isEmpty());
            assertEquals(0, flow.executeCalls.get());
            final long stopStarted = System.nanoTime();
            running.worker.stop();
            assertTrue(System.nanoTime() - stopStarted < TimeUnit.SECONDS.toNanos(3));
        }
    }

    private static void awaitCancelled(final PollStream stream) throws InterruptedException {
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (!stream.readControl.isCancelled() && System.nanoTime() < deadline) {
            Thread.sleep(10L);
        }
        assertTrue(stream.readControl.isCancelled());
    }

    private static void assertStopResetsByDeadline(final RunningWorker running, final PollStream stream)
            throws Exception {
        final Thread stopping = new Thread(() -> running.worker.stop(), "dex-java-pull-unit-blocked-stop");
        final long started = System.nanoTime();
        stopping.start();
        stopping.join(3000L);
        assertFalse(stopping.isAlive());
        assertTrue(System.nanoTime() - started < TimeUnit.SECONDS.toNanos(3));
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (!stream.readControl.isCancelled() && System.nanoTime() < deadline) {
            Thread.sleep(10L);
        }
        assertTrue(stream.readControl.isCancelled());
        assertFalse(stream.isHalfClosed);
    }

    @Test
    void malformedTaskDeadlineResetsWithoutHandlerOrLeakedSlot() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1, Duration.ofMillis(100))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("malformed-deadline", "small").toBuilder()
                    .setDeadline(Timestamp.newBuilder().setSeconds(Long.MAX_VALUE)).build());
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (!stream.readControl.isCancelled() && System.nanoTime() < deadline) {
                Thread.sleep(10L);
            }
            assertTrue(stream.readControl.isCancelled());
            assertFalse(stream.isHalfClosed);
            assertTrue(stream.frames.isEmpty());
            final PollStream reconnected = pollServer.awaitQueue("PullTestFlow");
            reconnected.assign(executeTask("after-malformed", "small"));
            assertTrue(reconnected.awaitFrame().getTaskFrame().getExecute().hasResult());
            assertEquals(1, flow.executeCalls.get());
            final long stopStarted = System.nanoTime();
            running.worker.stop();
            assertTrue(System.nanoTime() - stopStarted < TimeUnit.SECONDS.toNanos(3));
        }
    }

    private static final class BlockingRequests
            implements java.util.function.UnaryOperator<StreamObserver<PollWorkerTaskRequest>> {
        private final CountDownLatch release;
        private final boolean shouldBlockHalfClose;
        private final CountDownLatch blocked = new CountDownLatch(1);

        private BlockingRequests(final CountDownLatch release, final boolean shouldBlockHalfClose) {
            this.release = release;
            this.shouldBlockHalfClose = shouldBlockHalfClose;
        }

        @Override
        public StreamObserver<PollWorkerTaskRequest> apply(final StreamObserver<PollWorkerTaskRequest> delegate) {
            return new StreamObserver<PollWorkerTaskRequest>() {
                @Override
                public void onNext(final PollWorkerTaskRequest request) {
                    if (!shouldBlockHalfClose) {
                        awaitRelease();
                    }
                    delegate.onNext(request);
                }

                @Override
                public void onError(final Throwable failure) {
                    delegate.onError(failure);
                }

                @Override
                public void onCompleted() {
                    if (shouldBlockHalfClose) {
                        awaitRelease();
                    }
                    delegate.onCompleted();
                }
            };
        }

        private void awaitRelease() {
            blocked.countDown();
            try {
                release.await();
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
    }

    @Test
    void reconnectGivesUnconfirmedFinalOutputTheFlushGrace() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(true);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1, Duration.ofSeconds(1))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("reconnect-queued-final", "large"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            stream.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            flow.release.countDown();
            pollServer.releasePendingReadsAfter(Duration.ofMillis(1600));
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertTrue(result.getTaskFrame().getExecute().hasResult());
            assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
            assertTrue(stream.isHalfClosed);
            assertTrue(stream.hasFinalFrameAtHalfClose);
            assertFalse(stream.isReset);
        }
    }

    @Test
    void pollStreamsAcceptOnlyIdentityEncoding() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            pollServer.awaitQueue("PullTestFlow");
            assertFalse(pollServer.acceptEncodings.isEmpty());
            for (String acceptEncoding : pollServer.acceptEncodings) {
                assertFalse(acceptEncoding.contains("gzip"), acceptEncoding);
            }
        }
    }

    @Test
    void stopResetsHalfClosedIdleStreamWithoutServerEofByTheDeadline() throws Exception {
        final PollServer pollServer = new PollServer(Duration.ofSeconds(60));
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1, Duration.ofMillis(300))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            running.worker.waitPullRegistered(Duration.ofSeconds(5));
            final long started = System.nanoTime();
            running.worker.stop();
            assertTrue(System.nanoTime() - started < TimeUnit.SECONDS.toNanos(3));
            assertTrue(stream.isHalfClosed);
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            while (!stream.readControl.isCancelled() && System.nanoTime() < deadline) {
                Thread.sleep(10L);
            }
            assertTrue(stream.readControl.isCancelled());
        }
    }

    private static PollWorkerTask reservedRpcTask(final String taskID) {
        final ValueMapper mapper = new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper());
        return PollWorkerTask.newBuilder().setTaskId(taskID)
                .setRpc(io.superdurable.gen.InvokeWorkerRPCRequest.newBuilder()
                        .setFlowType("PullTestFlow").setRpcName("getResult")
                        .setContext(io.superdurable.gen.Context.newBuilder().setFlowId("test-flow"))
                        .setInput(mapper.encode("block"))).build();
    }

    @Test
    void sendsKeepaliveDuringRunningRpcWithoutChangingResult() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(reservedRpcTask("busy-ping-rpc"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            stream.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(stream.awaitFrame().hasPong());
            assertTrue(stream.awaitFrame(25).hasPong());
            flow.release.countDown();
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertEquals("busy-ping-rpc", result.getTaskFrame().getTaskId());
            assertTrue(result.getTaskFrame().getRpc().hasOutput());
            assertEquals(new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper()).encode("block"),
                    result.getTaskFrame().getRpc().getOutput());
            assertFalse(result.getTaskFrame().hasWorkerError());
        }
    }

    @Test
    void reopenedStreamAnswersPingAfterTaskEndsOnClosedStream() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                Collections.<Boolean>emptyList(), true);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            first.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                    io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
            first.assign(reservedRpcTask("closed-busy-rpc"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            first.responses.onError(Status.UNAVAILABLE.asRuntimeException());
            flow.release.countDown();
            final PollStream reopened = pollServer.awaitQueue("PullTestFlow");
            reopened.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                    io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
            reopened.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(reopened.awaitFrame().hasPong());
        }
    }

    @Test
    void drainsLargeFinalFrameBeforeReconnectHalfClose() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            first.assign(executeTask("first", "large"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            first.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            assertEquals(1L, first.closed.getCount());
            flow.release.countDown();
            final PollWorkerTaskRequest result = first.awaitFrame();
            assertTrue(result.getTaskFrame().getExecute().hasResult());
            assertTrue(result.getSerializedSize() > 3_000_000);
            assertTrue(first.closed.await(5, TimeUnit.SECONDS));
            final PollStream second = pollServer.awaitQueue("PullTestFlow");
            second.assign(executeTask("next", "small"));
            assertEquals("next", second.awaitFrame().getTaskFrame().getTaskId());
            assertEquals(2, flow.executeCalls.get());
        }
    }

    @Test
    void cancellationAndMappedFailureUseWorkerErrorStatus() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 2)) {
            final PollStream first = pollServer.awaitQueue("PullTestFlow");
            first.assign(executeTask("cancel", "block"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            first.respond(PollWorkerTaskResponse.newBuilder()
                    .setCancelTask(PollWorkerTaskCancelTask.newBuilder().setTaskId("cancel"))
                    .build());
            final PollWorkerTaskRequest canceled = first.awaitFrame();
            assertEquals(Status.Code.CANCELLED.value(),
                    canceled.getTaskFrame().getWorkerError().getGrpcStatus());

            final PollStream second = pollServer.awaitQueue("PullTestFlow");
            second.assign(executeTask("failure", "failure"));
            final PollWorkerTaskRequest failed = second.awaitFrame();
            assertEquals(Status.Code.INVALID_ARGUMENT.value(),
                    failed.getTaskFrame().getWorkerError().getGrpcStatus());
            assertTrue(failed.getTaskFrame().getWorkerError().getErrorType()
                    .contains("IllegalArgumentException"));
            assertTrue(failed.getTaskFrame().getWorkerError().getStackTrace()
                    .contains("application failure"));
            running.stop();
        }
    }

    @Test
    void cancellationInterruptsHandlerAndRejectsLateOutput() throws Exception {
        for (boolean isWaitFor : new boolean[] {false, true}) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                try {
                    final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                    stream.assign(retainedOutputTask("cancel-retained", "retain-block-failure", isWaitFor));
                    final Context retained = flow.retainedContexts.poll(5, TimeUnit.SECONDS);
                    assertNotNull(retained);
                    stream.respond(PollWorkerTaskResponse.newBuilder().setCancelTask(
                            PollWorkerTaskCancelTask.newBuilder().setTaskId("cancel-retained")).build());
                    assertTrue(flow.cancellationObserved.await(5, TimeUnit.SECONDS));
                    assertTrue(flow.contextReportedCancellation.get());
                    assertRejectedOutput(flow, retained);
                    flow.release.countDown();
                    assertEquals(Status.Code.CANCELLED.value(),
                            stream.awaitFrame().getTaskFrame().getWorkerError().getGrpcStatus());
                    assertRejectedOutput(flow, retained);
                } finally {
                    flow.release.countDown();
                }
            }
        }
    }

    @Test
    void cooperativeCancellationSendsExactlyOneFinalResult() throws Exception {
        for (boolean isWaitFor : new boolean[] {false, true}) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer();
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                try {
                    final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                    stream.assign(retainedOutputTask("cooperative-cancel", "retain-block", isWaitFor));
                    assertNotNull(flow.retainedContexts.poll(5, TimeUnit.SECONDS));
                    stream.respond(PollWorkerTaskResponse.newBuilder().setCancelTask(
                            PollWorkerTaskCancelTask.newBuilder().setTaskId("cooperative-cancel")).build());
                    assertTrue(flow.cancellationObserved.await(5, TimeUnit.SECONDS));
                    assertTrue(flow.contextReportedCancellation.get());
                    flow.release.countDown();
                    final io.superdurable.gen.PollWorkerTaskFrame result = stream.awaitFrame().getTaskFrame();
                    assertEquals("cooperative-cancel", result.getTaskId());
                    assertTrue(isWaitFor ? result.getWaitFor().hasResult() : result.getExecute().hasResult());
                    assertFalse(result.hasWorkerError());
                    running.stop();
                    assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
                    assertTrue(stream.frames.isEmpty());
                } finally {
                    flow.release.countDown();
                }
            }
        }
    }

    @Test
    void rejectsLateOutputAfterCompletion() throws Exception {
        for (boolean isWaitFor : new boolean[] {false, true}) {
            final TestFlow flow = new TestFlow();
            try (RunningWorker running = new RunningWorker(new PollServer(), flow, 1)) {
                final PollStream stream = running.pollServer.awaitQueue("PullTestFlow");
                stream.assign(retainedOutputTask("completed", "retain", isWaitFor));
                final Context retained = flow.retainedContexts.poll(5, TimeUnit.SECONDS);
                assertNotNull(retained);
                final PollWorkerTaskRequest result = stream.awaitFrame();
                assertEquals("completed", result.getTaskFrame().getTaskId());
                assertTrue(isWaitFor ? result.getTaskFrame().getWaitFor().hasResult()
                        : result.getTaskFrame().getExecute().hasResult());
                assertRejectedOutput(flow, retained);
            }
        }
    }

    @Test
    void rejectsLateOutputAfterStreamReuse() throws Exception {
        for (boolean isWaitFor : new boolean[] {false, true}) {
            final TestFlow flow = new TestFlow();
            final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                    Collections.<Boolean>emptyList(), true);
            try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
                try {
                    final PollStream stream = pollServer.awaitQueue("PullTestFlow");
                    stream.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                            io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
                    stream.assign(retainedOutputTask("reused", "retain", isWaitFor));
                    final Context retained = flow.retainedContexts.poll(5, TimeUnit.SECONDS);
                    assertNotNull(retained);
                    assertEquals("reused", stream.awaitFrame().getTaskFrame().getTaskId());
                    stream.assign(retainedOutputTask("reused", "retain-block-progress", isWaitFor));
                    assertNotNull(flow.retainedContexts.poll(5, TimeUnit.SECONDS));
                    assertRejectedOutput(flow, retained);
                    flow.release.countDown();
                    final io.superdurable.gen.PollWorkerTaskFrame heartbeat = stream.awaitFrame().getTaskFrame();
                    assertEquals("reused", heartbeat.getTaskId());
                    assertEquals("new checkpoint", isWaitFor
                            ? heartbeat.getWaitFor().getHeartbeat().getValue().getStringValue()
                            : heartbeat.getExecute().getHeartbeat().getValue().getStringValue());
                    final io.superdurable.gen.PollWorkerTaskFrame write = stream.awaitFrame().getTaskFrame();
                    assertEquals("reused", write.getTaskId());
                    assertEquals("new delta", isWaitFor
                            ? write.getWaitFor().getStreamWrite().getValue().getStringValue()
                            : write.getExecute().getStreamWrite().getValue().getStringValue());
                    final PollWorkerTaskRequest result = stream.awaitFrame();
                    assertTrue(isWaitFor ? result.getTaskFrame().getWaitFor().hasResult()
                            : result.getTaskFrame().getExecute().hasResult());
                } finally {
                    flow.release.countDown();
                }
            }
        }
    }

    private static PollWorkerTask retainedOutputTask(final String taskID, final String input,
            final boolean isWaitFor) {
        final PollWorkerTask task = executeTask(taskID, input);
        if (!isWaitFor) {
            return task;
        }
        return task.toBuilder().clearExecute().setWaitFor(InvokeWaitForMethodRequest.newBuilder()
                .setFlowType(task.getExecute().getFlowType()).setStepType(task.getExecute().getStepType())
                .setContext(task.getExecute().getContext()).setStepInput(task.getExecute().getStepInput()))
                .build();
    }

    private static void assertRejectedOutput(final TestFlow flow, final Context retained) {
        assertThrows(StatusRuntimeException.class, () -> retained.recordHeartbeat("late checkpoint"));
        assertThrows(StatusRuntimeException.class, () -> flow.progress.write(retained, "late delta"));
    }

    @Test
    void reusesStreamAfterFinalResult() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(null, false, Duration.ZERO,
                Collections.<Boolean>emptyList(), true);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.respond(PollWorkerTaskResponse.newBuilder().setRegistered(
                    io.superdurable.gen.PollWorkerTaskRegistered.getDefaultInstance()).build());
            stream.assign(executeTask("one", "one"));
            assertEquals("one", stream.awaitFrame().getTaskFrame().getTaskId());
            stream.assign(executeTask("two", "two"));
            final PollWorkerTaskRequest second = stream.awaitFrame();
            assertTrue(second.hasTaskFrame());
            assertEquals("two", second.getTaskFrame().getTaskId());
            assertEquals(2, flow.executeCalls.get());
        }
    }

    @Test
    void reservedSlotsRejectUnknownNamesRegardlessOfLegacyCapabilityOnReconnect() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(Boolean.FALSE, Boolean.TRUE, Boolean.FALSE);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream legacy = pollServer.awaitQueue("PullTestFlow");
            legacy.respond(PollWorkerTaskResponse.newBuilder()
                    .setPing(io.superdurable.gen.PollWorkerTaskPing.getDefaultInstance()).build());
            assertTrue(legacy.awaitFrame().hasPong());

            assertUnknownTaskRejected(legacy, unknownStepTask("legacy-step"),
                    PollWorkerTaskRejectReason.POLL_WORKER_TASK_REJECT_REASON_UNKNOWN_STEP);
            legacy.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            assertTrue(legacy.closed.await(5, TimeUnit.SECONDS));
            final PollStream capable = pollServer.awaitQueue("PullTestFlow");
            assertUnknownTaskRejected(capable, unknownStepTask("capable-step"),
                    io.superdurable.gen.PollWorkerTaskRejectReason
                            .POLL_WORKER_TASK_REJECT_REASON_UNKNOWN_STEP);
            assertUnknownTaskRejected(capable, unknownRPCTask("capable-rpc"),
                    io.superdurable.gen.PollWorkerTaskRejectReason
                            .POLL_WORKER_TASK_REJECT_REASON_UNKNOWN_RPC);

            capable.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            final PollStream reconnected = pollServer.awaitQueue("PullTestFlow");
            assertUnknownTaskRejected(reconnected, unknownRPCTask("reconnected-rpc"),
                    PollWorkerTaskRejectReason.POLL_WORKER_TASK_REJECT_REASON_UNKNOWN_RPC);
        }
    }

    @Test
    void streamsHeartbeatAndWriteBeforeFinalResult() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("progress", "progress"));
            assertTrue(stream.awaitFrame().getTaskFrame().getExecute().hasHeartbeat());
            assertTrue(stream.awaitFrame().getTaskFrame().getExecute().hasStreamWrite());
            assertTrue(stream.awaitFrame().getTaskFrame().getExecute().hasResult());
        }
    }

    @Test
    void preservesRetryAfterAndFailureDetails() throws Exception {
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("retry", "retry"));
            final io.superdurable.gen.WorkerErrorResponse error =
                    stream.awaitFrame().getTaskFrame().getWorkerError();
            assertEquals(Status.Code.INVALID_ARGUMENT.value(), error.getGrpcStatus());
            assertEquals("retry failure", error.getDetail());
            assertEquals(7, error.getRetryAfterSeconds());
            assertTrue(error.getErrorType().contains("IllegalArgumentException"));
            assertTrue(error.getStackTrace().contains("retry failure"));
        }
    }

    @Test
    void stopDrainsLargeResultWhenCloseFollowsCompletion() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(true);
        try (RunningWorker running = new RunningWorker(
                pollServer, flow, 1, Duration.ofSeconds(8))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("drain", "large"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            final AtomicReference<Throwable> stopFailure = new AtomicReference<Throwable>();
            final Thread stopping = new Thread(() -> {
                try {
                    running.stop();
                } catch (Throwable failure) {
                    stopFailure.set(failure);
                }
            }, "dex-java-pull-unit-stop");
            stopping.start();
            assertTrue(stopping.isAlive());
            pollServer.releasePendingReadsAfter(Duration.ofSeconds(3));
            flow.release.countDown();
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertTrue(result.getTaskFrame().getExecute().hasResult());
            assertTrue(result.getSerializedSize() > 3_000_000);
            assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
            stopping.join(10_000L);
            assertFalse(stopping.isAlive());
            assertEquals(null, stopFailure.get());
            assertEquals(1, flow.executeCalls.get());
        }
    }

    @Test
    void busyReconnectPreservesLargeResultWithSlowReader() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(true);
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("reconnect-slow", "large"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            stream.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            pollServer.releasePendingReadsAfter(Duration.ofSeconds(3));
            flow.release.countDown();
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertTrue(result.getTaskFrame().getExecute().hasResult());
            assertTrue(result.getSerializedSize() > 3_000_000);
            assertTrue(stream.closed.await(8, TimeUnit.SECONDS));
            assertEquals(1, flow.executeCalls.get());
        }
    }

    @Test
    void reconnectRetiresSurplusStreamsAfterDelayedEof() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer(Duration.ofSeconds(1));
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final java.util.List<Integer> streamCounts = new java.util.ArrayList<Integer>();
            for (int round = 0; round < 6; round++) {
                final Cycle cycle = new Cycle();
                flow.cycles.add(cycle);
                final PollStream busy = pollServer.awaitQueue("PullTestFlow");
                busy.assign(executeTask("reconnect-" + round, "cycle"));
                assertTrue(cycle.entered.await(5, TimeUnit.SECONDS));
                final java.util.List<PollStream> draining = pollServer.reconnectAll(busy);
                cycle.release.countDown();
                assertTrue(busy.awaitFrame().hasTaskFrame());
                for (PollStream stream : draining) {
                    assertTrue(stream.serverEof.await(5, TimeUnit.SECONDS));
                }
                streamCounts.add(running.awaitStableStreamCount());
                assertEquals(1, running.idleStreamCount("PullTestFlow"));
                assertEquals(0, running.idleStreamCount("pull-java-unit"));
            }
            assertEquals(6, flow.executeCalls.get());
            assertTrue(java.util.Collections.max(streamCounts) <= 4, "stream counts: " + streamCounts);
            assertEquals(1, streamCounts.get(streamCounts.size() - 1));
        }
    }

    @Test
    void deadlineCancelsHandlerWithDeadlineExceeded() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            final Instant deadline = Instant.now().plusMillis(100);
            stream.assign(executeTask("deadline", "block").toBuilder()
                    .setDeadline(Timestamp.newBuilder().setSeconds(deadline.getEpochSecond())
                            .setNanos(deadline.getNano())).build());
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertEquals(Status.Code.DEADLINE_EXCEEDED.value(),
                    result.getTaskFrame().getWorkerError().getGrpcStatus());
        }
    }

    @Test
    void expiredDeadlineNeverInvokesHandler() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(pollServer, flow, 1)) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("expired", "block").toBuilder()
                    .setDeadline(Timestamp.newBuilder().setSeconds(1)).build());
            final PollWorkerTaskRequest result = stream.awaitFrame();
            assertEquals(Status.Code.DEADLINE_EXCEEDED.value(),
                    result.getTaskFrame().getWorkerError().getGrpcStatus());
            assertEquals(0, flow.executeCalls.get());
        }
    }

    @Test
    void forcedStopInterruptsAndWaitsForHandler() throws Exception {
        final TestFlow flow = new TestFlow();
        final PollServer pollServer = new PollServer();
        try (RunningWorker running = new RunningWorker(
                pollServer, flow, 1, Duration.ofMillis(100))) {
            final PollStream stream = pollServer.awaitQueue("PullTestFlow");
            stream.assign(executeTask("forced", "block"));
            assertTrue(flow.entered.await(5, TimeUnit.SECONDS));
            running.stop();
            assertEquals(1, flow.executeCalls.get());
            assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
            assertTrue(stream.isReset);
            assertFalse(stream.isHalfClosed);
        }
    }

    @Test
    void unsupportedServerLogsOnceAndKeepsWorkerRunning() throws Exception {
        final PollServer pollServer = new PollServer(Status.UNIMPLEMENTED);
        final AtomicInteger unsupportedLogs = new AtomicInteger();
        final CountDownLatch unsupportedLogged = new CountDownLatch(1);
        final Logger logger = Logger.getLogger(PullWorker.class.getName());
        final Handler capture = new Handler() {
            @Override
            public void publish(final LogRecord record) {
                if (record.getMessage().contains("unsupported by this Dex server")) {
                    unsupportedLogs.incrementAndGet();
                    unsupportedLogged.countDown();
                }
            }

            @Override
            public void flush() {
            }

            @Override
            public void close() {
            }
        };
        logger.addHandler(capture);
        try (RunningWorker running = new RunningWorker(pollServer, new TestFlow(), 1)) {
            assertTrue(pollServer.registrationAttempts.await(5, TimeUnit.SECONDS));
            assertTrue(unsupportedLogged.await(5, TimeUnit.SECONDS));
            assertEquals(1, unsupportedLogs.get());
            running.stop();
        } finally {
            logger.removeHandler(capture);
        }
    }

    @Test
    void preservesPullTargetInSubFlowOverride() throws Throwable {
        final Registry registry = new Registry(Arrays.<Flow<?>>asList(
                new ParentFlow(), new ChildFlow()));
        final ManagedChannel channel = ManagedChannelBuilder.forTarget("127.0.0.1:1")
                .usePlaintext().build();
        try {
            final ValueMapper mapper = new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper());
            final WorkerDispatcher dispatcher = new WorkerDispatcher(registry, mapper,
                    new ValueHydrator(FlowServiceGrpc.newBlockingStub(channel),
                            new EmptyBlobCache()),
                    new NegotiatedServerProtocol());
            final io.superdurable.gen.InvokeWaitForMethodResponse response =
                    dispatcher.invokeWaitFor(InvokeWaitForMethodRequest.newBuilder()
                            .setFlowType("ParentFlow")
                            .setStepType("ParentStep")
                            .setContext(io.superdurable.gen.Context.newBuilder().setFlowId("parent"))
                            .setStepInput(mapper.encode("input"))
                            .build(), new StepOutputEmitter() {
                                @Override
                                public void emitHeartbeat(final io.superdurable.gen.StepMethodHeartbeat heartbeat) {
                                }

                                @Override
                                public void emitStreamWrite(final io.superdurable.gen.StepStreamWrite streamWrite) {
                                }
                            });
            final io.superdurable.gen.FlowConfig subFlowConfig = response.getWaitingCondition()
                    .getSubFlowConditions(0).getOptions().getFlowConfigOverride();
            assertTrue(subFlowConfig.getWorkerTarget().getIsPullMode());
            assertTrue(subFlowConfig.hasHistoryWindowEvents());
            assertEquals(2500, subFlowConfig.getHistoryWindowEvents());
            assertFalse(subFlowConfig.hasDeleteExpiredHistoryObjects());
            assertTrue(subFlowConfig.hasOffloadHistory());
            assertFalse(subFlowConfig.getOffloadHistory());
        } finally {
            channel.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
        }
    }

    private static final class ParentFlow implements Flow<String> {
        @Override
        public StepList<String> getSteps() {
            return StepList.startStep(new ParentStep());
        }
    }

    private static final class ParentStep implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(final Context context, final String input) {
            @SuppressWarnings("deprecation")
            final FlowConfig childConfig = FlowConfig.newBuilder()
                    .historyWindowEvents(2500).deleteExpiredHistoryObjects(false)
                    .offloadHistory(false).build();
            return Wait.until(SubFlow.run(ChildFlow.class, input,
                    SubFlowOptions.newBuilder()
                            .configOverride(childConfig)
                            .build()));
        }

        @Override
        public StepDecision execute(final Context context, final String input) {
            return StepDecision.gracefulComplete(input);
        }
    }

    private static final class ChildFlow implements Flow<String> {
        @Override
        public StepList<String> getSteps() {
            return StepList.startStep(new ChildStep());
        }
    }

    private static final class ChildStep implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String input) {
            return StepDecision.gracefulComplete(input);
        }
    }

    private static PollWorkerTask executeTask(final String taskID, final String input) {
        final ValueMapper mapper = new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper());
        return PollWorkerTask.newBuilder().setTaskId(taskID)
                .setExecute(InvokeExecuteMethodRequest.newBuilder()
                        .setFlowType("PullTestFlow")
                        .setStepType("TestStep")
                        .setContext(io.superdurable.gen.Context.newBuilder().setFlowId("test-flow"))
                        .setStepInput(mapper.encode(input)))
                .build();
    }

    private static PollWorkerTask unknownStepTask(final String taskID) {
        final ValueMapper mapper = new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper());
        return PollWorkerTask.newBuilder().setTaskId(taskID)
                .setWaitFor(InvokeWaitForMethodRequest.newBuilder()
                        .setFlowType("PullTestFlow").setStepType("MissingStep")
                        .setContext(io.superdurable.gen.Context.newBuilder().setFlowId("test-flow"))
                        .setStepInput(mapper.encode("unknown")))
                .build();
    }

    private static PollWorkerTask unknownRPCTask(final String taskID) {
        final ValueMapper mapper = new ValueMapper(new com.fasterxml.jackson.databind.ObjectMapper());
        return PollWorkerTask.newBuilder().setTaskId(taskID)
                .setRpc(io.superdurable.gen.InvokeWorkerRPCRequest.newBuilder()
                        .setFlowType("PullTestFlow").setRpcName("MissingRPC")
                        .setContext(io.superdurable.gen.Context.newBuilder().setFlowId("test-flow"))
                        .setInput(mapper.encode("unknown")))
                .build();
    }

    private static void assertUnknownTaskRejected(final PollStream stream, final PollWorkerTask task,
            final io.superdurable.gen.PollWorkerTaskRejectReason reason)
            throws InterruptedException {
        stream.assign(task);
        final PollWorkerTaskRequest frame = stream.awaitFrame();
        assertTrue(frame.hasReject());
        assertEquals(task.getTaskId(), frame.getReject().getTaskId());
        assertEquals(reason, frame.getReject().getReason());
    }

    private static String repeat(final String value, final int count) {
        final StringBuilder result = new StringBuilder();
        for (int index = 0; index < count; index++) {
            result.append(value);
        }
        return result.toString();
    }

    public static class TestFlow implements Flow<String> {
        private final Stream<String> progress = Stream.define("progress", String.class, 1_048_576);
        private final CountDownLatch entered = new CountDownLatch(1);
        private final CountDownLatch release = new CountDownLatch(1);
        private final AtomicInteger executeCalls = new AtomicInteger();
        private final BlockingQueue<Context> retainedContexts = new LinkedBlockingQueue<Context>();
        private final CountDownLatch cancellationObserved = new CountDownLatch(1);
        private final AtomicReference<Boolean> contextReportedCancellation =
                new AtomicReference<Boolean>(Boolean.FALSE);
        private final BlockingQueue<Cycle> cycles = new LinkedBlockingQueue<Cycle>();

        @Override
        public StepList<String> getSteps() {
            return StepList.startStep(new TestStep(this));
        }

        @Override
        public PersistenceSchema getPersistenceSchema() {
            return PersistenceSchema.of(progress);
        }

        @RPC
        public RPCResult<String> getResult(final Context context, final String input) {
            entered.countDown();
            try {
                release.await();
            } catch (InterruptedException canceled) {
                Thread.currentThread().interrupt();
                throw new IllegalStateException("handler canceled", canceled);
            }
            return RPCResult.of(input);
        }

        @Override
        public String getFlowType() {
            return "PullTestFlow";
        }
    }

    private static final class Cycle {
        private final CountDownLatch entered = new CountDownLatch(1);
        private final CountDownLatch release = new CountDownLatch(1);
    }

    private static final class TestStep implements Step<String> {
        private final TestFlow flow;

        private TestStep(final TestFlow flow) {
            this.flow = flow;
        }

        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public Wait waitFor(final Context context, final String input) {
            retainOutputContext(context, input);
            return Wait.skipImmediately();
        }

        @Override
        public StepDecision execute(final Context context, final String input) {
            flow.executeCalls.incrementAndGet();
            retainOutputContext(context, input);
            if ("failure".equals(input)) {
                throw new IllegalArgumentException("application failure");
            }
            if ("retry".equals(input)) {
                throw RetryAfterException.after(Duration.ofSeconds(7),
                        new IllegalArgumentException("retry failure"));
            }
            if ("progress".equals(input)) {
                context.recordHeartbeat("checkpoint");
                flow.progress.write(context, "delta");
            }
            if ("large".equals(input) || "block".equals(input)) {
                flow.entered.countDown();
                try {
                    flow.release.await();
                } catch (InterruptedException canceled) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("handler canceled", canceled);
                }
            }
            if ("cycle".equals(input)) {
                try {
                    final Cycle cycle = flow.cycles.poll(5, TimeUnit.SECONDS);
                    if (cycle == null) {
                        throw new IllegalStateException("missing reconnect cycle");
                    }
                    cycle.entered.countDown();
                    cycle.release.await();
                } catch (InterruptedException canceled) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException("handler canceled", canceled);
                }
            }
            return StepDecision.gracefulComplete("large".equals(input)
                    ? repeat("x", 3_100_000) : input);
        }

        private void retainOutputContext(final Context context, final String input) {
            if (!input.startsWith("retain")) {
                return;
            }
            flow.retainedContexts.add(context);
            if (input.startsWith("retain-block")) {
                try {
                    flow.release.await();
                } catch (InterruptedException canceled) {
                    flow.contextReportedCancellation.set(context.isCancellationRequested());
                    flow.cancellationObserved.countDown();
                    try {
                        flow.release.await();
                    } catch (InterruptedException interruptedAgain) {
                        Thread.currentThread().interrupt();
                        throw new IllegalStateException("handler interrupted again", interruptedAgain);
                    }
                    Thread.currentThread().interrupt();
                }
            }
            if ("retain-block-failure".equals(input)) {
                throw new IllegalStateException("handler cancelled");
            }
            if ("retain-block-progress".equals(input)) {
                context.recordHeartbeat("new checkpoint");
                flow.progress.write(context, "new delta");
            }
        }
    }

    private static final class PollServer extends WorkerTaskServiceGrpc.WorkerTaskServiceImplBase {
        private final BlockingQueue<PollStream> registrations = new LinkedBlockingQueue<PollStream>();
        private final CountDownLatch registrationAttempts = new CountDownLatch(1);
        private final AtomicReference<Throwable> workerFailure = new AtomicReference<Throwable>();
        private final Status rejection;
        private final boolean shouldDelayFlowRegistration;
        private final boolean isReaderPaused;
        private final Duration closeResponseDelay;
        private final java.util.List<Boolean> unknownNameRejectionCapabilities;
        private final AtomicInteger registrationCount = new AtomicInteger();
        private volatile int maxConcurrentTasks;
        private boolean shouldDelayRpcRegistration;
        private volatile boolean shouldAssignTaskAfterRegistered;
        private volatile String registeredTaskQueueEcho;
        private final java.util.Set<String> acceptEncodings =
                java.util.concurrent.ConcurrentHashMap.newKeySet();
        private volatile java.util.function.Consumer<PollStream> finalFrameListener;
        private final java.util.List<PollStream> allStreams =
                new java.util.concurrent.CopyOnWriteArrayList<PollStream>();
        private final ScheduledExecutorService readScheduler =
                Executors.newSingleThreadScheduledExecutor(runnable -> {
                    final Thread thread = new Thread(runnable, "dex-java-pull-test-reader");
                    thread.setDaemon(true);
                    return thread;
                });

        private PollServer() {
            this(null, false, Duration.ZERO, Collections.<Boolean>emptyList());
        }

        private PollServer(final Status rejection) {
            this(rejection, false, Duration.ZERO, Collections.<Boolean>emptyList());
        }

        private PollServer(final boolean isReaderPaused) {
            this(null, isReaderPaused, Duration.ZERO, Collections.<Boolean>emptyList());
        }

        private PollServer(final Duration closeResponseDelay) {
            this(null, false, closeResponseDelay, Collections.<Boolean>emptyList());
        }

        private PollServer(final Boolean firstCapability, final Boolean... remainingCapabilities) {
            this(null, false, Duration.ZERO,
                    unknownNameRejectionCapabilities(firstCapability, remainingCapabilities));
        }

        private PollServer(final Status rejection, final boolean isReaderPaused,
                final Duration closeResponseDelay,
                final java.util.List<Boolean> unknownNameRejectionCapabilities) {
            this(rejection, isReaderPaused, closeResponseDelay, unknownNameRejectionCapabilities, false);
        }

        private PollServer(final Status rejection, final boolean isReaderPaused,
                final Duration closeResponseDelay,
                final java.util.List<Boolean> unknownNameRejectionCapabilities,
                final boolean shouldDelayFlowRegistration) {
            this.rejection = rejection;
            this.shouldDelayFlowRegistration = shouldDelayFlowRegistration;
            this.isReaderPaused = isReaderPaused;
            this.closeResponseDelay = closeResponseDelay;
            this.unknownNameRejectionCapabilities = unknownNameRejectionCapabilities;
        }

        private static java.util.List<Boolean> unknownNameRejectionCapabilities(
                final Boolean firstCapability, final Boolean... remainingCapabilities) {
            final java.util.List<Boolean> capabilities = new java.util.ArrayList<Boolean>();
            capabilities.add(firstCapability);
            capabilities.addAll(Arrays.asList(remainingCapabilities));
            return capabilities;
        }

        @Override
        public StreamObserver<PollWorkerTaskRequest> pollWorkerTask(
                final StreamObserver<PollWorkerTaskResponse> responses) {
            final PollStream stream = new PollStream(responses);
            final ServerCallStreamObserver<PollWorkerTaskResponse> readControl =
                    (ServerCallStreamObserver<PollWorkerTaskResponse>) responses;
            stream.readControl = readControl;
            allStreams.add(stream);
            if (isReaderPaused) {
                readControl.disableAutoRequest();
                readControl.request(1);
            }
            return new StreamObserver<PollWorkerTaskRequest>() {
                @Override
                public void onNext(final PollWorkerTaskRequest request) {
                    if (request.hasRegister()) {
                        if (rejection != null) {
                            registrationAttempts.countDown();
                            responses.onError(rejection.asRuntimeException());
                            return;
                        }
                        stream.registration = request.getRegister();
                        stream.queue = stream.registration.getSlotKind() == io.superdurable.gen.PollWorkerSlotKind
                                .POLL_WORKER_SLOT_KIND_RPC_ONLY ? "RPC_ONLY" : "PullTestFlow";
                        final boolean supportsUnknownNameRejection;
                        if ("PullTestFlow".equals(stream.queue)) {
                            final int registrationIndex = registrationCount.getAndIncrement();
                            supportsUnknownNameRejection = registrationIndex
                                    < unknownNameRejectionCapabilities.size()
                                    && unknownNameRejectionCapabilities.get(registrationIndex);
                        } else {
                            supportsUnknownNameRejection = false;
                        }
                        if (!(shouldDelayFlowRegistration && "PullTestFlow".equals(stream.queue))
                                && !(shouldDelayRpcRegistration && "RPC_ONLY".equals(stream.queue))) {
                            stream.respond(PollWorkerTaskResponse.newBuilder()
                                .setRegistered(io.superdurable.gen.PollWorkerTaskRegistered
                                        .newBuilder().setMaxConcurrentTasksPerAppWorker(maxConcurrentTasks)
                                        .setTaskQueue(registeredTaskQueueEcho == null
                                                ? stream.registration.getTaskQueue() : registeredTaskQueueEcho)
                                        .setSupportsUnknownNameRejection(
                                                supportsUnknownNameRejection)).build());
                            if (shouldAssignTaskAfterRegistered) {
                                stream.assign(executeTask("after-registered", "small"));
                            }
                        }
                        registrations.add(stream);
                    } else {
                        stream.hasFinalFrame |= request.hasTaskFrame()
                                && (request.getTaskFrame().hasWorkerError() || request.getTaskFrame().hasRpc()
                                || request.getTaskFrame().hasExecute() && request.getTaskFrame().getExecute().hasResult()
                                || request.getTaskFrame().hasWaitFor() && request.getTaskFrame().getWaitFor().hasResult());
                        stream.frames.add(request);
                        final java.util.function.Consumer<PollStream> listener = finalFrameListener;
                        if (listener != null && isFinalFrame(request)) {
                            listener.accept(stream);
                        }
                    }
                }

                @Override
                public void onError(final Throwable failure) {
                    stream.isReset = true;
                    stream.closed.countDown();
                }

                @Override
                public void onCompleted() {
                    stream.hasFinalFrameAtHalfClose = stream.hasFinalFrame;
                    stream.isHalfClosed = true;
                    stream.closed.countDown();
                    if (closeResponseDelay.isZero()) {
                        responses.onCompleted();
                        stream.serverEof.countDown();
                    } else {
                        readScheduler.schedule(() -> {
                            responses.onCompleted();
                            stream.serverEof.countDown();
                        }, closeResponseDelay.toMillis(), TimeUnit.MILLISECONDS);
                    }
                }
            };
        }

        private PollStream awaitQueue(final String queue) throws InterruptedException {
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(30);
            final java.util.List<PollStream> deferred = new java.util.ArrayList<PollStream>();
            try {
                while (System.nanoTime() < deadline) {
                    if (workerFailure.get() != null) {
                        throw new AssertionError("Worker failed before registration", workerFailure.get());
                    }
                    final PollStream stream = registrations.poll(1, TimeUnit.SECONDS);
                    if (stream != null && stream.closed.getCount() == 0) {
                        continue;
                    }
                    if (stream != null && queue.equals(stream.queue)) {
                        return stream;
                    }
                    if (stream != null) {
                        deferred.add(stream);
                    }
                }
                throw new AssertionError("No registration for queue " + queue);
            } finally {
                registrations.addAll(deferred);
            }
        }

        private void shutdown() {
            readScheduler.shutdownNow();
        }

        private java.util.List<PollStream> reconnectAll(final PollStream busy)
                throws InterruptedException {
            final java.util.List<PollStream> draining = new java.util.ArrayList<PollStream>();
            for (PollStream stream : allStreams) {
                if (stream != busy && stream.queue != null && stream.closed.getCount() > 0) {
                    stream.respond(PollWorkerTaskResponse.newBuilder()
                            .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
                    draining.add(stream);
                }
            }
            for (PollStream stream : draining) {
                assertTrue(stream.closed.await(5, TimeUnit.SECONDS));
            }
            busy.respond(PollWorkerTaskResponse.newBuilder()
                    .setReconnect(PollWorkerTaskReconnect.getDefaultInstance()).build());
            draining.add(busy);
            return draining;
        }

        private void releasePendingReadsAfter(final Duration delay) {
            for (PollStream stream : allStreams) {
                readScheduler.schedule(() -> {
                    if (stream.closed.getCount() > 0) {
                        stream.readControl.request(1);
                    }
                }, delay.toMillis(), TimeUnit.MILLISECONDS);
            }
        }
    }

    private static boolean isFinalFrame(final PollWorkerTaskRequest request) {
        return request.hasTaskFrame() && (request.getTaskFrame().hasWorkerError()
                || request.getTaskFrame().hasRpc()
                || request.getTaskFrame().hasExecute() && request.getTaskFrame().getExecute().hasResult()
                || request.getTaskFrame().hasWaitFor() && request.getTaskFrame().getWaitFor().hasResult());
    }

    private static final class PollStream {
        private final StreamObserver<PollWorkerTaskResponse> responses;
        private final BlockingQueue<PollWorkerTaskRequest> frames =
                new LinkedBlockingQueue<PollWorkerTaskRequest>();
        private final CountDownLatch closed = new CountDownLatch(1);
        private final CountDownLatch serverEof = new CountDownLatch(1);
        private ServerCallStreamObserver<PollWorkerTaskResponse> readControl;
        private String queue;
        private io.superdurable.gen.PollWorkerTaskRegister registration;
        private boolean isReset;
        private boolean isHalfClosed;
        private boolean hasFinalFrame;
        private boolean hasFinalFrameAtHalfClose;

        private PollStream(final StreamObserver<PollWorkerTaskResponse> responses) {
            this.responses = responses;
        }

        private void assign(final PollWorkerTask task) {
            respond(PollWorkerTaskResponse.newBuilder().setTask(task).build());
        }

        private synchronized void respond(final PollWorkerTaskResponse response) {
            responses.onNext(response);
        }

        private PollWorkerTaskRequest awaitFrame() throws InterruptedException {
            return awaitFrame(15);
        }

        private PollWorkerTaskRequest awaitFrame(final long timeoutSeconds) throws InterruptedException {
            final PollWorkerTaskRequest frame = frames.poll(timeoutSeconds, TimeUnit.SECONDS);
            assertNotNull(frame);
            return frame;
        }
    }

    private static final class RunningWorker implements AutoCloseable {
        private final Server server;
        private final PollServer pollServer;
        private final Worker worker;
        private final Thread workerThread;
        private final AtomicReference<Throwable> failure = new AtomicReference<Throwable>();
        private final boolean shouldStopOnRejection;

        private int awaitStableStreamCount() throws Exception {
            final PullWorker pullWorker = pullWorker();
            final Field streamsField = PullWorker.class.getDeclaredField("streams");
            streamsField.setAccessible(true);
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            long stableSince = System.nanoTime();
            int previous = -1;
            synchronized (pullWorker) {
                while (System.nanoTime() < deadline) {
                    final int current = ((java.util.List<?>) streamsField.get(pullWorker)).size();
                    if (current != previous) {
                        previous = current;
                        stableSince = System.nanoTime();
                    }
                    if (System.nanoTime() - stableSince >= TimeUnit.MILLISECONDS.toNanos(300)) {
                        return current;
                    }
                    pullWorker.wait(25L);
                }
            }
            throw new AssertionError("Worker stream count did not stabilize");
        }

        private int idleStreamCount(final String queue) throws Exception {
            final PullWorker pullWorker = pullWorker();
            final Field streamsField = PullWorker.class.getDeclaredField("streams");
            streamsField.setAccessible(true);
            int idle = 0;
            synchronized (pullWorker) {
                for (Object stream : (java.util.List<?>) streamsField.get(pullWorker)) {
                    final Class<?> streamClass = stream.getClass();
                    final Field queueField = streamClass.getDeclaredField("slotKind");
                    final Field busyField = streamClass.getDeclaredField("isBusy");
                    final Field drainingField = streamClass.getDeclaredField("isDraining");
                    final Field closedField = streamClass.getDeclaredField("isClosed");
                    queueField.setAccessible(true);
                    busyField.setAccessible(true);
                    drainingField.setAccessible(true);
                    closedField.setAccessible(true);
                    if (("PullTestFlow".equals(queue)
                            ? "POLL_WORKER_SLOT_KIND_STEP_AND_RPC" : queue).equals(queueField.get(stream).toString()) && !busyField.getBoolean(stream)
                            && !drainingField.getBoolean(stream) && !closedField.getBoolean(stream)) {
                        idle++;
                    }
                }
            }
            return idle;
        }

        private void awaitIdleStreamCount(final String queue, final int expected) throws Exception {
            final PullWorker pullWorker = pullWorker();
            final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
            synchronized (pullWorker) {
                while (idleStreamCount(queue) != expected && System.nanoTime() < deadline) {
                    pullWorker.wait(10L);
                }
            }
            assertEquals(expected, idleStreamCount(queue));
        }

        @SuppressWarnings("unchecked")
        private void wrapOnlyStreamRequests(
                final java.util.function.UnaryOperator<StreamObserver<PollWorkerTaskRequest>> wrapper)
                throws ReflectiveOperationException {
            final PullWorker pullWorker = pullWorker();
            final Field streamsField = PullWorker.class.getDeclaredField("streams");
            streamsField.setAccessible(true);
            synchronized (pullWorker) {
                final java.util.List<?> streams = (java.util.List<?>) streamsField.get(pullWorker);
                assertEquals(1, streams.size());
                final Field connectionField = streams.get(0).getClass().getDeclaredField("connection");
                connectionField.setAccessible(true);
                final Object connection = connectionField.get(streams.get(0));
                final Field requestsField = connection.getClass().getDeclaredField("requests");
                requestsField.setAccessible(true);
                requestsField.set(connection, wrapper.apply(
                        (StreamObserver<PollWorkerTaskRequest>) requestsField.get(connection)));
            }
        }

        private void resetOnlyStream(final String reason) throws ReflectiveOperationException {
            final PullWorker pullWorker = pullWorker();
            final Field streamsField = PullWorker.class.getDeclaredField("streams");
            streamsField.setAccessible(true);
            synchronized (pullWorker) {
                final java.util.List<?> streams = (java.util.List<?>) streamsField.get(pullWorker);
                assertEquals(1, streams.size());
                final java.lang.reflect.Method reset =
                        streams.get(0).getClass().getDeclaredMethod("reset", String.class);
                reset.setAccessible(true);
                reset.invoke(streams.get(0), reason);
            }
        }

        private PullWorker pullWorker() throws ReflectiveOperationException {
            final Field pullWorkerField = Worker.class.getDeclaredField("pullWorker");
            pullWorkerField.setAccessible(true);
            return (PullWorker) pullWorkerField.get(worker);
        }

        private RunningWorker(final PollServer pollServer, final TestFlow flow, final int capacity)
                throws IOException {
            this(pollServer, flow, capacity, Duration.ofSeconds(5));
        }

        private RunningWorker(final PollServer pollServer, final TestFlow flow, final int capacity,
                final Duration stopTimeout)
                throws IOException {
            this(pollServer, flow, capacity, stopTimeout, false, 1);
        }

        private RunningWorker(final PollServer pollServer, final TestFlow flow, final int capacity,
                final Duration stopTimeout, final boolean shouldStopOnRejection, final int idleStreams)
                throws IOException {
            this(pollServer, flow, capacity, stopTimeout, shouldStopOnRejection, idleStreams, 0);
        }

        private RunningWorker(final PollServer pollServer, final TestFlow flow, final int capacity,
                final Duration stopTimeout, final boolean shouldStopOnRejection, final int idleStreams,
                final Integer reservedRpcTasks) throws IOException {
            this(pollServer, flow, capacity, stopTimeout, shouldStopOnRejection, idleStreams, reservedRpcTasks,
                    "", 4);
        }

        private RunningWorker(final PollServer pollServer, final TestFlow flow, final int capacity,
                final Duration stopTimeout, final boolean shouldStopOnRejection, final int idleStreams,
                final Integer reservedRpcTasks, final String taskQueue, final int serverProtocolVersion)
                throws IOException {
            this.pollServer = pollServer;
            this.shouldStopOnRejection = shouldStopOnRejection;
            server = NettyServerBuilder.forAddress(new java.net.InetSocketAddress("127.0.0.1", 0)).flowControlWindow(64 * 1024)
                    .addService(new FlowServiceGrpc.FlowServiceImplBase() {
                        @Override
                        public void getServerInfo(
                                final Empty request,
                                final StreamObserver<ServerInfo> observer) {
                            observer.onNext(ServerInfo.newBuilder().setServerVersion("test")
                                    .setMinimumSupportedProtocolVersion(1)
                                    .setCurrentProtocolVersion(serverProtocolVersion).build());
                            observer.onCompleted();
                        }

                        @Override
                        public void syncAttributeIndexes(
                                final SyncAttributeIndexRequest request,
                                final StreamObserver<SyncAttributeIndexResponse> observer) {
                            observer.onNext(SyncAttributeIndexResponse.getDefaultInstance());
                            observer.onCompleted();
                        }
                    })
                    .addService(io.grpc.ServerInterceptors.intercept(pollServer, new io.grpc.ServerInterceptor() {
                        @Override
                        public <Request, Response> io.grpc.ServerCall.Listener<Request> interceptCall(
                                final io.grpc.ServerCall<Request, Response> call, final io.grpc.Metadata headers,
                                final io.grpc.ServerCallHandler<Request, Response> next) {
                            final String acceptEncoding = headers.get(io.grpc.Metadata.Key.of(
                                    "grpc-accept-encoding", io.grpc.Metadata.ASCII_STRING_MARSHALLER));
                            pollServer.acceptEncodings.add(acceptEncoding == null ? "" : acceptEncoding);
                            return next.startCall(call, headers);
                        }
                    })).build().start();
            worker = new Worker(new Registry(Arrays.<Flow<?>>asList(flow)), new EmptyBlobCache(),
                    WorkerOptions.newBuilder().serverAddress("127.0.0.1:" + server.getPort())
                            .pull(PullWorkerOptions.newBuilder()
                                    .appWorkerID("pull-java-unit")
                                    .taskQueue(taskQueue)
                                    .maxConcurrentTasks(capacity)
                                    // These tests cover fixed Workers; the adaptive ones are real-server tests.
                                    .minOpenSlots(capacity)
                                    .reservedRpcTasks(reservedRpcTasks)
                                    .idleStreamsPerQueue(idleStreams)
                                    .stopOnPermanentStreamRejection(shouldStopOnRejection)
                                    .stopDrainTimeout(stopTimeout).build())
                            .grpcErrorStatusMapping(GrpcErrorStatusMapping.newBuilder()
                                    .map(IllegalArgumentException.class, Status.Code.INVALID_ARGUMENT)
                                    .build())
                            .build());
            workerThread = new Thread(() -> {
                try {
                    worker.start();
                } catch (Throwable raised) {
                    failure.set(raised);
                    pollServer.workerFailure.set(raised);
                }
            }, "dex-java-pull-unit-worker");
            workerThread.start();
        }

        private void stop() throws InterruptedException {
            worker.close();
            workerThread.join(10_000L);
            assertFalse(workerThread.isAlive());
            if (pollServer.maxConcurrentTasks > 0 && failure.get() != null) {
                assertTrue(failure.get() instanceof IllegalStateException);
            } else if (shouldStopOnRejection && failure.get() != null) {
                assertTrue(failure.get() instanceof PullRegistrationError);
            } else {
                assertEquals(null, failure.get());
            }
        }

        @Override
        public void close() throws Exception {
            stop();
            server.shutdownNow().awaitTermination(5, TimeUnit.SECONDS);
            pollServer.shutdown();
        }
    }

    private static final class EmptyBlobCache implements BlobCache {
        @Override
        public Optional<byte[]> get(final String blobID) {
            return Optional.empty();
        }

        @Override
        public boolean put(final String blobID, final byte[] payload) {
            return false;
        }

        @Override
        public void delete(final String blobID) {
        }

        @Override
        public void deleteAll() {
        }

        @Override
        public void close() {
        }
    }
}
