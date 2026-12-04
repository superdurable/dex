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

import {
  jsonCodec,
  rpc,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type RPCResult,
  type StepList,
} from "@superdurable/dex";

import {
  ClaimDecisionFlow,
  claimDecisionFlow,
  type ClaimReview,
  type ClaimWithdrawal,
  type ReviewerDecision,
} from "../../src/patterns/locked-decision-rounds/claim-decision-flow.js";
import { HeldOfferResponse } from "./offer-response-window-probe-flow.js";

/** One submission of submitProbeClaimEvents. */
export interface ProbeClaimEvent {
  readonly withdrawal?: ClaimWithdrawal;
  readonly decision?: ReviewerDecision;
}

let heldWithdrawal: HeldOfferResponse | undefined;

/** Creates fresh held-withdrawal state; call it before invoking the held RPC. */
export function holdNextClaimWithdrawal(): HeldOfferResponse {
  heldWithdrawal = new HeldOfferResponse();
  return heldWithdrawal;
}

/**
 * Runs the ClaimDecisionFlow Steps with RPCs that admit several events in one
 * commit, or hold the round's locks, so a test controls what arbitration sees.
 */
export class ClaimDecisionProbeFlow implements Flow<ClaimReview> {
  private readonly claimDecision = new ClaimDecisionFlow();

  public getFlowType(): string {
    return "ClaimDecisionProbeFlow";
  }

  public getSteps(): StepList<ClaimReview> {
    return this.claimDecision.getSteps();
  }

  public getPersistenceSchema(): PersistenceSchema {
    return this.claimDecision.getPersistenceSchema();
  }

  /** Admits every event in order, in one commit. */
  @rpc({
    inputCodec: jsonCodec<ProbeClaimEvent[]>({ typeName: "ProbeClaimEvents" }),
    outputCodec: jsonCodec<string[]>({ typeName: "ProbeClaimOutcomes" }),
  })
  public submitProbeClaimEvents(context: Context, events: ProbeClaimEvent[]): RPCResult<string[]> {
    const outcomes = events.map((event) => {
      const result =
        event.withdrawal !== undefined
          ? claimDecisionFlow.submitClaimWithdrawal(context, event.withdrawal)
          : claimDecisionFlow.submitReviewerDecision(context, event.decision!);
      return result.output as string;
    });
    return { output: outcomes };
  }

  /** Holds the round's locks until the test releases it. */
  @rpc({
    inputCodec: jsonCodec<ClaimWithdrawal>({ typeName: "ClaimWithdrawal" }),
    outputCodec: stringCodec,
  })
  public async submitClaimWithdrawalWhenReleased(
    context: Context,
    withdrawal: ClaimWithdrawal,
  ): Promise<RPCResult<string>> {
    const held = heldWithdrawal;
    if (held === undefined) {
      throw new Error("no held withdrawal is set");
    }
    held.enter();
    await held.released;
    return claimDecisionFlow.submitClaimWithdrawal(context, withdrawal);
  }
}

export const claimDecisionProbeFlow = new ClaimDecisionProbeFlow();
