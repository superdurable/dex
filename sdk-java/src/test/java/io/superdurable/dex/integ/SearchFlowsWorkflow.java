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
import io.superdurable.dex.AttributeIndex;
import io.superdurable.dex.AttributeMap;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;

final class SearchFlowsWorkflow implements Flow<String> {
    static final String KEYWORD_KEY = "CustomKeywordField";
    static final String MAP_KEYWORD_KEY = "InitialMapKeyword";

    final Attribute<String> keyword = Attribute.define(
            KEYWORD_KEY,
            String.class,
            new AttributeIndex(AttributeIndex.Type.KEYWORD));
    final AttributeMap<String> keywords = AttributeMap.define(
            "keywords",
            String.class,
            new AttributeIndex(AttributeIndex.Type.KEYWORD, MAP_KEYWORD_KEY));
    private final IndexStep start = new IndexStep();

    @Override
    public StepList<String> getSteps() {
        return StepList.startStep(start);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(keyword, keywords);
    }

    final class IndexStep implements Step<String> {
        @Override
        public Class<String> getInputType() {
            return String.class;
        }

        @Override
        public StepDecision execute(final Context context, final String input) {
            keyword.set(context, input);
            return StepDecision.gracefulComplete(input);
        }
    }
}
