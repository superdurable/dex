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

from __future__ import annotations

import asyncio
from collections.abc import Callable
from datetime import datetime, timedelta, timezone

import pytest
from dex_examples.app import ExampleApp
from dex_examples.config import start_options
from dex_examples.patterns.entity_store.user_profile import (
    UserProfile,
    UserProfileMetadata,
)
from dex_examples.patterns.entity_store.user_profile_flow import STORE_NAME
from dex_examples.patterns.parallel_subflows.models import (
    MAX_BUFFERED_REQUESTS,
    ParentInput,
    SubmitRequestInput,
)
from dex_examples.patterns.parallel_subflows.submit_request_flow import (
    ADMISSION_TIMER_ID,
)
from dex_examples.patterns.fail_fast.expense_reimbursement_flow import (
    PAYOUT_OUTCOME,
    ExpenseClaim,
    PayoutOutcome,
)
from dex_examples.patterns.polling.job_service import JobState
from dex_examples.patterns.polling.polling_flow import JOB_PROGRESS
from dex_examples.patterns.polling_with_timer.polling_with_timer_flow import (
    POLL_INTERVAL_TIMER_ID,
)
from dex_examples.patterns.recovery.failure_recovery_workflow_input import (
    FailureRecoveryWorkflowInput,
)
from dex_examples.patterns.cron.cron_schedule_flow import (
    CronScheduleInput,
    Interval,
    IntervalUnit,
)
from dex_examples.patterns.wait_for_step_completion.job_seeker_data import (
    JobSeekerData,
)
from tests.integ.conftest import (
    LONG_WAIT_TIMEOUT,
    WAIT_TIMEOUT,
    wait_until,
)

from dex import (
    ActiveStepExecutionPhase,
    AsyncClient,
    AsyncContext,
    Context,
    DexServiceError,
    FlowConfig,
    FlowStatus,
    RetryPolicy,
    StartFlowOptions,
    StepDecision,
    StepExecutionId,
    StepOptions,
    TimerId,
    WaitForStepCompletionOptions,
    graceful_complete,
)

pytestmark = pytest.mark.integ


async def test_cron_schedule_completes(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("cron-schedule")
    await client.start_flow(
        app.cron_schedule,
        flow_id,
        CronScheduleInput(Interval(1, IntervalUnit.MINUTE), 2),
        StartFlowOptions(),
    )
    await client.invoke_rpc(app.cron_schedule.trigger_now, flow_id, 2)
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status == FlowStatus.COMPLETED


async def test_drain_internal_channels(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("drain-internal")
    await client.start_flow(
        app.drain_internal,
        flow_id,
        "documentId-0",
        start_options(),
    )
    await client.wait_for_flow(flow_id, WAIT_TIMEOUT)


async def test_draining_channel_for_external_publishing(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    flow_id = new_flow_id("drain-external")
    first_message = f"first message for {flow_id}"
    barrier = _FirstMessageExecutionBarrier(
        first_message, app.drain_external.process_message.execute
    )
    monkeypatch.setattr(app.drain_external.process_message, "execute", barrier.execute)
    run_id = await client.start_flow(
        app.drain_external,
        flow_id,
        first_message,
        start_options(),
    )
    try:
        assert run_id
        await asyncio.wait_for(barrier.started.wait(), WAIT_TIMEOUT.total_seconds())
        await client.invoke_rpc(
            app.drain_external.publish_external_channel_message,
            flow_id,
            "message from test",
        )
    finally:
        barrier.release.set()
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.COMPLETED
    assert barrier.execution_count == 2


class _FirstMessageExecutionBarrier:
    def __init__(
        self, first_message: str, execute: Callable[[Context, str], StepDecision]
    ) -> None:
        self.first_message = first_message
        self.original_execute = execute
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.execution_count = 0

    async def execute(self, context: Context, input: str) -> StepDecision:
        self.execution_count += 1
        if input == self.first_message:
            self.started.set()
            await asyncio.wait_for(self.release.wait(), WAIT_TIMEOUT.total_seconds())
        return self.original_execute(context, input)


async def test_manual_recovery_retry_completes(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("manual-recovery")
    await client.start_flow(app.manual_recovery, flow_id, True, start_options())
    await client.invoke_rpc(app.manual_recovery.retry, flow_id)
    output = (await client.wait_for_flow(flow_id, WAIT_TIMEOUT)).single_output(str)
    assert output == "work completed"


async def test_parallel_step_variants(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    cases = (
        ("static", app.static_parallel, "work"),
        ("dynamic", app.dynamic_parallel, 3),
        ("await", app.await_parallel, 3),
        ("first-win", app.first_win_parallel, 3),
    )
    for name, flow, input_value in cases:
        flow_id = new_flow_id(f"parallel-{name}")
        await client.start_flow(flow, flow_id, input_value, start_options())
        await client.wait_for_flow(flow_id, WAIT_TIMEOUT)


async def test_polling_streams_job_progress_and_completes_with_job_result(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-polling")
    await client.start_flow(app.polling, flow_id, None, start_options())

    queued = await client.read_stream(flow_id, JOB_PROGRESS, "", WAIT_TIMEOUT)
    assert queued.value.state is JobState.QUEUED
    running = await client.read_stream(
        flow_id, JOB_PROGRESS, queued.resume_token, WAIT_TIMEOUT
    )
    assert running.value.state is JobState.RUNNING

    app.polling_jobs.complete_job(flow_id)
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.COMPLETED
    assert result.single_output(str) == f"artifact for {flow_id}"


# Mirrors the example's round limit.
POLLING_WITH_TIMER_MAX_ROUNDS = 60


async def skip_poll_interval_timer(client: AsyncClient, flow_id: str, round_number: int) -> None:
    async def is_interval_timer_skipped() -> bool:
        try:
            await client.skip_timer(
                flow_id,
                StepExecutionId("CheckJobStatus", round_number),
                TimerId(condition_id=POLL_INTERVAL_TIMER_ID),
            )
        except DexServiceError:
            return False
        return True

    await wait_until(
        f"the interval Timer of round {round_number} to be skipped", is_interval_timer_skipped
    )


async def complete_job_when_started(app: ExampleApp, flow_id: str) -> None:
    async def is_job_completed() -> bool:
        try:
            app.polling_jobs.complete_job(flow_id)
        except LookupError:
            return False
        return True

    await wait_until("StartJob to start the job", is_job_completed)


async def test_polling_with_timer_moves_to_the_next_round_while_the_job_runs(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-polling-with-timer")
    app.polling_jobs.keep_job_running(flow_id)
    await client.start_flow(app.polling_with_timer, flow_id, None, start_options())

    await skip_poll_interval_timer(client, flow_id, 1)

    async def is_first_round_checked() -> bool:
        return app.polling_jobs.count_status_checks(flow_id) == 1

    await wait_until("round 1 to check the running job", is_first_round_checked)
    app.polling_jobs.complete_job(flow_id)
    await skip_poll_interval_timer(client, flow_id, 2)

    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.COMPLETED
    assert result.single_output(str) == f"artifact for {flow_id}"
    assert app.polling_jobs.count_status_checks(flow_id) == 2


async def test_polling_with_timer_fails_after_the_maximum_rounds(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-polling-with-timer-rounds")
    app.polling_jobs.keep_job_running(flow_id)
    await client.start_flow(app.polling_with_timer, flow_id, None, start_options())

    for round_number in range(1, POLLING_WITH_TIMER_MAX_ROUNDS + 1):
        await skip_poll_interval_timer(client, flow_id, round_number)

    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.FAILED
    assert f"did not finish in {POLLING_WITH_TIMER_MAX_ROUNDS} rounds" in (
        result.error_message or ""
    )
    assert app.polling_jobs.count_status_checks(flow_id) == POLLING_WITH_TIMER_MAX_ROUNDS


async def test_polling_with_timer_retries_a_transient_status_failure(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-polling-with-timer-retry")
    app.polling_jobs.fail_next_status_checks(flow_id, 1)
    await client.start_flow(app.polling_with_timer, flow_id, None, start_options())
    await complete_job_when_started(app, flow_id)

    await skip_poll_interval_timer(client, flow_id, 1)
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.COMPLETED
    assert app.polling_jobs.count_status_checks(flow_id) == 2


async def test_polling_with_timer_records_the_failure_when_retries_run_out(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-polling-with-timer-recovery")
    app.polling_jobs.fail_next_status_checks(flow_id, 3)
    await client.start_flow(app.polling_with_timer, flow_id, None, start_options())
    await complete_job_when_started(app, flow_id)

    await skip_poll_interval_timer(client, flow_id, 1)
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.FAILED
    assert f"checking job {flow_id} failed" in (result.error_message or "")
    assert app.polling_jobs.count_status_checks(flow_id) == 3


async def test_failure_recovery(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("recovery")
    await client.start_flow(
        app.failure_recovery,
        flow_id,
        FailureRecoveryWorkflowInput("widget", 2),
        start_options(),
    )
    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.FAILED
    assert "Failed to process transaction" in (result.error_message or "")


async def test_fail_fast_routes_a_rejected_bank_account_after_one_attempt(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    retry = app.expense_reimbursement.submit_payout.get_step_options().execute_retry
    assert retry is not None and retry.total_duration == timedelta(hours=1)
    # The full-width digits are not ASCII, so the provider rejects them too.
    for bank_account in ("not-a-bank-account", "１２３４５６７８"):
        flow_id = new_flow_id("pattern-fail-fast")
        await client.start_flow(
            app.expense_reimbursement,
            flow_id,
            ExpenseClaim(12_000, bank_account),
            start_options(),
        )

        result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
        assert result.status is FlowStatus.COMPLETED
        assert result.single_output(str) == "rejected: bank account is invalid"
        values = await client.get_attributes(flow_id, PAYOUT_OUTCOME)
        assert values.get(PAYOUT_OUTCOME) == PayoutOutcome(
            "REJECTED", "bank account is invalid", 1
        )
        assert app.payment_provider.count_submissions(flow_id) == 1


async def test_fail_fast_retries_a_provider_timeout(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("pattern-fail-fast")
    await client.start_flow(
        app.expense_reimbursement,
        flow_id,
        ExpenseClaim(12_000, "12345678"),
        start_options(),
    )

    result = await client.wait_for_flow(flow_id, WAIT_TIMEOUT)
    assert result.status is FlowStatus.COMPLETED
    assert result.single_output(str) == f"payout-{flow_id}"
    values = await client.get_attributes(flow_id, PAYOUT_OUTCOME)
    assert values.get(PAYOUT_OUTCOME) == PayoutOutcome("PAID", f"payout-{flow_id}", 2)
    assert app.payment_provider.count_submissions(flow_id) == 2


async def test_reminder_opt_out(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("reminder")
    await client.start_flow(app.reminder, flow_id, None, start_options())
    await client.invoke_rpc(app.reminder.opt_out_reminders, flow_id)
    await client.wait_for_flow(flow_id, WAIT_TIMEOUT)


async def test_inactiveness_tracker_timer(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("inactiveness-tracker-timer")
    await client.start_flow(app.inactiveness_tracker, flow_id, None, start_options())
    await client.invoke_rpc(app.inactiveness_tracker.record_activity, flow_id)


async def test_basic_parallel_subflows(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("parallel-subflows-basic")
    await client.start_flow(app.basic_subflows, flow_id, ["one", "two"], start_options())
    result = await client.wait_for_flow(flow_id, LONG_WAIT_TIMEOUT)
    assert result.status == FlowStatus.COMPLETED


async def test_long_lived_parallel_subflows_stop(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    flow_id = new_flow_id("parallel-subflows-long-lived")
    barrier = _InitExecutionBarrier(app.long_live_subflows.init.execute)
    monkeypatch.setattr(app.long_live_subflows.init, "execute", barrier.execute)
    await client.start_flow(
        app.long_live_subflows,
        flow_id,
        ParentInput(["one", "two"], 2),
        start_options(),
    )
    try:
        # Stop commits while Init runs; Init must not reset Stopped afterwards.
        await asyncio.wait_for(barrier.started.wait(), WAIT_TIMEOUT.total_seconds())
        await client.invoke_rpc(app.long_live_subflows.stop, flow_id, None)
    finally:
        barrier.release.set()
    result = await client.wait_for_flow(flow_id, LONG_WAIT_TIMEOUT)
    assert result.status == FlowStatus.COMPLETED


class _InitExecutionBarrier:
    def __init__(self, execute: Callable[[Context, ParentInput], StepDecision]) -> None:
        self.original_execute = execute
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def execute(self, context: Context, input: ParentInput) -> StepDecision:
        self.started.set()
        await asyncio.wait_for(self.release.wait(), WAIT_TIMEOUT.total_seconds())
        return self.original_execute(context, input)


async def test_short_lived_parallel_subflows(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("parallel-subflows-short-lived")
    await client.start_flow(
        app.short_live_subflows,
        flow_id,
        ParentInput(["one", "two", "three"], 2),
        start_options(),
    )
    result = await client.wait_for_flow(flow_id, LONG_WAIT_TIMEOUT)
    assert result.status == FlowStatus.COMPLETED


async def test_back_pressure_queues_submission_after_retry_budget(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    parent_flow = app.short_live_subflows
    submit_flow = app.submit_subflow_request
    parent_id = new_flow_id("back-pressure-parent")
    submit_id = new_flow_id("back-pressure-submit")
    children = _BackPressureChildren()
    monkeypatch.setattr(app.parallel_subflow_child.do_work, "execute", children.execute)

    # Scale the four-hour retry budget down for this test.
    monkeypatch.setattr(
        submit_flow.submit,
        "get_step_options",
        lambda: StepOptions(
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                total_duration=timedelta(seconds=1),
            ),
        ),
    )
    await client.start_flow(
        parent_flow,
        parent_id,
        ParentInput(
            ["first", "second"] + ["buffered"] * (MAX_BUFFERED_REQUESTS - 1),
            concurrency=1,
        ),
        start_options(),
    )
    try:
        await asyncio.wait_for(
            children.first_started.wait(), WAIT_TIMEOUT.total_seconds()
        )
        assert not await client.invoke_rpc(parent_flow.send_request, parent_id, "probe")
        await client.start_flow(
            submit_flow, submit_id, SubmitRequestInput("submitted", [parent_id])
        )

        submit_step_type = submit_flow.submit.get_step_type()
        await wait_until(
            "the first admission Timer",
            lambda: _admission_waiting(client, submit_id, submit_step_type, 2),
        )
        next_admission = StepExecutionId(submit_step_type, 3)
        await wait_until(
            "the second admission Timer after the first one fires on a full buffer",
            lambda: _admission_waiting(client, submit_id, submit_step_type, 3),
        )
        assert not await client.invoke_rpc(parent_flow.send_request, parent_id, "probe")

        children.finish_first.set()
        await asyncio.wait_for(
            children.second_started.wait(), WAIT_TIMEOUT.total_seconds()
        )
        await client.skip_timer(
            submit_id, next_admission, TimerId(condition_id=ADMISSION_TIMER_ID)
        )
        result = await client.wait_for_flow(submit_id, WAIT_TIMEOUT)
        assert result.status is FlowStatus.COMPLETED
        assert result.single_output(str) == parent_id
    finally:
        children.finish_first.set()
        children.finish_second.set()

    await asyncio.wait_for(
        children.submitted_started.wait(), LONG_WAIT_TIMEOUT.total_seconds()
    )


async def _admission_waiting(
    client: AsyncClient, flow_id: str, step_type: str, execution_number: int
) -> bool:
    state = await client.get_flow_state(flow_id)
    return any(
        step.step_type == step_type
        and step.execution_number == execution_number
        and step.phase is ActiveStepExecutionPhase.WAITING
        and step.last_failure is None
        for step in state.active_step_executions
    )


class _BackPressureChildren:
    def __init__(self) -> None:
        self.first_started = asyncio.Event()
        self.finish_first = asyncio.Event()
        self.second_started = asyncio.Event()
        self.finish_second = asyncio.Event()
        self.submitted_started = asyncio.Event()

    async def execute(self, context: AsyncContext, request: str) -> StepDecision:
        if request == "first":
            self.first_started.set()
            await asyncio.wait_for(
                self.finish_first.wait(), LONG_WAIT_TIMEOUT.total_seconds()
            )
        if request == "second":
            self.second_started.set()
            await asyncio.wait_for(
                self.finish_second.wait(), LONG_WAIT_TIMEOUT.total_seconds()
            )
        if request == "submitted":
            self.submitted_started.set()
        return graceful_complete(request)


async def test_entity_store_profile_lifecycle(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("entity-store")
    profile = UserProfile(
        "Ada Lovelace",
        "ada@example.com",
        True,
        120,
        59.5,
        datetime(2026, 8, 11, 15, 30, tzinfo=timezone.utc),
        UserProfileMetadata("integration", ["example", "pro"]),
    )
    options = (
        StartFlowOptions(
            timeout=timedelta(hours=1),
            config_override=FlowConfig(attribute_store_names=[STORE_NAME]),
        )
        .with_attribute(app.user_profile.display_name, profile.display_name)
        .with_attribute(app.user_profile.email, profile.email)
        .with_attribute(app.user_profile.marketing_opt_in, profile.marketing_opt_in)
        .with_attribute(app.user_profile.credits, profile.credits)
        .with_attribute(app.user_profile.weight, profile.weight)
        .with_attribute(
            app.user_profile.last_logged_in_time, profile.last_logged_in_time
        )
        .with_attribute(app.user_profile.metadata, profile.metadata)
    )
    await client.start_flow(app.user_profile, flow_id, None, options)
    updated = UserProfile(
        "Ada Byron",
        "ada@example.com",
        False,
        180,
        60.25,
        datetime(2026, 8, 12, 9, 45, tzinfo=timezone.utc),
        UserProfileMetadata("integration", ["example", "enterprise"]),
    )
    await client.invoke_rpc(
        app.user_profile.update_profile,
        flow_id,
        updated,
    )
    assert await client.invoke_rpc(app.user_profile.get_profile, flow_id) == updated
    await client.invoke_rpc(app.user_profile.clear_profile, flow_id)


async def test_wait_for_step_completion(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("wait-state")
    await client.start_flow(
        app.wait_for_step_completion,
        flow_id,
        JobSeekerData(1),
        start_options(),
    )
    await client.wait_for_step_completion(
        flow_id,
        StepExecutionId("PersistData"),
        WaitForStepCompletionOptions(request_timeout=timedelta(minutes=1)),
    )
    data = await client.invoke_rpc(
        app.wait_for_step_completion.get_job_seeker_data, flow_id
    )
    assert data.id == 1


async def test_graceful_timeout_success(
    app: ExampleApp,
    client: AsyncClient,
    new_flow_id: Callable[[str], str],
) -> None:
    flow_id = new_flow_id("timeout-ok")
    await client.start_flow(app.timeout, flow_id, True, start_options())
    assert (await client.wait_for_flow(flow_id, WAIT_TIMEOUT)).single_output(
        str
    ) == "Workflow completed successfully"
