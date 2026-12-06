// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use dex_sdk::*;

struct MovementFailureFlow;

impl Flow for MovementFailureFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&StartStep)
            .and(&TargetStep)
            .and(&RecoveryStep)
    }
}

fn work_step_options() -> StepOptions<()> {
    StepOptions::new().on_execute_failure_proceed_to(&RecoveryStep)
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Starts the work Step with a recovery route."
struct StartStep;

impl Step for StartStep {
    type Input = ();

    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let options = work_step_options();
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &TargetStep,
            (),
            options,
        )]))
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().on_execute_failure_proceed_to(&TargetStep)
    }
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Performs the work."
struct TargetStep;

impl Step for TargetStep {
    type Input = ();

    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Recovers from a failed attempt."
struct RecoveryStep;

impl Step for RecoveryStep {
    type Input = ();

    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::dead_end())
    }
}
