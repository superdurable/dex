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

"""Approves or rejects a refund that waits for the manager: decide FLOW_ID approve|reject REASON."""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

from dex import (
    AsyncClient,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    RpcLockConflictError,
    WorkerInvocationError,
)

from dex_examples.products.refund_durable_timers.refund_settings import (
    new_presenter_client,
    new_refund_timers_flow,
    open_cache,
)
from dex_examples.products.refund_durable_timers.refund_timers_flow import (
    CASE_STATUS,
    DecisionReason,
    RefundDurableTimersFlow,
)


class RefundApprovalClosedError(RuntimeError):
    """Raised when a manager decides a refund whose Flow has already closed.

    Attributes:
        case_status: The case-status the closed refund ended with.
    """

    def __init__(self, case_status: str) -> None:
        super().__init__(f"the approval is closed; the refund ended as {case_status}")
        self.case_status = case_status


async def invoke_manager_decision(
    client: AsyncClient,
    flow: RefundDurableTimersFlow,
    flow_id: str,
    decision: str,
    reason: str,
) -> None:
    """Approves or rejects the refund; returns only when the decision was recorded.

    Raises:
        WorkerInvocationError: The open refund refused the decision, such as after its deadline.
        RefundApprovalClosedError: The refund's Flow has already closed.
        FlowNotFoundError: No refund Flow with this ID ever existed.
        RpcLockConflictError: The case is changing stage; the call recorded nothing.
    """
    decide_rpc = flow.approve_refund if decision == "approve" else flow.reject_refund
    try:
        await client.invoke_rpc(decide_rpc, flow_id, DecisionReason(reason))
        return
    except FlowClosingError:
        pass
    except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
        # Dex refuses RPCs of a closed Flow before the handler runs; a missing Flow raises here.
        info = await client.describe_flow(flow_id)
        if info.status is FlowStatus.RUNNING:
            raise
    status = (await client.get_attributes(flow_id, CASE_STATUS)).get(CASE_STATUS)
    raise RefundApprovalClosedError(status or "unknown")


async def send_manager_decision(flow_id: str, decision: str, reason: str) -> None:
    flow = new_refund_timers_flow()
    cache = open_cache(Path(".dex-blob-cache/refund-durable-timers-client"))
    client = new_presenter_client(flow, cache)
    try:
        await invoke_manager_decision(client, flow, flow_id, decision, reason)
        print(f"Refund {flow_id}: {decision} recorded.", flush=True)
    except RpcLockConflictError:
        sys.exit(f"Refund {flow_id}: the case is changing stage; try again.")
    except WorkerInvocationError as error:
        sys.exit(f"Refund {flow_id}: {decision} refused: {error.worker_error_detail}")
    except RefundApprovalClosedError as error:
        sys.exit(f"Refund {flow_id}: {decision} refused: {error}")
    except FlowNotFoundError:
        sys.exit(f"Refund {flow_id}: no such refund.")
    finally:
        await client.close()
        cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Approve or reject a refund.")
    parser.add_argument("flow_id")
    parser.add_argument("decision", choices=("approve", "reject"))
    parser.add_argument("reason")
    arguments = parser.parse_args()
    asyncio.run(send_manager_decision(arguments.flow_id, arguments.decision, arguments.reason))


if __name__ == "__main__":
    main()
