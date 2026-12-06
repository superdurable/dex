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

import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Server;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.protobuf.StatusProto;
import io.grpc.stub.StreamObserver;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.LoadBlobRequestEntry;
import io.superdurable.gen.LoadBlobsRequest;
import io.superdurable.gen.LoadBlobsResponse;
import io.superdurable.gen.Value;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

final class ValueHydratorTest {
    @Test
    void hardDeleteBlobReferencesBypassCacheOnEveryLoad() throws Exception {
        final RecordingBlobService service = new RecordingBlobService(null);
        final Server server = NettyServerBuilder.forPort(0).addService(service).build().start();
        final ManagedChannel channel = ManagedChannelBuilder
                .forAddress("127.0.0.1", server.getPort()).usePlaintext().build();
        try {
            final BlobCache cache = new MissOnlyBlobCache() {
                @Override
                public Optional<byte[]> get(final String blobId) {
                    throw new AssertionError("unexpected cache read: " + blobId);
                }

                @Override
                public boolean put(final String blobId, final byte[] payload) {
                    throw new AssertionError("unexpected cache write: " + blobId);
                }
            };
            final ValueHydrator hydrator = new ValueHydrator(FlowServiceGrpc.newBlockingStub(channel), cache);
            final List<Value> references = Arrays.asList(blobReference("hd/secret"), blobReference("hd1|run-1|secret"));
            final List<Value> expected = Arrays.asList(concrete("hd/secret"), concrete("hd1|run-1|secret"));
            assertEquals(expected, hydrator.hydrateAll("flow", references));
            assertEquals(expected, hydrator.hydrateAll("flow", references));
            assertEquals(Arrays.asList("hd/secret", "hd1|run-1|secret", "hd/secret", "hd1|run-1|secret"),
                    service.requestedBlobIds);
        } finally {
            channel.shutdownNow();
            server.shutdownNow();
            assertTrue(channel.awaitTermination(10, TimeUnit.SECONDS));
            assertTrue(server.awaitTermination(10, TimeUnit.SECONDS));
        }
    }

    @Test
    void batches2500EntriesInInputOrder() throws Exception {
        final RecordingBlobService service = new RecordingBlobService(null);
        final Server server = NettyServerBuilder.forPort(0).addService(service).build().start();
        final ManagedChannel channel = ManagedChannelBuilder
                .forAddress("127.0.0.1", server.getPort()).usePlaintext().build();
        try {
            final ValueHydrator hydrator = new ValueHydrator(
                    FlowServiceGrpc.newBlockingStub(channel), new MissOnlyBlobCache());
            final List<Value> values = new ArrayList<Value>();
            for (int index = 0; index < 2500; index++) {
                values.add(Value.newBuilder().setInternalBlobIdForStringValue("blob-" + index).build());
            }
            final List<Value> hydrated = hydrator.hydrateAll("flow", values);
            assertEquals(Arrays.asList(1000, 1000, 500), service.batchSizes);
            for (int index = 0; index < 2500; index++) {
                assertEquals("blob-" + index, service.requestedBlobIds.get(index));
                assertEquals("value-blob-" + index, hydrated.get(index).getStringValue());
            }
        } finally {
            channel.shutdownNow();
            server.shutdownNow();
            assertTrue(channel.awaitTermination(10, TimeUnit.SECONDS));
            assertTrue(server.awaitTermination(10, TimeUnit.SECONDS));
        }
    }

    @ParameterizedTest
    @EnumSource(value = Status.Code.class, names = {"RESOURCE_EXHAUSTED", "OUT_OF_RANGE"})
    void splitsOversizedBatchesInInputOrder(final Status.Code code) throws Exception {
        final RecordingBlobService service = new RecordingBlobService(code);
        final Server server = NettyServerBuilder.forPort(0).addService(service).build().start();
        final ManagedChannel channel = ManagedChannelBuilder
                .forAddress("127.0.0.1", server.getPort()).usePlaintext().build();
        try {
            final ValueHydrator hydrator = new ValueHydrator(
                    FlowServiceGrpc.newBlockingStub(channel), new MissOnlyBlobCache());
            final List<Value> hydrated = hydrator.hydrateAll("flow", Arrays.asList(
                    blobReference("a"), blobReference("b"), blobReference("c"), blobReference("a")));
            assertEquals(Arrays.asList(3, 1, 2, 1, 1), service.batchSizes);
            assertEquals(Arrays.asList("a", "b", "c", "a", "b", "c", "b", "c"), service.requestedBlobIds);
            assertEquals(Arrays.asList(concrete("a"), concrete("b"), concrete("c"), concrete("a")), hydrated);

            final StatusRuntimeException oversized = assertThrows(StatusRuntimeException.class,
                    () -> hydrator.hydrateAll("oversized-flow", Arrays.asList(blobReference("oversized-blob"))));
            assertEquals(code, oversized.getStatus().getCode());
            assertTrue(oversized.getMessage().contains("oversized-flow"));
            assertTrue(oversized.getMessage().contains("oversized-blob"));
            assertTrue(oversized.getMessage().contains("33554432"));
            assertEquals(Arrays.asList(3, 1, 2, 1, 1, 1), service.batchSizes);
        } finally {
            channel.shutdownNow();
            server.shutdownNow();
            assertTrue(channel.awaitTermination(10, TimeUnit.SECONDS));
            assertTrue(server.awaitTermination(10, TimeUnit.SECONDS));
        }
    }

    @Test
    void classifiesOnlyMessageSizeStatusesWithoutDetails() {
        final String diagnostic = "decoded message length too large";
        assertTrue(GrpcMessageLimits.isMessageSizeError(Status.OUT_OF_RANGE
                .withDescription(diagnostic).asRuntimeException()));
        assertTrue(GrpcMessageLimits.isMessageSizeError(Status.RESOURCE_EXHAUSTED
                .withDescription("gRPC message exceeds maximum size 4194304: 5242880").asRuntimeException()));
        assertFalse(GrpcMessageLimits.isMessageSizeError(Status.RESOURCE_EXHAUSTED
                .withDescription("HTTP/2 flow control exhausted").asRuntimeException()));
        assertFalse(GrpcMessageLimits.isMessageSizeError(Status.UNAVAILABLE
                .withDescription(diagnostic).asRuntimeException()));
        assertFalse(GrpcMessageLimits.isMessageSizeError(StatusProto.toStatusRuntimeException(
                com.google.rpc.Status.newBuilder().setCode(Status.Code.OUT_OF_RANGE.value())
                        .setMessage(diagnostic)
                        .addDetails(com.google.protobuf.Any.pack(
                                io.superdurable.gen.ServiceErrorResponse.getDefaultInstance()))
                        .build())));
    }

    private static Value blobReference(final String blobId) {
        return Value.newBuilder().setInternalBlobIdForStringValue(blobId).build();
    }

    private static Value concrete(final String blobId) {
        return Value.newBuilder().setStringValue("value-" + blobId).build();
    }

    private static final class RecordingBlobService extends FlowServiceGrpc.FlowServiceImplBase {
        private final List<Integer> batchSizes = new ArrayList<Integer>();
        private final List<String> requestedBlobIds = new ArrayList<String>();
        private final Status.Code sizeStatus;

        private RecordingBlobService(final Status.Code sizeStatus) {
            this.sizeStatus = sizeStatus;
        }

        @Override
        public void loadBlobs(final LoadBlobsRequest request,
                final StreamObserver<LoadBlobsResponse> observer) {
            batchSizes.add(request.getEntriesCount());
            final LoadBlobsResponse.Builder response = LoadBlobsResponse.newBuilder();
            for (LoadBlobRequestEntry entry : request.getEntriesList()) {
                final String blobId = entry.getBlobValue().getInternalBlobIdForStringValue();
                requestedBlobIds.add(blobId);
                response.putValues(blobId, concrete(blobId));
            }
            if (sizeStatus != null && (request.getEntriesCount() > 1
                    || response.containsValues("oversized-blob"))) {
                observer.onError(Status.fromCode(sizeStatus).withDescription(
                        "encoded message length too large, the limit is 33554432 bytes").asRuntimeException());
                return;
            }
            observer.onNext(response.build());
            observer.onCompleted();
        }
    }

    private static class MissOnlyBlobCache implements BlobCache {
        @Override
        public Optional<byte[]> get(final String blobId) {
            return Optional.empty();
        }

        @Override
        public boolean put(final String blobId, final byte[] payload) {
            return false;
        }

        @Override
        public void delete(final String blobId) { }

        @Override
        public void deleteAll() { }

        @Override
        public void close() { }
    }
}
