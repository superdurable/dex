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

import logging
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncClient,
    Attribute,
    AttributeLock,
    AttributeMap,
    AttributeMapLoad,
    ChannelMap,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCInvokeOptions,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

LOGGER = logging.getLogger(__name__)

# How long one review round waits for a decision.
REVIEW_ROUND_DEADLINE = timedelta(days=5)
# How many rounds may pass their deadline before the claim is escalated.
MAX_REVIEW_ROUNDS = 2

# The window of one round. A missing window reads as closed.
ROUND_WINDOW_OPEN = "open"
ROUND_WINDOW_CLOSED = "closed"

# The outcomes of a submission RPC. Received confirms admission only.
SUBMISSION_RECEIVED = "received"
SUBMISSION_ROUND_CLOSED = "closed"

# The event types of a candidate.
EVENT_WITHDRAWAL = "withdrawal"
EVENT_APPROVAL = "approval"
EVENT_DENIAL = "denial"

# A lower rank wins: a withdrawal outranks a reviewer decision.
WITHDRAWAL_RANK = 1
REVIEWER_DECISION_RANK = 2

# The decisions of a round that has no winning event.
DECISION_DEADLINE = "deadline"
DECISION_ARBITRATION_FAILED = "arbitration failed"

# The answers that the senders of candidates receive.
ANSWER_CHOSEN = "chosen"
ANSWER_NOT_CHOSEN = "not chosen"
ANSWER_ROUND_FAILED = "round failed"

# A failing locked execute holds the round's locks through its retries, so keep the budget short.
ARBITRATION_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    maximum_attempts=3,
    total_duration=timedelta(minutes=1),
)
ARBITRATION_ATTEMPT_TIMEOUT = timedelta(seconds=10)


@dataclass(frozen=True)
class ClaimReview:
    """Starts the review of one insurance claim.

    fail_arbitration makes every arbitration attempt of the first round fail, to show the failure route.
    """

    claim_id: str = field(metadata={"dex_json_name": "claimId"})
    fail_arbitration: bool = field(default=False, metadata={"dex_json_name": "failArbitration"})


@dataclass(frozen=True)
class DecisionRound:
    """Identifies one round. A round ID is unique within one Flow run."""

    claim_id: str = field(metadata={"dex_json_name": "claimId"})
    round_number: int = field(metadata={"dex_json_name": "roundNumber"})
    round_id: str = field(metadata={"dex_json_name": "roundId"})
    fail_arbitration: bool = field(default=False, metadata={"dex_json_name": "failArbitration"})


@dataclass(frozen=True)
class ClaimWithdrawal:
    """The claimant's request to withdraw the claim in one round."""

    round_id: str = field(metadata={"dex_json_name": "roundId"})
    event_id: str = field(metadata={"dex_json_name": "eventId"})


@dataclass(frozen=True)
class ReviewerDecision:
    """A reviewer's approval or denial in one round."""

    round_id: str = field(metadata={"dex_json_name": "roundId"})
    event_id: str = field(metadata={"dex_json_name": "eventId"})
    approved: bool = False


@dataclass(frozen=True)
class CandidateKey:
    """Identifies one admitted event within a Flow run. It deduplicates retried submissions."""

    round_id: str = field(metadata={"dex_json_name": "roundId"})
    event_type: str = field(metadata={"dex_json_name": "eventType"})
    event_id: str = field(metadata={"dex_json_name": "eventId"})


@dataclass(frozen=True)
class RoundCandidate:
    """Holds everything that decides the outcome of a round."""

    key: CandidateKey
    payload_ref: str = field(metadata={"dex_json_name": "payloadRef"})
    rank: int
    admission_order: int = field(metadata={"dex_json_name": "admissionOrder"})


@dataclass(frozen=True)
class CandidateAnswer:
    """The answer for the sender of one candidate."""

    key: CandidateKey
    answer: str


@dataclass(frozen=True)
class RoundOutcome:
    """The recorded decision of one round and the answer for every candidate."""

    claim_id: str = field(metadata={"dex_json_name": "claimId"})
    round_number: int = field(metadata={"dex_json_name": "roundNumber"})
    decision: str
    answers: list[CandidateAnswer] = field(default_factory=list)


class ArbitrationError(Exception):
    pass


# ROUND_WINDOWS and ROUND_CANDIDATES are keyed by round ID. Locking both instances of one round
# gives the round's locks.
ROUND_WINDOWS = AttributeMap("roundWindows", str)
ROUND_CANDIDATES = AttributeMap("roundCandidates", list[RoundCandidate])
ROUND_OUTCOMES = AttributeMap("roundOutcomes", RoundOutcome)
# Tells callers which round to name in a submission.
CURRENT_ROUND_ID = Attribute("currentRoundId", str)
# Carries one data-free wake-up per round, keyed by round ID.
ROUND_WAKEUPS = ChannelMap("roundWakeups", type(None))


def round_id_of(round_number: int) -> str:
    """Returns the round ID of a round number."""
    return f"round-{round_number}"


def round_locks(round_id: str) -> tuple[AttributeLock, ...]:
    """Returns the round's locks: its instances of ROUND_WINDOWS and ROUND_CANDIDATES."""
    return (ROUND_WINDOWS.lock(round_id), ROUND_CANDIDATES.lock(round_id))


def round_loads(round_id: str) -> tuple[AttributeMapLoad, ...]:
    return (ROUND_WINDOWS.load(round_id), ROUND_CANDIDATES.load(round_id))


def round_invoke_options(round_id: str, request_id: str | None = None) -> RPCInvokeOptions:
    """Returns the options of a submission call: the named round's locks and loads."""
    return RPCInvokeOptions(
        lock_attribute_map_instances=round_locks(round_id),
        load_attribute_map_instances=round_loads(round_id),
        request_id=request_id,
    )


def admit_candidate(context: Context, key: CandidateKey, rank: int) -> RPCResult[str]:
    """Appends one candidate while its round is open, under the round's locks.

    The answer confirms admission only; the arbitration Step decides the outcome.
    """
    if read_round_window(context, key.round_id) != ROUND_WINDOW_OPEN:
        return RPCResult(SUBMISSION_ROUND_CLOSED)
    candidates = read_round_candidates(context, key.round_id)
    if any(candidate.key == key for candidate in candidates):
        # A retried submission adds nothing.
        return RPCResult(SUBMISSION_RECEIVED)
    candidates.append(
        RoundCandidate(
            key=key,
            payload_ref=key.event_id,
            rank=rank,
            admission_order=len(candidates) + 1,
        )
    )
    ROUND_CANDIDATES.set(context, key.round_id, candidates)
    if len(candidates) == 1:
        # The first candidate wakes the arbitration wait; later admissions only append.
        ROUND_WAKEUPS.publish(context, key.round_id, None)
    return RPCResult(SUBMISSION_RECEIVED)


def read_round_window(context: Context, round_id: str) -> str:
    """Returns ROUND_WINDOW_CLOSED for a round that was never opened."""
    return ROUND_WINDOWS.get(context, round_id) or ROUND_WINDOW_CLOSED


def read_round_candidates(context: Context, round_id: str) -> list[RoundCandidate]:
    """Returns no candidates for a round that has none yet."""
    return list(ROUND_CANDIDATES.get(context, round_id) or [])


def round_step_options(round_id: str) -> StepOptions:
    """Locks and loads the round for execute, and stores its writes before the next Step runs."""
    return StepOptions(
        execute_lock_attributes=round_locks(round_id),
        execute_load_attribute_map_instances=round_loads(round_id),
        execute_durability=StepDurability.SYNC,
    )


def arbitration_step_options(round_id: str) -> StepOptions:
    """Adds a short retry budget and the failure route to the round's options."""
    return StepOptions(
        execute_lock_attributes=round_locks(round_id),
        execute_load_attribute_map_instances=round_loads(round_id),
        execute_durability=StepDurability.SYNC,
        execute_retry=ARBITRATION_RETRY,
        execute_method_timeout=ARBITRATION_ATTEMPT_TIMEOUT,
    ).on_execute_failure_proceed_to(RecoverDecisionRound, round_step_options(round_id))


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Starts the claim review with its first decision round."
class StartClaimReview(Step[ClaimReview]):
    def execute(self, context: Context, review: ClaimReview) -> StepDecision:
        first_round = DecisionRound(
            claim_id=review.claim_id,
            round_number=1,
            round_id=round_id_of(1),
            fail_arbitration=review.fail_arbitration,
        )
        return go_to_many(
            StepMovement.of(
                OpenDecisionRound,
                first_round,
                options=round_step_options(first_round.round_id),
            )
        )


# dex:group group-id:round group-label:"Round"
# dex:explanation text:"Opens the round's window under the round's locks and starts its arbitration wait."
class OpenDecisionRound(Step[DecisionRound]):
    def execute(self, context: Context, decision_round: DecisionRound) -> StepDecision:
        ROUND_WINDOWS.set(context, decision_round.round_id, ROUND_WINDOW_OPEN)
        CURRENT_ROUND_ID.set(context, decision_round.round_id)
        return go_to_many(
            StepMovement.of(
                ArbitrateDecisionRound,
                decision_round,
                options=arbitration_step_options(decision_round.round_id),
            )
        )


# dex:group group-id:decide group-label:"Decide"
# dex:explanation text:"Waits for the round's wake-up or deadline, closes the round, and picks the highest-ranked candidate."
class ArbitrateDecisionRound(Step[DecisionRound]):
    def wait_for(self, context: Context, decision_round: DecisionRound) -> Wait:
        return Wait.any_of(
            Timer.by_duration(REVIEW_ROUND_DEADLINE),
            ROUND_WAKEUPS.for_one(decision_round.round_id),
        )

    def execute(self, context: Context, decision_round: DecisionRound) -> StepDecision:
        if read_round_window(context, decision_round.round_id) != ROUND_WINDOW_OPEN:
            return dead_end()
        # While the Flow is active, a later submission for this round gets SUBMISSION_ROUND_CLOSED.
        ROUND_WINDOWS.set(context, decision_round.round_id, ROUND_WINDOW_CLOSED)
        outcome = decide_round(
            decision_round, read_round_candidates(context, decision_round.round_id)
        )
        ROUND_OUTCOMES.set(context, decision_round.round_id, outcome)
        # Failing after the staged writes shows that a failed attempt commits none of them.
        if decision_round.fail_arbitration:
            raise ArbitrationError("arbitration failed")
        return go_to(AnswerRoundCandidates, outcome)


def decide_round(decision_round: DecisionRound, candidates: list[RoundCandidate]) -> RoundOutcome:
    """Picks the lowest rank; the earlier admission breaks a tie.

    With no candidate, the decision is the deadline branch.
    """
    if not candidates:
        return RoundOutcome(
            claim_id=decision_round.claim_id,
            round_number=decision_round.round_number,
            decision=DECISION_DEADLINE,
        )
    winner = min(candidates, key=lambda candidate: (candidate.rank, candidate.admission_order)).key
    return RoundOutcome(
        claim_id=decision_round.claim_id,
        round_number=decision_round.round_number,
        decision=winner.event_type,
        answers=[
            CandidateAnswer(
                key=candidate.key,
                answer=ANSWER_CHOSEN if candidate.key == winner else ANSWER_NOT_CHOSEN,
            )
            for candidate in candidates
        ],
    )


# dex:group group-id:recover group-label:"Recover"
# dex:explanation text:"After arbitration exhausts its retries, closes the round and records the failure for every candidate."
class RecoverDecisionRound(Step[DecisionRound]):
    def execute(self, context: Context, decision_round: DecisionRound) -> StepDecision:
        if read_round_window(context, decision_round.round_id) != ROUND_WINDOW_OPEN:
            return dead_end()
        ROUND_WINDOWS.set(context, decision_round.round_id, ROUND_WINDOW_CLOSED)
        outcome = RoundOutcome(
            claim_id=decision_round.claim_id,
            round_number=decision_round.round_number,
            decision=DECISION_ARBITRATION_FAILED,
            answers=[
                CandidateAnswer(key=candidate.key, answer=ANSWER_ROUND_FAILED)
                for candidate in read_round_candidates(context, decision_round.round_id)
            ],
        )
        ROUND_OUTCOMES.set(context, decision_round.round_id, outcome)
        return go_to(AnswerRoundCandidates, outcome)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Sends every candidate's answer without holding a lock, then routes on the round's decision."
class AnswerRoundCandidates(Step[RoundOutcome]):
    def execute(self, context: Context, outcome: RoundOutcome) -> StepDecision:
        for answer in outcome.answers:
            send_candidate_answer(answer)
        if outcome.decision == EVENT_APPROVAL:
            return go_to(PayClaim, outcome)
        if outcome.decision in (EVENT_WITHDRAWAL, EVENT_DENIAL):
            return go_to(CloseClaim, outcome)
        if outcome.decision == DECISION_DEADLINE and outcome.round_number < MAX_REVIEW_ROUNDS:
            next_round = DecisionRound(
                claim_id=outcome.claim_id,
                round_number=outcome.round_number + 1,
                round_id=round_id_of(outcome.round_number + 1),
            )
            return go_to_many(
                StepMovement.of(
                    OpenDecisionRound,
                    next_round,
                    options=round_step_options(next_round.round_id),
                )
            )
        return go_to(EscalateClaim, outcome)


def send_candidate_answer(answer: CandidateAnswer) -> None:
    """Logs in place of a notification. Key a real one by claim ID plus candidate key.

    A Step retry can send again, so the receiver deduplicates.
    """
    LOGGER.info(
        "answer claim event: round %s, %s %s: %s",
        answer.key.round_id,
        answer.key.event_type,
        answer.key.event_id,
        answer.answer,
    )


# dex:group group-id:outcome group-label:"Outcome"
# dex:explanation text:"Completes the Flow with the approved claim."
class PayClaim(Step[RoundOutcome]):
    def execute(self, context: Context, outcome: RoundOutcome) -> StepDecision:
        return graceful_complete(outcome)


# dex:group group-id:outcome group-label:"Outcome"
# dex:explanation text:"Completes the Flow with the withdrawn or denied claim."
class CloseClaim(Step[RoundOutcome]):
    def execute(self, context: Context, outcome: RoundOutcome) -> StepDecision:
        return graceful_complete(outcome)


# dex:group group-id:outcome group-label:"Outcome"
# dex:explanation text:"Completes the Flow with a claim that no round decided."
class EscalateClaim(Step[RoundOutcome]):
    def execute(self, context: Context, outcome: RoundOutcome) -> StepDecision:
        return graceful_complete(outcome)


class ClaimDecisionFlow(Flow[ClaimReview]):
    """Decides an insurance claim in review rounds.

    Within a round, a claimant's withdrawal outranks a reviewer's decision, and the
    earlier admission breaks a tie.
    """

    def __init__(self) -> None:
        self.start_claim_review = StartClaimReview()
        self.open_decision_round = OpenDecisionRound()
        self.arbitrate_decision_round = ArbitrateDecisionRound()
        self.recover_decision_round = RecoverDecisionRound()
        self.answer_round_candidates = AnswerRoundCandidates()
        self.pay_claim = PayClaim()
        self.close_claim = CloseClaim()
        self.escalate_claim = EscalateClaim()

    def get_steps(self) -> StepList[ClaimReview]:
        return StepList.start_step(self.start_claim_review).other_steps(
            self.open_decision_round,
            self.arbitrate_decision_round,
            self.recover_decision_round,
            self.answer_round_candidates,
            self.pay_claim,
            self.close_claim,
            self.escalate_claim,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            ROUND_WINDOWS, ROUND_CANDIDATES, ROUND_OUTCOMES, CURRENT_ROUND_ID, ROUND_WAKEUPS
        )

    @rpc
    def submit_claim_withdrawal(
        self, context: Context, withdrawal: ClaimWithdrawal
    ) -> RPCResult[str]:
        """Admits the claimant's withdrawal into the named round.

        Returns SUBMISSION_ROUND_CLOSED when that round is closed or unknown.
        Call it only through submit_claim_withdrawal_with_round_locks, which takes the round's locks.
        """
        key = CandidateKey(
            round_id=withdrawal.round_id, event_type=EVENT_WITHDRAWAL, event_id=withdrawal.event_id
        )
        return admit_candidate(context, key, WITHDRAWAL_RANK)

    @rpc
    def submit_reviewer_decision(
        self, context: Context, decision: ReviewerDecision
    ) -> RPCResult[str]:
        """Admits a reviewer's approval or denial into the named round.

        Returns SUBMISSION_ROUND_CLOSED when that round is closed or unknown.
        Call it only through submit_reviewer_decision_with_round_locks, which takes the round's locks.
        """
        key = CandidateKey(
            round_id=decision.round_id,
            event_type=EVENT_APPROVAL if decision.approved else EVENT_DENIAL,
            event_id=decision.event_id,
        )
        return admit_candidate(context, key, REVIEWER_DECISION_RANK)

    @rpc
    def get_current_round_id(self, context: Context) -> RPCResult[str]:
        """Returns the ID of the latest round, or an empty string before the first opens."""
        return RPCResult(CURRENT_ROUND_ID.get(context) or "")


async def submit_claim_withdrawal_with_round_locks(
    client: AsyncClient,
    flow: ClaimDecisionFlow,
    flow_id: str,
    run_id: str,
    request_id: str,
    withdrawal: ClaimWithdrawal,
) -> str:
    """Submits a withdrawal to one run under the locks and loads of the round it names.

    Pass the run ID that start_flow returned, so a late call never reaches a newer run.
    Returns SUBMISSION_RECEIVED, or SUBMISSION_ROUND_CLOSED for a closed or unknown round of an
    active Flow. A retry with the same request ID returns the recorded result while Dex retains
    that request. A new request to a closed Flow, and an exhausted lock wait, raise the client
    error.
    """
    return await client.invoke_rpc(
        flow.submit_claim_withdrawal,
        flow_id,
        withdrawal,
        run_id=run_id,
        options=round_invoke_options(withdrawal.round_id, request_id),
    )


async def submit_reviewer_decision_with_round_locks(
    client: AsyncClient,
    flow: ClaimDecisionFlow,
    flow_id: str,
    run_id: str,
    request_id: str,
    decision: ReviewerDecision,
) -> str:
    """Submits a reviewer decision to one run under the locks and loads of the round it names.

    Returns and raises as submit_claim_withdrawal_with_round_locks does.
    """
    return await client.invoke_rpc(
        flow.submit_reviewer_decision,
        flow_id,
        decision,
        run_id=run_id,
        options=round_invoke_options(decision.round_id, request_id),
    )
