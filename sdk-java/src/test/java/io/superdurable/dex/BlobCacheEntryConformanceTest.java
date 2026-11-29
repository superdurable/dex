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

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.google.protobuf.ByteString;
import io.grpc.ManagedChannel;
import io.grpc.ManagedChannelBuilder;
import io.grpc.Server;
import io.grpc.netty.shaded.io.grpc.netty.NettyServerBuilder;
import io.grpc.stub.StreamObserver;
import io.superdurable.gen.EncodedObject;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.LoadBlobRequestEntry;
import io.superdurable.gen.LoadBlobsRequest;
import io.superdurable.gen.LoadBlobsResponse;
import io.superdurable.gen.Value;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.TreeMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Stream;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Blob cache entries every SDK writes and reads: protos/conformance/blob-cache/entries.json. */
final class BlobCacheEntryConformanceTest {
    private static final Path FIXTURE = Paths.get("..", "protos", "conformance", "blob-cache", "entries.json");

    private final FixtureBlobService service = new FixtureBlobService();
    private Server server;
    private ManagedChannel channel;

    @BeforeEach
    void startService() throws IOException {
        server = NettyServerBuilder.forPort(0).addService(service).build().start();
        channel = ManagedChannelBuilder.forAddress("127.0.0.1", server.getPort()).usePlaintext().build();
    }

    @AfterEach
    void stopService() throws InterruptedException {
        channel.shutdownNow();
        server.shutdownNow();
        assertTrue(channel.awaitTermination(10, TimeUnit.SECONDS));
        assertTrue(server.awaitTermination(10, TimeUnit.SECONDS));
    }

    @Test
    void hydrationWritesTheKeyPayloadAndFileEverySdkWrites(@TempDir final Path directory) throws Exception {
        final List<JsonNode> entries = nodes(fixture().get("entries"));
        service.blobs.addAll(entries);
        final Map<String, String> expectedFiles = new TreeMap<String, String>();
        final BlobCache cache = openCache(directory);
        try {
            final ValueHydrator hydrator = new ValueHydrator(FlowServiceGrpc.newBlockingStub(channel), cache);
            for (JsonNode entry : entries) {
                assertEquals(hydratedValue(entry), hydrator.hydrate(entry.get("flowId").asText(), blobReference(entry)),
                        entry.get("name").asText());
                assertEquals(Optional.of(entry.get("cachePayloadHex").asText()),
                        cache.get(entry.get("cacheKey").asText()).map(BlobCacheEntryConformanceTest::hex));
                expectedFiles.put(entry.get("filePath").asText(), entry.get("fileHex").asText());
            }
        } finally {
            cache.close();
        }
        assertEquals(entries.size(), service.loadBlobsCalls.get());
        assertEquals(expectedFiles, committedFiles(directory));
    }

    @Test
    void filesEverySdkWritesAreReadAsTheirExactValues(@TempDir final Path directory) throws Exception {
        final List<JsonNode> entries = nodes(fixture().get("entries"));
        for (JsonNode entry : entries) {
            final Path file = directory.resolve(entry.get("filePath").asText().replace('/', java.io.File.separatorChar));
            Files.createDirectories(file.getParent());
            Files.write(file, bytes(entry.get("fileHex").asText()));
        }
        final BlobCache cache = openCache(directory);
        try {
            final ValueHydrator hydrator = new ValueHydrator(FlowServiceGrpc.newBlockingStub(channel), cache);
            for (JsonNode entry : entries) {
                assertEquals(hydratedValue(entry), hydrator.hydrate(entry.get("flowId").asText(), blobReference(entry)),
                        entry.get("name").asText());
            }
        } finally {
            cache.close();
        }
        assertEquals(0, service.loadBlobsCalls.get());
    }

    @Test
    void foreignEntriesAreMissesThatLoadTheValueFromDex(@TempDir final Path directory) throws Exception {
        for (JsonNode entry : nodes(fixture().get("foreignEntries"))) {
            final String name = entry.get("name").asText();
            final String seededKey = entry.get("seededKey").asText();
            final String cacheKey = entry.get("cacheKey").asText();
            service.blobs.clear();
            service.blobs.add(entry);
            service.loadBlobsCalls.set(0);
            final BlobCache cache = openCache(directory.resolve(name));
            try {
                assertTrue(cache.put(seededKey, bytes(entry.get("seededPayloadHex").asText())), name);
                final ValueHydrator hydrator = new ValueHydrator(FlowServiceGrpc.newBlockingStub(channel), cache);
                for (int attempt = 0; attempt < 2; attempt++) {
                    assertEquals(hydratedValue(entry),
                            hydrator.hydrate(entry.get("flowId").asText(), blobReference(entry)), name);
                }
                assertEquals(1, service.loadBlobsCalls.get(), name + ": the miss loads once; the rewritten entry hits");
                assertEquals(Optional.of(entry.get("cachePayloadHex").asText()),
                        cache.get(cacheKey).map(BlobCacheEntryConformanceTest::hex), name);
                if (!seededKey.equals(cacheKey)) {
                    assertEquals(Optional.of(entry.get("seededPayloadHex").asText()),
                            cache.get(seededKey).map(BlobCacheEntryConformanceTest::hex), name);
                }
            } finally {
                cache.close();
            }
        }
    }

    private static JsonNode fixture() throws IOException {
        return new ObjectMapper().readTree(FIXTURE.toFile());
    }

    private static List<JsonNode> nodes(final JsonNode array) {
        final List<JsonNode> nodes = new ArrayList<JsonNode>();
        for (JsonNode node : array) {
            nodes.add(node);
        }
        assertTrue(!nodes.isEmpty());
        return nodes;
    }

    private static BlobCache openCache(final Path directory) {
        return BlobCache.open(new BlobCacheConfig(directory.toString(), 1L << 20));
    }

    private static Value blobReference(final JsonNode blob) {
        if ("string".equals(blob.get("blobKind").asText())) {
            return Value.newBuilder().setInternalBlobIdForStringValue(blob.get("blobId").asText()).build();
        }
        return Value.newBuilder().setInternalBlobIdForObjValue(blob.get("blobId").asText()).build();
    }

    private static Value hydratedValue(final JsonNode blob) {
        if ("string".equals(blob.get("blobKind").asText())) {
            return Value.newBuilder().setStringValue(blob.get("text").asText()).build();
        }
        return Value.newBuilder().setObjValue(EncodedObject.newBuilder()
                .setEncoding(blob.get("encoding").asText())
                .setPayload(ByteString.copyFrom(bytes(blob.get("objectPayloadHex").asText())))).build();
    }

    private static Map<String, String> committedFiles(final Path directory) throws IOException {
        final Map<String, String> files = new TreeMap<String, String>();
        try (Stream<Path> paths = Files.walk(directory.resolve("blobs"))) {
            final List<Path> regularFiles = new ArrayList<Path>();
            paths.filter(Files::isRegularFile).forEach(regularFiles::add);
            Collections.sort(regularFiles);
            for (Path file : regularFiles) {
                files.put(directory.relativize(file).toString().replace(java.io.File.separatorChar, '/'),
                        hex(Files.readAllBytes(file)));
            }
        }
        return files;
    }

    private static byte[] bytes(final String hex) {
        final byte[] decoded = new byte[hex.length() / 2];
        for (int index = 0; index < decoded.length; index++) {
            decoded[index] = (byte) Integer.parseInt(hex.substring(index * 2, index * 2 + 2), 16);
        }
        return decoded;
    }

    private static String hex(final byte[] bytes) {
        final StringBuilder encoded = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            encoded.append(String.format("%02x", value & 0xff));
        }
        return encoded.toString();
    }

    /** Answers LoadBlobs with each fixture blob's Value. */
    private static final class FixtureBlobService extends FlowServiceGrpc.FlowServiceImplBase {
        private final List<JsonNode> blobs = new CopyOnWriteArrayList<JsonNode>();
        private final AtomicInteger loadBlobsCalls = new AtomicInteger();

        @Override
        public void loadBlobs(final LoadBlobsRequest request, final StreamObserver<LoadBlobsResponse> observer) {
            loadBlobsCalls.incrementAndGet();
            final LoadBlobsResponse.Builder response = LoadBlobsResponse.newBuilder();
            for (LoadBlobRequestEntry entry : request.getEntriesList()) {
                final Value reference = entry.getBlobValue();
                final String blobId = reference.getKindCase() == Value.KindCase.INTERNAL_BLOB_ID_FOR_STRING_VALUE
                        ? reference.getInternalBlobIdForStringValue()
                        : reference.getInternalBlobIdForObjValue();
                for (JsonNode blob : blobs) {
                    if (blob.get("flowId").asText().equals(entry.getFlowId())
                            && blob.get("blobId").asText().equals(blobId)) {
                        response.putValues(blobId, hydratedValue(blob));
                    }
                }
            }
            observer.onNext(response.build());
            observer.onCompleted();
        }
    }
}
