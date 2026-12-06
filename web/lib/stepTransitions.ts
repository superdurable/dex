// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import { InternalTimerStatus, type ActiveStepExecution } from './types';

export function soonestPendingStepTimer(step: ActiveStepExecution, afterMs = 0) {
  if (step.phase !== 'Waiting') return undefined;
  let soonest: { conditionId: string; firesAtMs: number } | undefined;
  for (const timer of step.timers) {
    if (timer.status !== InternalTimerStatus.Pending
      && timer.status !== `${InternalTimerStatus.Pending}`
      && timer.status !== 'INTERNAL_TIMER_STATUS_PENDING') continue;
    const firesAtMs = Number(timer.firingUnixTimestampSeconds) * 1000;
    if (!Number.isFinite(firesAtMs) || firesAtMs <= afterMs) continue;
    if (!soonest || firesAtMs < soonest.firesAtMs) {
      soonest = { conditionId: String(timer.conditionId ?? ''), firesAtMs };
    }
  }
  return soonest;
}

export function nextStepTransitionAt(activeSteps: readonly ActiveStepExecution[], afterMs: number): number | undefined {
  let soonest = Infinity;
  for (const step of activeSteps) {
    soonest = Math.min(soonest, soonestPendingStepTimer(step, afterMs)?.firesAtMs ?? Infinity);
    for (const invocation of [step.waitForInvocation, step.executeInvocation]) {
      const backoffEnds = invocation?.backoffFiresAtTime;
      if (typeof backoffEnds !== 'string') continue;
      const firesAtMs = Date.parse(backoffEnds);
      if (firesAtMs > afterMs) soonest = Math.min(soonest, firesAtMs);
    }
  }
  return Number.isFinite(soonest) ? soonest : undefined;
}
