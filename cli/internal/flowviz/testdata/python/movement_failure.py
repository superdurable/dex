# Copyright (c) 2026 Super Durable, Inc.
#
# Licensed under the Sustainable Use License 1.0.
# You may not use this file except in compliance with the License.
# See the LICENSE file in the repository root.
#
# SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

from dex import Flow, Step, StepList, StepMovement, StepOptions, dead_end, go_to_many

def work_step_options():
    return StepOptions().on_execute_failure_proceed_to(RecoveryStep)

# dex:group group-id:work group-label:"Work"
# dex:explanation text:"Starts the work Step with a recovery route."
class StartStep(Step[str]):
    def execute(self, context, step_input: str):
        options = work_step_options()
        return go_to_many(StepMovement.of(TargetStep, step_input, options=options))

    def get_step_options(self):
        return StepOptions().on_execute_failure_proceed_to(TargetStep)

# dex:group group-id:work group-label:"Work"
# dex:explanation text:"Performs the work."
class TargetStep(Step[str]):
    def execute(self, context, step_input: str):
        return dead_end()

# dex:group group-id:work group-label:"Work"
# dex:explanation text:"Recovers from a failed attempt."
class RecoveryStep(Step[str]):
    def execute(self, context, step_input: str):
        return dead_end()

class MovementFailureFlow(Flow[str]):
    def get_steps(self):
        return StepList.start_step(StartStep()).other_steps(TargetStep(), RecoveryStep())
