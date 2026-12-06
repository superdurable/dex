// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { ExecuteFailure, StepList, StepMovement, deadEnd, goToMany, stringCodec, type Context, type Flow, type Step, type StepOptions } from "@superdurable/dex";

function workStepOptions(): StepOptions {
  return { executeFailure: ExecuteFailure.proceedTo(RecoveryStep) };
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Starts the work Step with a recovery route."
class StartStep implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return "StartStep"; }

  execute(_context: Context, input: string) {
    const options = workStepOptions();
    return goToMany(StepMovement.of(TargetStep, input, options));
  }

  getStepOptions(): StepOptions {
    return { executeFailure: ExecuteFailure.proceedTo(TargetStep) };
  }
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Performs the work."
class TargetStep implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return "TargetStep"; }
  execute(_context: Context, _input: string) { return deadEnd(); }
}

// dex:group group-id:work group-label:"Work"
// dex:explanation text:"Recovers from a failed attempt."
class RecoveryStep implements Step<string> {
  readonly inputCodec = stringCodec;
  getStepType() { return "RecoveryStep"; }
  execute(_context: Context, _input: string) { return deadEnd(); }
}

export class MovementFailureFlow implements Flow<string> {
  getFlowType() { return "MovementFailureFlow"; }

  getSteps() {
    return StepList.startStep(new StartStep()).otherSteps(new TargetStep(), new RecoveryStep());
  }
}
