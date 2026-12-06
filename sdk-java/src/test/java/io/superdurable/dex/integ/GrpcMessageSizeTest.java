/*
 * Portions of this file are derived from indeedeng/iwf-java-sdk.
 * Those portions are licensed under the Apache License, Version 2.0.
 * See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
 *
 * Modifications Copyright (c) 2026 Super Durable, Inc.
 *
 * Modifications are licensed under the Sustainable Use License 1.0.
 * Third-Party Materials remain under the Apache License, Version 2.0.
 * See LICENSE and LEGACY_NOTICES.md.
 */

package io.superdurable.dex.integ;

import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.BlobCache;
import io.superdurable.dex.BlobCacheConfig;
import io.superdurable.dex.Client;
import io.superdurable.dex.ClientOptions;
import io.superdurable.dex.Registry;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.testing.DexDevTestEnvironment;
import org.junit.jupiter.api.Tag;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collections;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

@Tag("dex-dev")
final class GrpcMessageSizeTest {
    @TempDir
    Path cacheDirectory;

    @Test
    void clientAndWorkerHydrateThreeTwelveMebibyteAttributes() throws Exception {
        final GrpcMessageSizeTestWorkflow workflow = new GrpcMessageSizeTestWorkflow();
        final String flowId = "java-grpc-size-" + UUID.randomUUID();
        try (DexDevTestEnvironment writer = DexDevTestEnvironment.start(
                cacheDirectory.resolve("writer"), workflow)) {
            final Client client = writer.client();
            client.startFlow(workflow, flowId, null);
            final GrpcMessageSizeTestWorkflow stub = client.newRpcStub(GrpcMessageSizeTestWorkflow.class, flowId);
            final char[] payload = new char[5 << 20];
            Arrays.fill(payload, 'x');
            assertEquals(payload.length, client.invokeRPC(stub::measurePayload, new String(payload)).intValue());
            for (int index = 0; index < 3; index++) {
                client.invokeRPC(stub::writeLargeAttribute, index);
            }
        }

        final Registry registry = new Registry(Collections.singletonList(workflow));
        final String address = DexDevTestEnvironment.serverAddress();
        try (BlobCache cache = BlobCache.open(new BlobCacheConfig(
                    cacheDirectory.resolve("client").toString(), 1 << 20));
                Client client = new Client(registry, cache, new ClientOptions(address));
                Client limited = new Client(registry, cache, ClientOptions.newBuilder()
                        .serverAddress(address).grpcMaxMessageBytes(4 << 20).build());
                DexDevTestEnvironment reader = DexDevTestEnvironment.start(
                        cacheDirectory.resolve("reader"), workflow)) {
            final AttributeValues values = client.getAttributes(flowId, workflow.first, workflow.second, workflow.third);
            assertAttribute(values.get(workflow.first).get(), 'a');
            assertAttribute(values.get(workflow.second).get(), 'b');
            assertAttribute(values.get(workflow.third).get(), 'c');

            final DexServiceException oversized = assertThrows(DexServiceException.class,
                    () -> limited.getAttributes(flowId, workflow.first));
            assertTrue(oversized.getMessage().contains(flowId));
            assertTrue(oversized.getMessage().contains("blob \""));
            assertTrue(oversized.getMessage().contains("4194304"));

            final Client readerClient = reader.client();
            final GrpcMessageSizeTestWorkflow stub = readerClient.newRpcStub(
                    GrpcMessageSizeTestWorkflow.class, flowId);
            assertEquals(3 * GrpcMessageSizeTestWorkflow.ATTRIBUTE_BYTES,
                    readerClient.invokeRPC(stub::sumAttributeLengths).intValue());
            client.stopFlow(flowId);
        }
    }

    private static void assertAttribute(final String value, final char marker) {
        assertEquals(GrpcMessageSizeTestWorkflow.ATTRIBUTE_BYTES, value.length());
        assertEquals(marker, value.charAt(0));
    }
}
