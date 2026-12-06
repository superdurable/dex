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

import io.grpc.CallOptions;
import io.grpc.Channel;
import io.grpc.ClientCall;
import io.grpc.ClientInterceptor;
import io.grpc.ManagedChannelBuilder;
import io.grpc.MethodDescriptor;
import io.grpc.Status;
import io.grpc.StatusRuntimeException;
import io.grpc.protobuf.StatusProto;

import java.util.Locale;

final class GrpcMessageLimits {
    private static final int DEFAULT_RECEIVE_BYTES = 32 << 20;
    private static final String[] SIZE_DIAGNOSTICS = {
        "message larger than max",
        "message after decompression larger than max",
        "message too large",
        "message with a size larger than",
        "decompresses to a size larger than",
        "message length too large",
        "exceeded while decompressing message",
        "cannot return body with more than 4gb of data",
        "message exceeds maximum size"
    };

    private GrpcMessageLimits() {
    }

    static ManagedChannelBuilder<?> configureChannel(
            final ManagedChannelBuilder<?> builder, final int configuredBytes) {
        builder.maxInboundMessageSize(configuredBytes == 0 ? DEFAULT_RECEIVE_BYTES : configuredBytes);
        if (configuredBytes > 0) {
            builder.intercept(new OutboundLimit(configuredBytes));
        }
        return builder;
    }

    static int validateConfiguredBytes(final int bytes) {
        if (bytes < 0) {
            throw new IllegalArgumentException("grpcMaxMessageBytes must not be negative");
        }
        return bytes;
    }

    static boolean isMessageSizeError(final StatusRuntimeException failure) {
        final Status.Code code = failure.getStatus().getCode();
        final String description = failure.getStatus().getDescription();
        if ((code != Status.Code.RESOURCE_EXHAUSTED && code != Status.Code.OUT_OF_RANGE)
                || description == null) {
            return false;
        }
        final String message = description.toLowerCase(Locale.ROOT);
        for (String diagnostic : SIZE_DIAGNOSTICS) {
            if (message.contains(diagnostic)) {
                try {
                    final com.google.rpc.Status status = StatusProto.fromThrowable(failure);
                    return status == null || status.getDetailsCount() == 0;
                } catch (IllegalArgumentException malformedStatus) {
                    return false;
                }
            }
        }
        return false;
    }

    private static final class OutboundLimit implements ClientInterceptor {
        private final int bytes;

        private OutboundLimit(final int bytes) {
            this.bytes = bytes;
        }

        @Override
        public <Request, Response> ClientCall<Request, Response> interceptCall(
                final MethodDescriptor<Request, Response> method,
                final CallOptions options,
                final Channel next) {
            return next.newCall(method, options.withMaxOutboundMessageSize(bytes));
        }
    }
}
