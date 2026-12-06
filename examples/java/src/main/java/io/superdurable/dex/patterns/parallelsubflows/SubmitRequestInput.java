/*
 * Copyright (c) 2022-2026 Super Durable, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

package io.superdurable.dex.patterns.parallelsubflows;

public final class SubmitRequestInput {
    public String request;
    public String[] parentIds;
    public boolean waitForCapacity;

    public SubmitRequestInput() {}

    public SubmitRequestInput(final String request, final String[] parentIds) {
        this(request, parentIds, false);
    }

    SubmitRequestInput(final String request, final String[] parentIds, final boolean waitForCapacity) {
        this.request = request;
        this.parentIds = parentIds;
        this.waitForCapacity = waitForCapacity;
    }
}
