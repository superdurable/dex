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

import io.grpc.Status;
import io.superdurable.dex.exceptions.DexServiceException;

import java.util.logging.Level;
import java.util.logging.Logger;

final class RpcFailureLog {
    private RpcFailureLog() {
    }

    static void log(final Logger logger, final Level level, final String message,
            final Throwable failure) {
        final Status.Code code = failure instanceof DexServiceException
                ? ((DexServiceException) failure).getCode() : Status.fromThrowable(failure).getCode();
        switch (code) {
            case UNAUTHENTICATED:
                logger.log(level, message + ": UNAUTHENTICATED: Check the credentials configured for Dex.");
                break;
            case PERMISSION_DENIED:
                logger.log(level, message + ": PERMISSION_DENIED: Check that the credentials have permission for this Dex operation.");
                break;
            default:
                logger.log(level, message, failure);
        }
    }
}
