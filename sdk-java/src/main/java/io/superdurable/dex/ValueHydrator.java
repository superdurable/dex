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

import com.google.protobuf.InvalidProtocolBufferException;
import io.grpc.StatusRuntimeException;
import io.superdurable.gen.ChannelResult;
import io.superdurable.gen.ChannelValues;
import io.superdurable.gen.ConditionResults;
import io.superdurable.gen.EncodedObject;
import io.superdurable.gen.FlowResult;
import io.superdurable.gen.FlowServiceGrpc;
import io.superdurable.gen.InvokeExecuteMethodRequest;
import io.superdurable.gen.InvokeWaitForMethodRequest;
import io.superdurable.gen.InvokeWorkerRPCRequest;
import io.superdurable.gen.KV;
import io.superdurable.gen.LoadBlobsRequest;
import io.superdurable.gen.LoadBlobsResponse;
import io.superdurable.gen.LoadBlobRequestEntry;
import io.superdurable.gen.StepCompletionOutput;
import io.superdurable.gen.Value;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.logging.Level;
import java.util.logging.Logger;

final class ValueHydrator {
    // The server rejects more than 1000 entries while history offload is on.
    private static final int MAX_LOAD_BLOBS_ENTRIES = 1000;

    private static final Logger LOGGER = Logger.getLogger(ValueHydrator.class.getName());

    private final FlowServiceGrpc.FlowServiceBlockingStub service;
    private final BlobCache cache;
    private final Credential credential;

    ValueHydrator(
            final FlowServiceGrpc.FlowServiceBlockingStub service,
            final BlobCache cache) {
        this(service, cache, null);
    }

    ValueHydrator(
            final FlowServiceGrpc.FlowServiceBlockingStub service,
            final BlobCache cache,
            final Credential credential) {
        if (service == null || cache == null) {
            throw new IllegalArgumentException("FlowService and BlobCache are required");
        }
        this.service = service;
        this.cache = cache;
        this.credential = credential;
    }

    Value hydrate(final String flowId, final Value value) {
        return hydrateAll(flowId, Collections.singletonList(value)).get(0);
    }

    List<StepCompletionOutput> hydrateStepOutputs(
            final String flowId,
            final List<StepCompletionOutput> outputs) {
        final List<Value> source = new ArrayList<Value>();
        for (StepCompletionOutput output : outputs) {
            if (output.hasCompletedStepOutput()) {
                source.add(output.getCompletedStepOutput());
            }
        }
        final List<Value> hydrated = hydrateAll(flowId, source);
        final List<StepCompletionOutput> results =
                new ArrayList<StepCompletionOutput>(outputs.size());
        int index = 0;
        for (StepCompletionOutput output : outputs) {
            if (output.hasCompletedStepOutput()) {
                results.add(output.toBuilder()
                        .setCompletedStepOutput(hydrated.get(index++))
                        .build());
            } else {
                results.add(output);
            }
        }
        return results;
    }

    InvokeWaitForMethodRequest hydrate(final InvokeWaitForMethodRequest request) {
        final List<Value> source = new ArrayList<Value>();
        source.add(request.getStepInput());
        if (request.getContext().hasLastHeartbeatValue()) {
            source.add(request.getContext().getLastHeartbeatValue());
        }
        addValues(source, request.getAttributesList());
        addChannelMessageValues(source, request.getLoadedChannelMessagesMap());
        final List<Value> hydrated = hydrateAll(request.getContext().getFlowId(), source);
        int index = 0;
        final InvokeWaitForMethodRequest.Builder builder = request.toBuilder()
                .setStepInput(hydrated.get(index++))
                .clearAttributes();
        if (request.getContext().hasLastHeartbeatValue()) {
            builder.setContext(request.getContext().toBuilder()
                    .setLastHeartbeatValue(hydrated.get(index++)));
        }
        for (KV entry : request.getAttributesList()) {
            builder.addAttributes(entry.toBuilder().setValue(hydrated.get(index++)));
        }
        hydrateChannelMessages(builder, request.getLoadedChannelMessagesMap(), hydrated, index);
        return builder.build();
    }

    InvokeExecuteMethodRequest hydrate(final InvokeExecuteMethodRequest request) {
        final List<Value> source = new ArrayList<Value>();
        if (request.hasStepInput()) {
            source.add(request.getStepInput());
        }
        if (request.getContext().hasLastHeartbeatValue()) {
            source.add(request.getContext().getLastHeartbeatValue());
        }
        addValues(source, request.getAttributesList());
        addValues(source, request.getStepExeLocalsList());
        addChannelMessageValues(source, request.getLoadedChannelMessagesMap());
        if (request.hasConditionResults()) {
            for (ChannelResult result : request.getConditionResults().getChannelResultsList()) {
                source.addAll(result.getValuesList());
            }
            for (FlowResult result : request.getConditionResults().getSubFlowResultsList()) {
                for (StepCompletionOutput completion : result.getResultsList()) {
                    source.add(completion.getCompletedStepOutput());
                }
            }
        }
        final List<Value> hydrated = hydrateAll(request.getContext().getFlowId(), source);
        int index = 0;
        final InvokeExecuteMethodRequest.Builder builder = request.toBuilder()
                .clearAttributes()
                .clearStepExeLocals();
        if (request.hasStepInput()) {
            builder.setStepInput(hydrated.get(index++));
        }
        if (request.getContext().hasLastHeartbeatValue()) {
            builder.setContext(request.getContext().toBuilder()
                    .setLastHeartbeatValue(hydrated.get(index++)));
        }
        for (KV entry : request.getAttributesList()) {
            builder.addAttributes(entry.toBuilder().setValue(hydrated.get(index++)));
        }
        for (KV entry : request.getStepExeLocalsList()) {
            builder.addStepExeLocals(entry.toBuilder().setValue(hydrated.get(index++)));
        }
        index = hydrateChannelMessages(
                builder, request.getLoadedChannelMessagesMap(), hydrated, index);
        if (request.hasConditionResults()) {
            final ConditionResults.Builder conditions = request.getConditionResults()
                    .toBuilder()
                    .clearChannelResults()
                    .clearSubFlowResults();
            for (ChannelResult result : request.getConditionResults().getChannelResultsList()) {
                final ChannelResult.Builder channel = result.toBuilder().clearValues();
                for (int valueIndex = 0; valueIndex < result.getValuesCount(); valueIndex++) {
                    channel.addValues(hydrated.get(index++));
                }
                conditions.addChannelResults(channel);
            }
            for (FlowResult result : request.getConditionResults().getSubFlowResultsList()) {
                final FlowResult.Builder flowResult = result.toBuilder().clearResults();
                for (StepCompletionOutput completion : result.getResultsList()) {
                    flowResult.addResults(completion.toBuilder()
                            .setCompletedStepOutput(hydrated.get(index++)));
                }
                conditions.addSubFlowResults(flowResult);
            }
            builder.setConditionResults(conditions);
        }
        return builder.build();
    }

    InvokeWorkerRPCRequest hydrate(final InvokeWorkerRPCRequest request) {
        final List<Value> source = new ArrayList<Value>();
        // Released TypeScript Clients leave the input of an input-free RPC unset.
        final boolean hasInput = request.hasInput();
        if (hasInput) {
            source.add(request.getInput());
        }
        addValues(source, request.getAttributesList());
        addChannelMessageValues(source, request.getLoadedChannelMessagesMap());
        final List<Value> hydrated = hydrateAll(request.getContext().getFlowId(), source);
        int index = 0;
        final InvokeWorkerRPCRequest.Builder builder = request.toBuilder().clearAttributes();
        if (hasInput) {
            builder.setInput(hydrated.get(index++));
        }
        for (KV entry : request.getAttributesList()) {
            builder.addAttributes(entry.toBuilder().setValue(hydrated.get(index++)));
        }
        builder.clearLoadedChannelMessages();
        for (Map.Entry<String, ChannelValues> entry
                : request.getLoadedChannelMessagesMap().entrySet()) {
            final ChannelValues.Builder channelValues = entry.getValue().toBuilder()
                    .clearMessages();
            for (io.superdurable.gen.ChannelMessage message
                    : entry.getValue().getMessagesList()) {
                channelValues.addMessages(
                        message.toBuilder().setValue(hydrated.get(index++)));
            }
            builder.putLoadedChannelMessages(entry.getKey(), channelValues.build());
        }
        return builder.build();
    }

    private static void addChannelMessageValues(
            final List<Value> source,
            final Map<String, ChannelValues> loadedMessages) {
        for (ChannelValues channelValues : loadedMessages.values()) {
            for (io.superdurable.gen.ChannelMessage message
                    : channelValues.getMessagesList()) {
                source.add(message.getValue());
            }
        }
    }

    private static int hydrateChannelMessages(
            final InvokeWaitForMethodRequest.Builder builder,
            final Map<String, ChannelValues> loadedMessages,
            final List<Value> hydrated,
            final int startIndex) {
        int index = startIndex;
        builder.clearLoadedChannelMessages();
        for (Map.Entry<String, ChannelValues> entry : loadedMessages.entrySet()) {
            final ChannelValues.Builder channelValues = entry.getValue().toBuilder()
                    .clearMessages();
            for (io.superdurable.gen.ChannelMessage message
                    : entry.getValue().getMessagesList()) {
                channelValues.addMessages(message.toBuilder().setValue(hydrated.get(index++)));
            }
            builder.putLoadedChannelMessages(entry.getKey(), channelValues.build());
        }
        return index;
    }

    private static int hydrateChannelMessages(
            final InvokeExecuteMethodRequest.Builder builder,
            final Map<String, ChannelValues> loadedMessages,
            final List<Value> hydrated,
            final int startIndex) {
        int index = startIndex;
        builder.clearLoadedChannelMessages();
        for (Map.Entry<String, ChannelValues> entry : loadedMessages.entrySet()) {
            final ChannelValues.Builder channelValues = entry.getValue().toBuilder()
                    .clearMessages();
            for (io.superdurable.gen.ChannelMessage message
                    : entry.getValue().getMessagesList()) {
                channelValues.addMessages(message.toBuilder().setValue(hydrated.get(index++)));
            }
            builder.putLoadedChannelMessages(entry.getKey(), channelValues.build());
        }
        return index;
    }

    List<Value> hydrateAll(final String flowId, final List<Value> values) {
        if (flowId == null || flowId.isEmpty()) {
            throw new IllegalArgumentException("Flow ID is required");
        }
        final List<Value> hydrated = new ArrayList<Value>(values);
        final Map<BlobKey, PendingBlob> pending = new LinkedHashMap<BlobKey, PendingBlob>();
        for (int index = 0; index < values.size(); index++) {
            final Value value = values.get(index);
            final BlobKey key = blobKey(value);
            if (key == null) {
                validateConcrete(value);
                continue;
            }
            PendingBlob blob = pending.get(key);
            if (blob == null) {
                blob = new PendingBlob(flowId, key, value);
                pending.put(key, blob);
            }
            blob.indexes.add(index);
        }
        if (pending.isEmpty()) {
            return hydrated;
        }

        final List<PendingBlob> misses = new ArrayList<PendingBlob>();
        for (PendingBlob blob : pending.values()) {
            final Value cached = readCache(blob);
            if (cached == null) {
                misses.add(blob);
            } else {
                blob.hydrated = cached;
            }
        }
        loadMisses(misses);
        for (PendingBlob blob : pending.values()) {
            for (Integer index : blob.indexes) {
                hydrated.set(index, blob.hydrated);
            }
        }
        return hydrated;
    }

    private void loadMisses(final List<PendingBlob> misses) {
        if (misses.size() > MAX_LOAD_BLOBS_ENTRIES) {
            for (int start = 0; start < misses.size(); start += MAX_LOAD_BLOBS_ENTRIES) {
                loadMisses(misses.subList(start, Math.min(start + MAX_LOAD_BLOBS_ENTRIES, misses.size())));
            }
            return;
        }
        if (misses.isEmpty()) {
            return;
        }
        final LoadBlobsRequest.Builder request = LoadBlobsRequest.newBuilder();
        for (PendingBlob miss : misses) {
            request.addEntries(LoadBlobRequestEntry.newBuilder()
                    .setFlowId(miss.flowId)
                    .setBlobValue(miss.request));
        }
        final LoadBlobsResponse response;
        try {
            response = GrpcCredential.callUnaryWithRetry(credential, () -> service.loadBlobs(request.build()));
        } catch (StatusRuntimeException failure) {
            if (!GrpcMessageLimits.isMessageSizeError(failure)) {
                throw failure;
            }
            if (misses.size() == 1) {
                final PendingBlob miss = misses.get(0);
                throw failure.getStatus().augmentDescription(
                        "LoadBlobs response for Flow \"" + miss.flowId + "\" blob \"" + miss.key.id
                                + "\" exceeds the gRPC message size limit")
                        .withCause(failure).asRuntimeException(failure.getTrailers());
            }
            final int midpoint = misses.size() / 2;
            loadMisses(misses.subList(0, midpoint));
            loadMisses(misses.subList(midpoint, misses.size()));
            return;
        }
        for (PendingBlob miss : misses) {
            final Value concrete = response.getValuesMap().get(miss.key.id);
            if (concrete == null) {
                throw new IllegalStateException("LoadBlobs omitted blob " + miss.key.id);
            }
            validateHydrated(miss.key, concrete);
            miss.hydrated = concrete;
            writeCache(miss, concrete);
        }
    }

    private Value readCache(final PendingBlob blob) {
        if (blob.key.isHardDelete()) {
            return null;
        }
        try {
            final Optional<byte[]> payload = cache.get(cacheKey(blob));
            if (!payload.isPresent()) {
                return null;
            }
            return decodeCachePayload(blob.key, payload.get());
        } catch (RuntimeException | InvalidProtocolBufferException
                | CharacterCodingException failure) {
            LOGGER.log(Level.WARNING, "cannot read cached blob " + blob.key.id, failure);
            try {
                cache.delete(cacheKey(blob));
            } catch (RuntimeException deleteFailure) {
                LOGGER.log(Level.WARNING, "cannot delete cached blob " + blob.key.id, deleteFailure);
            }
            return null;
        }
    }

    private void writeCache(final PendingBlob blob, final Value concrete) {
        if (blob.key.isHardDelete()) {
            return;
        }
        try {
            final byte[] payload = blob.key.object
                    ? concrete.getObjValue().toByteArray()
                    : concrete.getStringValue().getBytes(StandardCharsets.UTF_8);
            cache.put(cacheKey(blob), payload);
        } catch (RuntimeException failure) {
            LOGGER.log(Level.WARNING, "cannot write cached blob " + blob.key.id, failure);
        }
    }

    private static Value decodeCachePayload(final BlobKey key, final byte[] payload)
            throws InvalidProtocolBufferException, CharacterCodingException {
        if (key.object) {
            final Value value = Value.newBuilder()
                    .setObjValue(EncodedObject.parseFrom(payload))
                    .build();
            validateConcrete(value);
            return value;
        }
        final String text = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(payload))
                .toString();
        return Value.newBuilder().setStringValue(text).build();
    }

    private static BlobKey blobKey(final Value value) {
        if (value == null || value.getKindCase() == Value.KindCase.KIND_NOT_SET) {
            throw new IllegalArgumentException("Value has no concrete kind");
        }
        if (value.getKindCase() == Value.KindCase.INTERNAL_BLOB_ID_FOR_STRING_VALUE) {
            return new BlobKey(requireBlobId(value.getInternalBlobIdForStringValue()), false);
        }
        if (value.getKindCase() == Value.KindCase.INTERNAL_BLOB_ID_FOR_OBJ_VALUE) {
            return new BlobKey(requireBlobId(value.getInternalBlobIdForObjValue()), true);
        }
        return null;
    }

    private static void validateHydrated(final BlobKey key, final Value value) {
        if (key.object && value.getKindCase() != Value.KindCase.OBJ_VALUE) {
            throw new IllegalStateException("object blob hydrated to " + value.getKindCase());
        }
        if (!key.object && value.getKindCase() != Value.KindCase.STRING_VALUE) {
            throw new IllegalStateException("string blob hydrated to " + value.getKindCase());
        }
        validateConcrete(value);
    }

    private static void validateConcrete(final Value value) {
        if (value == null) {
            throw new IllegalArgumentException("Value is required");
        }
        switch (value.getKindCase()) {
            case STRING_VALUE:
            case INT_VALUE:
            case BOOL_VALUE:
                return;
            case DOUBLE_VALUE:
                if (!Double.isFinite(value.getDoubleValue())) {
                    throw new IllegalArgumentException("non-finite numbers are unsupported");
                }
                return;
            case OBJ_VALUE:
                final String encoding = value.getObjValue().getEncoding();
                if (!"json".equals(encoding) && !"raw".equals(encoding)) {
                    throw new IllegalArgumentException("unsupported object encoding " + encoding);
                }
                return;
            case INTERNAL_BLOB_ID_FOR_STRING_VALUE:
            case INTERNAL_BLOB_ID_FOR_OBJ_VALUE:
                throw new IllegalArgumentException("blob-backed Value was not hydrated");
            case NULL_VALUE:
                return;
            default:
                throw new IllegalArgumentException("Value has no concrete kind");
        }
    }

    private static String requireBlobId(final String blobId) {
        if (blobId == null || blobId.isEmpty()) {
            throw new IllegalArgumentException("blob ID is required");
        }
        return blobId;
    }

    private static String cacheKey(final PendingBlob blob) {
        return blob.flowId.length() + ":" + blob.flowId + blob.key.id;
    }

    private static void addValues(final List<Value> values, final List<KV> entries) {
        for (KV entry : entries) {
            values.add(entry.getValue());
        }
    }

    private static final class BlobKey {
        private final String id;
        private final boolean object;

        private BlobKey(final String id, final boolean object) {
            this.id = id;
            this.object = object;
        }

        private boolean isHardDelete() {
            return id.startsWith("hd/") || id.startsWith("hd1|");
        }

        @Override
        public boolean equals(final Object other) {
            if (!(other instanceof BlobKey)) {
                return false;
            }
            final BlobKey key = (BlobKey) other;
            return object == key.object && id.equals(key.id);
        }

        @Override
        public int hashCode() {
            return 31 * id.hashCode() + (object ? 1 : 0);
        }
    }

    private static final class PendingBlob {
        private final String flowId;
        private final BlobKey key;
        private final Value request;
        private final List<Integer> indexes = new ArrayList<Integer>();
        private Value hydrated;

        private PendingBlob(final String flowId, final BlobKey key, final Value request) {
            this.flowId = flowId;
            this.key = key;
            this.request = request;
        }
    }
}
