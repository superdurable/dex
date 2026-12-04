# Copyright (c) 2022-2026 Super Durable, Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Runs the ClaimDecisionFlow Steps with RPCs that let a test control what arbitration sees."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from dex import Context, RPCResult, rpc

from dex_examples.patterns.locked_decision_rounds.claim_decision_flow import (
    ClaimDecisionFlow,
    ClaimWithdrawal,
    ReviewerDecision,
)

HELD_WITHDRAWAL_TIMEOUT_SECONDS = 60


@dataclass(frozen=True)
class ProbeClaimEvent:
    """One submission of submit_probe_claim_events."""

    withdrawal: ClaimWithdrawal | None = None
    decision: ReviewerDecision | None = None


class HeldWithdrawal:
    """Lets a test hold a withdrawal RPC inside the round's locks."""

    def __init__(self) -> None:
        self.entered = asyncio.Event()
        self.released = asyncio.Event()


HELD_WITHDRAWAL = HeldWithdrawal()


class ClaimDecisionProbeFlow(ClaimDecisionFlow):
    @rpc
    def submit_probe_claim_events(
        self, context: Context, events: list[ProbeClaimEvent]
    ) -> RPCResult[list[str]]:
        """Admits every event in order, in one commit."""
        outcomes: list[str] = []
        for event in events:
            if event.withdrawal is not None:
                result = self.submit_claim_withdrawal(context, event.withdrawal)
            else:
                assert event.decision is not None
                result = self.submit_reviewer_decision(context, event.decision)
            outcomes.append(result.output)
        return RPCResult(outcomes)

    @rpc
    async def submit_claim_withdrawal_when_released(
        self, context: Context, withdrawal: ClaimWithdrawal
    ) -> RPCResult[str]:
        """Holds the round's locks until the test releases it."""
        HELD_WITHDRAWAL.entered.set()
        await asyncio.wait_for(HELD_WITHDRAWAL.released.wait(), HELD_WITHDRAWAL_TIMEOUT_SECONDS)
        return self.submit_claim_withdrawal(context, withdrawal)
