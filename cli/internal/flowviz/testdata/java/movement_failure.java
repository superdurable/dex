/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Sustainable Use License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0
 */

import io.superdurable.dex.*;

class MovementFailureFlow implements Flow<String> {
    public StepList<String> getSteps() {
        return StepList.startStep(new StartStep()).otherSteps(new TargetStep(), new RecoveryStep());
    }

    // dex:group group-id:work group-label:"Work"
    // dex:explanation text:"Starts the work Step with a recovery route."
    static class StartStep implements Step<String> {
        public Class<String> getInputType() { return String.class; }

        public StepDecision execute(Context context, String input) {
            var options = workStepOptions();
            return StepDecision.goToMany(StepMovement.of(TargetStep.class, input, options));
        }

        public StepOptions getStepOptions() {
            return StepOptions.newBuilder().onExecuteFailureProceedTo(TargetStep.class).build();
        }

        private StepOptions workStepOptions() {
            return StepOptions.newBuilder().onExecuteFailureProceedTo(RecoveryStep.class).build();
        }
    }

    // dex:group group-id:work group-label:"Work"
    // dex:explanation text:"Performs the work."
    static class TargetStep implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepDecision execute(Context context, String input) { return StepDecision.deadEnd(); }
    }

    // dex:group group-id:work group-label:"Work"
    // dex:explanation text:"Recovers from a failed attempt."
    static class RecoveryStep implements Step<String> {
        public Class<String> getInputType() { return String.class; }
        public StepDecision execute(Context context, String input) { return StepDecision.deadEnd(); }
    }
}
