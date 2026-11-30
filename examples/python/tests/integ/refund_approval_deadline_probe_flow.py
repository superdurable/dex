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

"""The refund Flow with one extra approve RPC that a test can hold inside the case-status lock."""

from __future__ import annotations

import asyncio

from dex import Context, rpc

from dex_examples.products.refund_durable_timers.refund_timers_flow import (
    CASE_STATUS,
    DecisionReason,
    ManagerDecision,
    RefundDurableTimersFlow,
)

HELD_APPROVAL_TIMEOUT_SECONDS = 60


class HeldApproval:
    """Lets a test hold an approve RPC inside the case-status lock."""

    def __init__(self) -> None:
        self.entered = asyncio.Event()
        self.released = asyncio.Event()


HELD_APPROVAL = HeldApproval()


class RefundApprovalDeadlineProbeFlow(RefundDurableTimersFlow):
    @rpc(lock_attributes=(CASE_STATUS.lock(),))
    async def approve_refund_when_released(self, context: Context, input: DecisionReason) -> None:
        """Approves like approve_refund, after the test releases the held lock."""
        HELD_APPROVAL.entered.set()
        await asyncio.wait_for(HELD_APPROVAL.released.wait(), HELD_APPROVAL_TIMEOUT_SECONDS)
        self._decide(context, ManagerDecision(approved=True, reason=input.reason))
