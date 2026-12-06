# Portions of this file are derived from indeedeng/iwf-java-sdk.
# Those portions are licensed under the Apache License, Version 2.0.
# See LICENSES/Apache-2.0.txt and LEGACY_NOTICES.md.
#
# Modifications Copyright (c) 2026 Super Durable, Inc.
#
# Modifications are licensed under the Sustainable Use License 1.0.
# Third-Party Materials remain under the Apache License, Version 2.0.
# See LICENSE and LEGACY_NOTICES.md.

from __future__ import annotations

import os
import time
from collections.abc import Iterator
from contextlib import contextmanager
from typing import cast

import grpc
from dex.dexpb import dex_pb2 as pb
from dex.dexpb import dex_pb2_grpc as pb_grpc


@contextmanager
def open_flow_service_client() -> Iterator[pb_grpc.FlowServiceStub]:
    server_address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    with grpc.insecure_channel(server_address) as channel:
        yield pb_grpc.FlowServiceStub(channel)  # type: ignore[no-untyped-call]


def await_live_worker_failure(
    flow_id: str,
    run_id: str,
    *,
    timeout_seconds: float = 6.0,
) -> pb.StepMethodFailure:
    with open_flow_service_client() as client:
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            response = client.GetFlowState(
                pb.GetFlowStateRequest(flow_id=flow_id, run_id=run_id)
            )
            for step in response.active_step_executions:
                if step.HasField(
                    "last_failure_info"
                ) and step.last_failure_info.HasField("details"):
                    return cast(pb.StepMethodFailure, step.last_failure_info)
            time.sleep(0.05)
    raise AssertionError("active Step did not expose retry failure")


def await_graceful_completion_condition_waiting(
    flow_id: str,
    *,
    timeout_seconds: float = 10.0,
) -> None:
    with open_flow_service_client() as client:
        deadline = time.monotonic() + timeout_seconds
        while time.monotonic() < deadline:
            response = client.GetFlowState(pb.GetFlowStateRequest(flow_id=flow_id))
            for step in response.active_step_executions:
                if (
                    step.phase == pb.ACTIVE_STEP_PHASE_WAITING
                    and len(step.waiting_condition.graceful_completion_conditions) == 1
                ):
                    return
            time.sleep(0.05)
    raise AssertionError("no Step waits on the graceful completion condition")


def assert_worker_failure_stack_trace(
    failure: pb.StepMethodFailure,
    expected_detail: str,
) -> None:
    assert failure.attempt == 1
    assert failure.details.original_worker_error_detail == expected_detail
    stack_trace = failure.details.original_worker_error_stack_trace
    assert stack_trace
    assert expected_detail in stack_trace
