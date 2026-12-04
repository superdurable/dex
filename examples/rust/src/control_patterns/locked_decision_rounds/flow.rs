// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, ChannelMap, Client, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, RetryPolicy, Rpc, RpcInvokeOptions, RpcList, RpcResult, SdkResult, Step,
    StepDecision, StepDurability, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

/// How long one review round waits for a decision.
pub const REVIEW_ROUND_DEADLINE: Duration = Duration::from_secs(5 * 24 * 60 * 60);
/// How many rounds may pass their deadline before the claim is escalated.
pub const MAX_REVIEW_ROUNDS: u32 = 2;

/// The window of one round. A missing window reads as closed.
pub const ROUND_WINDOW_OPEN: &str = "open";
pub const ROUND_WINDOW_CLOSED: &str = "closed";

/// The outcomes of a submission RPC. Received confirms admission only.
pub const SUBMISSION_RECEIVED: &str = "received";
pub const SUBMISSION_ROUND_CLOSED: &str = "closed";

/// The event types of a candidate.
pub const EVENT_WITHDRAWAL: &str = "withdrawal";
pub const EVENT_APPROVAL: &str = "approval";
pub const EVENT_DENIAL: &str = "denial";

/// A lower rank wins: a withdrawal outranks a reviewer decision.
const WITHDRAWAL_RANK: u32 = 1;
const REVIEWER_DECISION_RANK: u32 = 2;

/// The decisions of a round that has no winning event.
pub const DECISION_DEADLINE: &str = "deadline";
pub const DECISION_ARBITRATION_FAILED: &str = "arbitration failed";

/// The answers that the senders of candidates receive.
pub const ANSWER_CHOSEN: &str = "chosen";
pub const ANSWER_NOT_CHOSEN: &str = "not chosen";
pub const ANSWER_ROUND_FAILED: &str = "round failed";

// A failing locked Execute holds the round's locks through its retries, so keep the budget short.
const ARBITRATION_RETRY_INITIAL_INTERVAL: Duration = Duration::from_secs(1);
const ARBITRATION_RETRY_MAXIMUM_ATTEMPTS: u32 = 3;
const ARBITRATION_RETRY_TOTAL_DURATION: Duration = Duration::from_secs(60);
const ARBITRATION_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(10);

/// Starts the review of one insurance claim.
/// `fail_arbitration` makes every arbitration attempt of the first round fail, to show the failure route.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimReview {
    pub claim_id: String,
    #[serde(default)]
    pub fail_arbitration: bool,
}

/// Identifies one round. A round ID is unique within one Flow run.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRound {
    pub claim_id: String,
    pub round_number: u32,
    pub round_id: String,
    #[serde(default)]
    pub fail_arbitration: bool,
}

/// The claimant's request to withdraw the claim in one round.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimWithdrawal {
    pub round_id: String,
    pub event_id: String,
}

/// A reviewer's approval or denial in one round.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewerDecision {
    pub round_id: String,
    pub event_id: String,
    #[serde(default)]
    pub approved: bool,
}

/// Identifies one admitted event within a Flow run. It deduplicates retried submissions.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateKey {
    pub round_id: String,
    pub event_type: String,
    pub event_id: String,
}

/// Holds everything that decides the outcome of a round.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundCandidate {
    pub key: CandidateKey,
    pub payload_ref: String,
    pub rank: u32,
    pub admission_order: u32,
}

/// The answer for the sender of one candidate.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateAnswer {
    pub key: CandidateKey,
    pub answer: String,
}

/// The recorded decision of one round and the answer for every candidate.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundOutcome {
    pub claim_id: String,
    pub round_number: u32,
    pub decision: String,
    #[serde(default)]
    pub answers: Vec<CandidateAnswer>,
}

/// Keyed by round ID. Locking both instances of one round gives the round's locks.
pub static ROUND_WINDOWS: LazyLock<AttributeMap<String>> =
    LazyLock::new(|| AttributeMap::new("roundWindows"));
pub static ROUND_CANDIDATES: LazyLock<AttributeMap<Vec<RoundCandidate>>> =
    LazyLock::new(|| AttributeMap::new("roundCandidates"));
pub static ROUND_OUTCOMES: LazyLock<AttributeMap<RoundOutcome>> =
    LazyLock::new(|| AttributeMap::new("roundOutcomes"));
/// Tells callers which round to name in a submission.
pub static CURRENT_ROUND_ID: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("currentRoundId"));
/// Carries one data-free wake-up per round, keyed by round ID.
pub static ROUND_WAKEUPS: LazyLock<ChannelMap<()>> =
    LazyLock::new(|| ChannelMap::new("roundWakeups"));

pub const SUBMIT_CLAIM_WITHDRAWAL: Rpc<ClaimWithdrawal, String> =
    Rpc::new("submit_claim_withdrawal");
pub const SUBMIT_REVIEWER_DECISION: Rpc<ReviewerDecision, String> =
    Rpc::new("submit_reviewer_decision");
pub const GET_CURRENT_ROUND_ID: Rpc<(), String> = Rpc::new("get_current_round_id");

/// Returns the round ID of a round number.
pub fn round_id_of(round_number: u32) -> String {
    format!("round-{round_number}")
}

/// Returns the options of a submission call: the named round's locks and loads.
pub fn round_invoke_options(round_id: &str) -> RpcInvokeOptions {
    RpcInvokeOptions::new()
        .lock_attribute_map_instance(ROUND_WINDOWS.lock(round_id))
        .lock_attribute_map_instance(ROUND_CANDIDATES.lock(round_id))
        .load_attribute_map_instance(ROUND_WINDOWS.load(round_id))
        .load_attribute_map_instance(ROUND_CANDIDATES.load(round_id))
}

/// Submits a withdrawal under the locks and loads of the round it names.
///
/// Returns `SUBMISSION_RECEIVED`, or `SUBMISSION_ROUND_CLOSED` for a closed or
/// unknown round of an active Flow. A retry with the same `request_id` returns
/// the recorded result while the Flow ID names the same run and Dex retains
/// that request. This SDK cannot pin the run, so do not reuse the Flow ID
/// while a late retry can arrive. A new request to a closed Flow, and an
/// exhausted lock wait, return the client error.
pub fn submit_claim_withdrawal_with_round_locks(
    client: &Client,
    flow_id: &str,
    request_id: &str,
    withdrawal: ClaimWithdrawal,
) -> SdkResult<String> {
    let options = round_invoke_options(&withdrawal.round_id).request_id(request_id);
    client.invoke_rpc_with_options(flow_id, SUBMIT_CLAIM_WITHDRAWAL, withdrawal, options)
}

/// Submits a reviewer decision under the locks and loads of the round it names.
///
/// Returns what `submit_claim_withdrawal_with_round_locks` returns.
pub fn submit_reviewer_decision_with_round_locks(
    client: &Client,
    flow_id: &str,
    request_id: &str,
    decision: ReviewerDecision,
) -> SdkResult<String> {
    let options = round_invoke_options(&decision.round_id).request_id(request_id);
    client.invoke_rpc_with_options(flow_id, SUBMIT_REVIEWER_DECISION, decision, options)
}

/// Decides an insurance claim in review rounds. Within a round, a claimant's
/// withdrawal outranks a reviewer's decision, and the earlier admission breaks a tie.
#[derive(Default)]
pub struct ClaimDecisionFlow {
    start_claim_review: StartClaimReview,
    open_decision_round: OpenDecisionRound,
    arbitrate_decision_round: ArbitrateDecisionRound,
    hand_off_failed_round: HandOffFailedRound,
    recover_decision_round: RecoverDecisionRound,
    answer_round_candidates: AnswerRoundCandidates,
    pay_claim: PayClaim,
    close_claim: CloseClaim,
    escalate_claim: EscalateClaim,
}

impl ClaimDecisionFlow {
    /// Admits the claimant's withdrawal into the named round.
    /// Returns `SUBMISSION_ROUND_CLOSED` when that round is closed or unknown.
    /// Call it only through `submit_claim_withdrawal_with_round_locks`, which takes the round's locks.
    pub fn submit_claim_withdrawal(
        &self,
        context: &mut Context,
        withdrawal: ClaimWithdrawal,
    ) -> HandlerResult<RpcResult<String>> {
        Ok(RpcResult::new(admit_claim_withdrawal(context, withdrawal)?))
    }

    /// Admits a reviewer's approval or denial into the named round.
    /// Returns `SUBMISSION_ROUND_CLOSED` when that round is closed or unknown.
    /// Call it only through `submit_reviewer_decision_with_round_locks`, which takes the round's locks.
    pub fn submit_reviewer_decision(
        &self,
        context: &mut Context,
        decision: ReviewerDecision,
    ) -> HandlerResult<RpcResult<String>> {
        Ok(RpcResult::new(admit_reviewer_decision(context, decision)?))
    }

    /// Returns the ID of the latest round, or an empty string before the first opens.
    pub fn get_current_round_id(&self, context: &mut Context) -> HandlerResult<RpcResult<String>> {
        Ok(RpcResult::new(
            CURRENT_ROUND_ID.get(context)?.unwrap_or_default(),
        ))
    }
}

/// Admits a withdrawal under the round's locks and returns the submission outcome.
pub fn admit_claim_withdrawal(
    context: &mut Context,
    withdrawal: ClaimWithdrawal,
) -> HandlerResult<String> {
    let key = CandidateKey {
        round_id: withdrawal.round_id,
        event_type: EVENT_WITHDRAWAL.to_string(),
        event_id: withdrawal.event_id,
    };
    admit_candidate(context, key, WITHDRAWAL_RANK)
}

/// Admits a reviewer decision under the round's locks and returns the submission outcome.
pub fn admit_reviewer_decision(
    context: &mut Context,
    decision: ReviewerDecision,
) -> HandlerResult<String> {
    let event_type = if decision.approved {
        EVENT_APPROVAL
    } else {
        EVENT_DENIAL
    };
    let key = CandidateKey {
        round_id: decision.round_id,
        event_type: event_type.to_string(),
        event_id: decision.event_id,
    };
    admit_candidate(context, key, REVIEWER_DECISION_RANK)
}

/// Appends one candidate while its round is open, under the round's locks.
/// The answer confirms admission only; the arbitration Step decides the outcome.
fn admit_candidate(context: &mut Context, key: CandidateKey, rank: u32) -> HandlerResult<String> {
    if !is_round_open(context, &key.round_id)? {
        return Ok(SUBMISSION_ROUND_CLOSED.to_string());
    }
    let mut candidates = read_round_candidates(context, &key.round_id)?;
    if candidates.iter().any(|candidate| candidate.key == key) {
        // A retried submission adds nothing.
        return Ok(SUBMISSION_RECEIVED.to_string());
    }
    let admission_order = u32::try_from(candidates.len() + 1).map_err(|error| {
        HandlerError::new(
            "dex_examples_rust::RoundCandidates",
            format!("round {} has too many candidates: {error}", key.round_id),
        )
    })?;
    let round_id = key.round_id.clone();
    candidates.push(RoundCandidate {
        payload_ref: key.event_id.clone(),
        key,
        rank,
        admission_order,
    });
    let is_first_candidate = candidates.len() == 1;
    ROUND_CANDIDATES.set(context, &round_id, candidates)?;
    if is_first_candidate {
        // The first candidate wakes the arbitration wait; later admissions only append.
        ROUND_WAKEUPS.publish(context, &round_id, ())?;
    }
    Ok(SUBMISSION_RECEIVED.to_string())
}

/// A round that was never opened reads as closed.
fn is_round_open(context: &Context, round_id: &str) -> HandlerResult<bool> {
    Ok(ROUND_WINDOWS.get(context, round_id)?.as_deref() == Some(ROUND_WINDOW_OPEN))
}

/// Returns no candidates for a round that has none yet.
fn read_round_candidates(context: &Context, round_id: &str) -> HandlerResult<Vec<RoundCandidate>> {
    Ok(ROUND_CANDIDATES.get(context, round_id)?.unwrap_or_default())
}

/// Locks and loads the round for Execute, and stores its writes before the next Step runs.
fn round_step_options(round_id: &str) -> StepOptions<DecisionRound> {
    StepOptions::new()
        .execute_lock(ROUND_WINDOWS.lock(round_id))
        .execute_lock(ROUND_CANDIDATES.lock(round_id))
        .execute_load_attribute_map_instance(ROUND_WINDOWS.load(round_id))
        .execute_load_attribute_map_instance(ROUND_CANDIDATES.load(round_id))
        .execute_durability(StepDurability::Sync)
}

/// Adds a short retry budget and the failure route to the round's options.
/// The Rust failure route cannot carry per-round options, so it goes through an unlocked handoff.
fn arbitration_step_options(round_id: &str) -> StepOptions<DecisionRound> {
    round_step_options(round_id)
        .execute_retry(
            RetryPolicy::new()
                .initial_interval(ARBITRATION_RETRY_INITIAL_INTERVAL)
                .maximum_attempts(ARBITRATION_RETRY_MAXIMUM_ATTEMPTS)
                .total_duration(ARBITRATION_RETRY_TOTAL_DURATION),
        )
        .execute_method_timeout(ARBITRATION_ATTEMPT_TIMEOUT)
        .on_execute_failure_proceed_to(&HandOffFailedRound)
}

impl Flow for ClaimDecisionFlow {
    type StartInput = ClaimReview;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_claim_review)
            .and(&self.open_decision_round)
            .and(&self.arbitrate_decision_round)
            .and(&self.hand_off_failed_round)
            .and(&self.recover_decision_round)
            .and(&self.answer_round_candidates)
            .and(&self.pay_claim)
            .and(&self.close_claim)
            .and(&self.escalate_claim)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute_map(&ROUND_WINDOWS)
            .attribute_map(&ROUND_CANDIDATES)
            .attribute_map(&ROUND_OUTCOMES)
            .attribute(&CURRENT_ROUND_ID)
            .channel_map(&ROUND_WAKEUPS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(SUBMIT_CLAIM_WITHDRAWAL, Self::submit_claim_withdrawal)
            .function(SUBMIT_REVIEWER_DECISION, Self::submit_reviewer_decision)
            .function_without_input(GET_CURRENT_ROUND_ID, Self::get_current_round_id)
    }
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Starts the claim review with its first decision round."
#[derive(Default)]
pub struct StartClaimReview;

impl Step for StartClaimReview {
    type Input = ClaimReview;

    fn execute(&self, _context: &mut Context, review: Self::Input) -> HandlerResult<StepDecision> {
        let first_round = DecisionRound {
            claim_id: review.claim_id,
            round_number: 1,
            round_id: round_id_of(1),
            fail_arbitration: review.fail_arbitration,
        };
        let options = round_step_options(&first_round.round_id);
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &OpenDecisionRound,
            first_round,
            options,
        )]))
    }
}

// dex:group group-id:round group-label:"Round"
// dex:explanation text:"Opens the round's window under the round's locks and starts its arbitration wait."
#[derive(Default)]
pub struct OpenDecisionRound;

impl Step for OpenDecisionRound {
    type Input = DecisionRound;

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        ROUND_WINDOWS.set(context, &round.round_id, ROUND_WINDOW_OPEN.to_string())?;
        CURRENT_ROUND_ID.set(context, round.round_id.clone())?;
        let options = arbitration_step_options(&round.round_id);
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &ArbitrateDecisionRound,
            round,
            options,
        )]))
    }
}

// dex:group group-id:decide group-label:"Decide"
// dex:explanation text:"Waits for the round's wake-up or deadline, closes the round, and picks the highest-ranked candidate."
#[derive(Default)]
pub struct ArbitrateDecisionRound;

impl Step for ArbitrateDecisionRound {
    type Input = DecisionRound;

    fn wait_for(&self, _context: &mut Context, round: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            Timer::by_duration(REVIEW_ROUND_DEADLINE),
            ROUND_WAKEUPS.for_one(&round.round_id),
        ]))
    }

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        if !is_round_open(context, &round.round_id)? {
            return Ok(StepDecision::dead_end());
        }
        // While the Flow is active, a later submission for this round gets SUBMISSION_ROUND_CLOSED.
        ROUND_WINDOWS.set(context, &round.round_id, ROUND_WINDOW_CLOSED.to_string())?;
        let candidates = read_round_candidates(context, &round.round_id)?;
        let outcome = decide_round(&round, candidates);
        ROUND_OUTCOMES.set(context, &round.round_id, outcome.clone())?;
        // Failing after the staged writes shows that a failed attempt commits none of them.
        if round.fail_arbitration {
            return Err(HandlerError::new(
                "dex_examples_rust::ArbitrateDecisionRound",
                format!("arbitration of {} failed", round.round_id),
            ));
        }
        Ok(StepDecision::go_to(&AnswerRoundCandidates, outcome))
    }
}

/// Picks the lowest rank; the earlier admission breaks a tie.
/// With no candidate, the decision is the deadline branch.
fn decide_round(round: &DecisionRound, candidates: Vec<RoundCandidate>) -> RoundOutcome {
    let winner = candidates
        .iter()
        .min_by_key(|candidate| (candidate.rank, candidate.admission_order))
        .map(|candidate| candidate.key.clone());
    let Some(winner) = winner else {
        return RoundOutcome {
            claim_id: round.claim_id.clone(),
            round_number: round.round_number,
            decision: DECISION_DEADLINE.to_string(),
            answers: Vec::new(),
        };
    };
    let answers = candidates
        .into_iter()
        .map(|candidate| {
            let answer = if candidate.key == winner {
                ANSWER_CHOSEN
            } else {
                ANSWER_NOT_CHOSEN
            };
            CandidateAnswer {
                key: candidate.key,
                answer: answer.to_string(),
            }
        })
        .collect();
    RoundOutcome {
        claim_id: round.claim_id.clone(),
        round_number: round.round_number,
        decision: winner.event_type,
        answers,
    }
}

// dex:group group-id:recover group-label:"Recover"
// dex:explanation text:"Hands a round whose arbitration failed to the recovery Step with the round's locks."
#[derive(Default)]
pub struct HandOffFailedRound;

impl Step for HandOffFailedRound {
    type Input = DecisionRound;

    fn execute(&self, _context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        let options = round_step_options(&round.round_id);
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &RecoverDecisionRound,
            round,
            options,
        )]))
    }
}

// dex:group group-id:recover group-label:"Recover"
// dex:explanation text:"After arbitration exhausts its retries, closes the round and records the failure for every candidate."
#[derive(Default)]
pub struct RecoverDecisionRound;

impl Step for RecoverDecisionRound {
    type Input = DecisionRound;

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        if !is_round_open(context, &round.round_id)? {
            return Ok(StepDecision::dead_end());
        }
        ROUND_WINDOWS.set(context, &round.round_id, ROUND_WINDOW_CLOSED.to_string())?;
        let answers = read_round_candidates(context, &round.round_id)?
            .into_iter()
            .map(|candidate| CandidateAnswer {
                key: candidate.key,
                answer: ANSWER_ROUND_FAILED.to_string(),
            })
            .collect();
        let outcome = RoundOutcome {
            claim_id: round.claim_id,
            round_number: round.round_number,
            decision: DECISION_ARBITRATION_FAILED.to_string(),
            answers,
        };
        ROUND_OUTCOMES.set(context, &round.round_id, outcome.clone())?;
        Ok(StepDecision::go_to(&AnswerRoundCandidates, outcome))
    }
}

// dex:group group-id:answer group-label:"Answer"
// dex:explanation text:"Sends every candidate's answer without holding a lock, then routes on the round's decision."
#[derive(Default)]
pub struct AnswerRoundCandidates;

impl Step for AnswerRoundCandidates {
    type Input = RoundOutcome;

    fn execute(&self, _context: &mut Context, outcome: Self::Input) -> HandlerResult<StepDecision> {
        for answer in &outcome.answers {
            send_candidate_answer(answer);
        }
        match outcome.decision.as_str() {
            EVENT_APPROVAL => Ok(StepDecision::go_to(&PayClaim, outcome)),
            EVENT_WITHDRAWAL | EVENT_DENIAL => Ok(StepDecision::go_to(&CloseClaim, outcome)),
            DECISION_DEADLINE if outcome.round_number < MAX_REVIEW_ROUNDS => {
                let next_round = DecisionRound {
                    claim_id: outcome.claim_id,
                    round_number: outcome.round_number + 1,
                    round_id: round_id_of(outcome.round_number + 1),
                    fail_arbitration: false,
                };
                let options = round_step_options(&next_round.round_id);
                Ok(StepDecision::go_to_many([StepMovement::to_with_options(
                    &OpenDecisionRound,
                    next_round,
                    options,
                )]))
            }
            _ => Ok(StepDecision::go_to(&EscalateClaim, outcome)),
        }
    }
}

/// Logs in place of a notification. Key a real one by claim ID plus candidate key.
/// A Step retry can send again, so the receiver deduplicates.
fn send_candidate_answer(answer: &CandidateAnswer) {
    println!(
        "answer claim event: round {}, {} {}: {}",
        answer.key.round_id, answer.key.event_type, answer.key.event_id, answer.answer
    );
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the approved claim."
#[derive(Default)]
pub struct PayClaim;

impl Step for PayClaim {
    type Input = RoundOutcome;

    fn execute(&self, _context: &mut Context, outcome: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(outcome))
    }
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with the withdrawn or denied claim."
#[derive(Default)]
pub struct CloseClaim;

impl Step for CloseClaim {
    type Input = RoundOutcome;

    fn execute(&self, _context: &mut Context, outcome: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(outcome))
    }
}

// dex:group group-id:outcome group-label:"Outcome"
// dex:explanation text:"Completes the Flow with a claim that no round decided."
#[derive(Default)]
pub struct EscalateClaim;

impl Step for EscalateClaim {
    type Input = RoundOutcome;

    fn execute(&self, _context: &mut Context, outcome: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(outcome))
    }
}
