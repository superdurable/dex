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

"""Locked decision rounds rank every event admitted before the round closes."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Any, TypeVar

import pytest
import pytest_asyncio
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowNotActiveOrNotFoundError,
    FlowResult,
    Registry,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    TimerId,
    WaitForStepCompletionOptions,
    WorkerOptions,
    open_blob_cache,
)

from dex_examples.app import ExampleApp
from dex_examples.patterns.locked_decision_rounds.claim_decision_flow import (
    ANSWER_CHOSEN,
    ANSWER_NOT_CHOSEN,
    ANSWER_ROUND_FAILED,
    DECISION_ARBITRATION_FAILED,
    DECISION_DEADLINE,
    EVENT_APPROVAL,
    EVENT_DENIAL,
    EVENT_WITHDRAWAL,
    SUBMISSION_RECEIVED,
    ROUND_OUTCOMES,
    ROUND_WINDOW_CLOSED,
    ROUND_WINDOWS,
    SUBMISSION_ROUND_CLOSED,
    CandidateAnswer,
    CandidateKey,
    ClaimDecisionFlow,
    ClaimReview,
    ClaimWithdrawal,
    ReviewerDecision,
    RoundOutcome,
    round_id_of,
    round_invoke_options,
    submit_claim_withdrawal_with_round_locks,
    submit_reviewer_decision_with_round_locks,
)
from dex_examples.shared.worker_options import (
    PULL_REGISTRATION_TIMEOUT_SECONDS,
    new_example_pull_worker_options,
)
from tests.integ.claim_decision_probe_flow import (
    HELD_WITHDRAWAL,
    ClaimDecisionProbeFlow,
    ProbeClaimEvent,
)
from tests.integ.conftest import WAIT_TIMEOUT, server_address, wait_until
from tests.integ.test_control_structure_patterns import wait_for_completed_flow
from tests.integ.test_offer_response_window import is_execute_waiting_for_locks

pytestmark = pytest.mark.integ

FIRST_ROUND = round_id_of(1)

T = TypeVar("T")


@dataclass(frozen=True)
class ClaimDecisionProbe:
    flow: ClaimDecisionProbeFlow
    client: AsyncClient


@pytest_asyncio.fixture(scope="module", loop_scope="session")
async def probe(
    tmp_path_factory: pytest.TempPathFactory,
) -> AsyncIterator[ClaimDecisionProbe]:
    """Serves the test-only probe Flow from its own Worker."""
    flow = ClaimDecisionProbeFlow()
    # The held withdrawal RPC is async, so it does not block the Worker's event loop.
    registry = Registry((flow,), allow_async_handlers=True)
    cache_dir = tmp_path_factory.mktemp("claim-decision-probe-cache")
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 64 << 20))
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(server_address=server_address(), pull=new_example_pull_worker_options()),
    )
    probe_client = AsyncClient(registry, cache, ClientOptions(server_address=server_address()))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=PULL_REGISTRATION_TIMEOUT_SECONDS)
        yield ClaimDecisionProbe(flow, probe_client)
    finally:
        await probe_client.close()
        await worker.close()
        await worker_task
        cache.close()


@asynccontextmanager
async def within_wait_timeout(flow_id: str, round_id: str) -> AsyncIterator[None]:
    """Fails when the calls inside take longer than WAIT_TIMEOUT."""
    try:
        async with asyncio.timeout(WAIT_TIMEOUT.total_seconds()):
            yield
    except TimeoutError as error:
        raise AssertionError(f"Flow {flow_id} {round_id}: no answer within {WAIT_TIMEOUT}") from error


async def retry_lock_conflicts(
    flow_id: str, round_id: str, call: Callable[[], Awaitable[T]]
) -> T:
    """Retries lock conflicts, and fails when the calls take longer than WAIT_TIMEOUT."""
    async with within_wait_timeout(flow_id, round_id):
        while True:
            try:
                return await call()
            except RpcLockConflictError:
                await asyncio.sleep(0.05)


async def submit_to_round(
    client: AsyncClient, rpc_method: Any, flow_id: str, round_id: str, submission: object
) -> Any:
    """Calls a probe submission RPC with the round's locks and retries lock conflicts."""
    return await retry_lock_conflicts(
        flow_id,
        round_id,
        lambda: client.invoke_rpc(
            rpc_method, flow_id, submission, options=round_invoke_options(round_id)
        ),
    )


async def submit_reviewer_decision(
    client: AsyncClient,
    flow: ClaimDecisionFlow,
    flow_id: str,
    run_id: str,
    request_id: str,
    decision: ReviewerDecision,
) -> str:
    return await retry_lock_conflicts(
        flow_id,
        decision.round_id,
        lambda: submit_reviewer_decision_with_round_locks(
            client, flow, flow_id, run_id, request_id, decision
        ),
    )


async def submit_claim_withdrawal(
    client: AsyncClient,
    flow: ClaimDecisionFlow,
    flow_id: str,
    run_id: str,
    request_id: str,
    withdrawal: ClaimWithdrawal,
) -> str:
    return await retry_lock_conflicts(
        flow_id,
        withdrawal.round_id,
        lambda: submit_claim_withdrawal_with_round_locks(
            client, flow, flow_id, run_id, request_id, withdrawal
        ),
    )


async def start_claim_review(
    client: AsyncClient, flow: ClaimDecisionFlow, flow_id: str, review: ClaimReview
) -> str:
    """Starts a claim review, waits for its first round, and returns the run ID."""
    run_id = await client.start_flow(flow, flow_id, review, StartFlowOptions())
    await wait_for_open_round(client, flow_id, 1)
    return run_id


async def read_round_record(
    client: AsyncClient, flow_id: str, round_id: str
) -> tuple[str | None, RoundOutcome | None]:
    """Reads one round's window and outcome directly from the Flow."""
    window = ROUND_WINDOWS.instance(round_id)
    outcome = ROUND_OUTCOMES.instance(round_id)
    values = await client.get_attributes(flow_id, window, outcome)
    return values.get(window), values.get(outcome)


async def wait_for_open_round(client: AsyncClient, flow_id: str, round_number: int) -> None:
    await client.wait_for_step_completion(
        flow_id,
        StepExecutionId("OpenDecisionRound", round_number),
        WaitForStepCompletionOptions(request_timeout=WAIT_TIMEOUT),
    )


async def skip_round_deadline(client: AsyncClient, flow_id: str, round_number: int) -> None:
    """Retries until the deadline Timer of one ArbitrateDecisionRound execution is registered."""

    async def is_timer_skipped() -> bool:
        try:
            await client.skip_timer(
                flow_id,
                StepExecutionId("ArbitrateDecisionRound", round_number),
                TimerId(condition_index=0),
            )
        except DexServiceError:
            return False
        return True

    await wait_until("the round deadline Timer to be skipped", is_timer_skipped)


async def claim_outcome(client: AsyncClient, flow_id: str, step_type: str) -> RoundOutcome:
    """Waits for the Flow and returns the outcome of its only completion Step."""
    result: FlowResult = await wait_for_completed_flow(client, flow_id)
    assert [completion.step_type for completion in result.completions] == [step_type]
    return result.completions[0].decode(RoundOutcome)


def answer(event_type: str, event_id: str, text: str) -> CandidateAnswer:
    return CandidateAnswer(
        key=CandidateKey(round_id=FIRST_ROUND, event_type=event_type, event_id=event_id),
        answer=text,
    )


async def start_probe(probe: ClaimDecisionProbe, flow_id: str, claim_id: str) -> str:
    await probe.client.start_flow(probe.flow, flow_id, ClaimReview(claim_id=claim_id), StartFlowOptions())
    await wait_for_open_round(probe.client, flow_id, 1)
    return flow_id


async def test_locked_decision_rounds_approves_the_admitted_decision(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-approve")
    run_id = await start_claim_review(client, flow, flow_id, ClaimReview(claim_id="claim-1"))
    round_id = await client.invoke_rpc(flow.get_current_round_id, flow_id)
    assert round_id == FIRST_ROUND

    outcome = await submit_reviewer_decision(
        client,
        flow,
        flow_id,
        run_id,
        "review-1-submit",
        ReviewerDecision(round_id=round_id, event_id="review-1", approved=True),
    )
    assert outcome == SUBMISSION_RECEIVED

    claim = await claim_outcome(client, flow_id, "PayClaim")
    assert claim.decision == EVENT_APPROVAL
    assert claim.answers == [answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)]


async def test_locked_decision_rounds_unknown_round_submission_is_closed(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-unknown")
    run_id = await start_claim_review(client, flow, flow_id, ClaimReview(claim_id="claim-7"))

    # A submission that names a round other than the open one is never received.
    wrong = await submit_claim_withdrawal(
        client,
        flow,
        flow_id,
        run_id,
        "withdraw-wrong-submit",
        ClaimWithdrawal(round_id=round_id_of(9), event_id="withdraw-wrong"),
    )
    assert wrong == SUBMISSION_ROUND_CLOSED

    approval = ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1", approved=True)
    assert (
        await submit_reviewer_decision(client, flow, flow_id, run_id, "review-1-submit", approval)
        == SUBMISSION_RECEIVED
    )
    claim = await claim_outcome(client, flow_id, "PayClaim")
    assert claim.answers == [answer(EVENT_APPROVAL, "review-1", ANSWER_CHOSEN)]


async def test_locked_decision_rounds_same_request_id_retry_returns_the_recorded_result(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-retry")
    run_id = await start_claim_review(client, flow, flow_id, ClaimReview(claim_id="claim-8"))
    approval = ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1", approved=True)
    assert (
        await submit_reviewer_decision(client, flow, flow_id, run_id, "review-1-submit", approval)
        == SUBMISSION_RECEIVED
    )
    claim = await claim_outcome(client, flow_id, "PayClaim")

    # The round is closed now, yet the same-run retry returns the recorded result and adds nothing.
    assert (
        await submit_reviewer_decision(client, flow, flow_id, run_id, "review-1-submit", approval)
        == SUBMISSION_RECEIVED
    )
    window, recorded = await read_round_record(client, flow_id, FIRST_ROUND)
    assert window == ROUND_WINDOW_CLOSED
    assert recorded == claim
    assert len(claim.answers) == 1


async def test_locked_decision_rounds_new_submission_after_the_flow_closed_fails(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-closed-flow")
    run_id = await start_claim_review(client, flow, flow_id, ClaimReview(claim_id="claim-9"))
    approval = ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1", approved=True)
    assert (
        await submit_reviewer_decision(client, flow, flow_id, run_id, "review-1-submit", approval)
        == SUBMISSION_RECEIVED
    )
    await claim_outcome(client, flow_id, "PayClaim")

    # Dex rejects a new request before the handler runs, so the caller gets an error, not "closed".
    async with within_wait_timeout(flow_id, FIRST_ROUND):
        with pytest.raises(FlowNotActiveOrNotFoundError):
            await submit_claim_withdrawal_with_round_locks(
                client,
                flow,
                flow_id,
                run_id,
                "withdraw-late-submit",
                ClaimWithdrawal(round_id=FIRST_ROUND, event_id="withdraw-late"),
            )


async def test_locked_decision_rounds_withdrawal_outranks_decisions(
    probe: ClaimDecisionProbe, new_flow_id: Callable[[str], str]
) -> None:
    flow, client = probe.flow, probe.client
    flow_id = await start_probe(probe, new_flow_id("pattern-locked-rounds-rank"), "claim-2")
    approval = ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1", approved=True)
    outcomes = await submit_to_round(
        client,
        flow.submit_probe_claim_events,
        flow_id,
        FIRST_ROUND,
        [
            ProbeClaimEvent(decision=approval),
            ProbeClaimEvent(decision=approval),
            ProbeClaimEvent(decision=ReviewerDecision(round_id=FIRST_ROUND, event_id="review-2")),
            ProbeClaimEvent(withdrawal=ClaimWithdrawal(round_id=FIRST_ROUND, event_id="withdraw-1")),
        ],
    )
    assert outcomes == [SUBMISSION_RECEIVED] * 4

    claim = await claim_outcome(client, flow_id, "CloseClaim")
    assert claim.decision == EVENT_WITHDRAWAL
    # The retried approval added no second candidate.
    assert claim.answers == [
        answer(EVENT_APPROVAL, "review-1", ANSWER_NOT_CHOSEN),
        answer(EVENT_DENIAL, "review-2", ANSWER_NOT_CHOSEN),
        answer(EVENT_WITHDRAWAL, "withdraw-1", ANSWER_CHOSEN),
    ]


async def test_locked_decision_rounds_admission_order_breaks_a_tie(
    probe: ClaimDecisionProbe, new_flow_id: Callable[[str], str]
) -> None:
    flow, client = probe.flow, probe.client
    flow_id = await start_probe(probe, new_flow_id("pattern-locked-rounds-tie"), "claim-3")
    outcomes = await submit_to_round(
        client,
        flow.submit_probe_claim_events,
        flow_id,
        FIRST_ROUND,
        [
            ProbeClaimEvent(decision=ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1")),
            ProbeClaimEvent(
                decision=ReviewerDecision(round_id=FIRST_ROUND, event_id="review-2", approved=True)
            ),
        ],
    )
    assert outcomes == [SUBMISSION_RECEIVED] * 2

    claim = await claim_outcome(client, flow_id, "CloseClaim")
    assert claim.decision == EVENT_DENIAL
    assert claim.answers == [
        answer(EVENT_DENIAL, "review-1", ANSWER_CHOSEN),
        answer(EVENT_APPROVAL, "review-2", ANSWER_NOT_CHOSEN),
    ]


async def test_locked_decision_rounds_closed_round_rejects_late_submissions(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-deadline")
    run_id = await start_claim_review(client, flow, flow_id, ClaimReview(claim_id="claim-4"))
    await skip_round_deadline(client, flow_id, 1)
    await wait_for_open_round(client, flow_id, 2)
    assert await client.invoke_rpc(flow.get_current_round_id, flow_id) == round_id_of(2)

    # A late submission for the first round never reaches the second.
    late = await submit_claim_withdrawal(
        client,
        flow,
        flow_id,
        run_id,
        "withdraw-late-submit",
        ClaimWithdrawal(round_id=FIRST_ROUND, event_id="withdraw-late"),
    )
    assert late == SUBMISSION_ROUND_CLOSED

    await skip_round_deadline(client, flow_id, 2)
    claim = await claim_outcome(client, flow_id, "EscalateClaim")
    assert (claim.decision, claim.round_number, claim.answers) == (DECISION_DEADLINE, 2, [])


async def test_locked_decision_rounds_candidate_admitted_after_the_timer_fired_is_eligible(
    probe: ClaimDecisionProbe, new_flow_id: Callable[[str], str]
) -> None:
    flow, client = probe.flow, probe.client
    flow_id = await start_probe(probe, new_flow_id("pattern-locked-rounds-late"), "claim-5")
    held = asyncio.create_task(
        submit_to_round(
            client,
            flow.submit_claim_withdrawal_when_released,
            flow_id,
            FIRST_ROUND,
            ClaimWithdrawal(round_id=FIRST_ROUND, event_id="withdraw-1"),
        )
    )
    try:
        await asyncio.wait_for(HELD_WITHDRAWAL.entered.wait(), WAIT_TIMEOUT.total_seconds())
        # The Timer wins while the RPC holds the round's locks, so Execute waits for the RPC.
        await skip_round_deadline(client, flow_id, 1)
        await wait_until(
            "ArbitrateDecisionRound execute to wait for the round's locks",
            lambda: is_execute_waiting_for_locks(client, flow_id, "ArbitrateDecisionRound"),
        )
    finally:
        HELD_WITHDRAWAL.released.set()
    assert await held == SUBMISSION_RECEIVED

    claim = await claim_outcome(client, flow_id, "CloseClaim")
    assert (claim.decision, claim.round_number) == (EVENT_WITHDRAWAL, 1)


async def test_locked_decision_rounds_failure_route_closes_the_round(
    app: ExampleApp, client: AsyncClient, new_flow_id: Callable[[str], str]
) -> None:
    flow = app.claim_decision
    flow_id = new_flow_id("pattern-locked-rounds-failure")
    run_id = await start_claim_review(
        client, flow, flow_id, ClaimReview(claim_id="claim-6", fail_arbitration=True)
    )
    outcome = await submit_reviewer_decision(
        client,
        flow,
        flow_id,
        run_id,
        "review-1-submit",
        ReviewerDecision(round_id=FIRST_ROUND, event_id="review-1", approved=True),
    )
    assert outcome == SUBMISSION_RECEIVED

    claim = await claim_outcome(client, flow_id, "EscalateClaim")
    assert claim.decision == DECISION_ARBITRATION_FAILED
    assert claim.answers == [answer(EVENT_APPROVAL, "review-1", ANSWER_ROUND_FAILED)]
    # The failed attempts staged a closed window and an approval; recovery found the window open.
    window, recorded = await read_round_record(client, flow_id, FIRST_ROUND)
    assert window == ROUND_WINDOW_CLOSED
    assert recorded == claim
