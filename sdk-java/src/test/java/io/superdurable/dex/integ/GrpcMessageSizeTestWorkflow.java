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

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;

import java.util.Arrays;
import java.util.List;

class GrpcMessageSizeTestWorkflow implements Flow<Void> {
    static final int ATTRIBUTE_BYTES = 12 << 20;
    final Attribute<String> first = Attribute.define("message-size-first", String.class);
    final Attribute<String> second = Attribute.define("message-size-second", String.class);
    final Attribute<String> third = Attribute.define("message-size-third", String.class);
    private final List<Attribute<String>> attributes = Arrays.asList(first, second, third);

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(first, second, third);
    }

    @RPC
    public void writeLargeAttribute(final Context context, final Integer index) {
        final char[] payload = new char[ATTRIBUTE_BYTES];
        Arrays.fill(payload, (char) ('a' + index));
        attributes.get(index).set(context, new String(payload));
    }

    @RPC
    public RPCResult<Integer> sumAttributeLengths(final Context context) {
        int total = 0;
        for (Attribute<String> attribute : attributes) {
            total += attribute.get(context).length();
        }
        return RPCResult.of(total);
    }

    @RPC
    public RPCResult<Integer> measurePayload(final Context context, final String payload) {
        return RPCResult.of(payload.length());
    }
}
