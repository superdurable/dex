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

//! Integration tests for the Deferred Choice, Critical Section, Cancel Case,
//! and Idle Timer with Resolution control-structure pattern Flows, and Child
//! Flows with Business Identity.

mod claim_decision_probe;
mod condition_order_probes;
mod offer_response_window_probe;
mod worker_harness;

use std::collections::BTreeMap;
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use claim_decision_probe::{
    ClaimDecisionProbeFlow, HELD_WITHDRAWAL_GATE, HeldWithdrawalReleaseGuard, ProbeClaimEvent,
    SUBMIT_CLAIM_WITHDRAWAL_WHEN_RELEASED, SUBMIT_PROBE_CLAIM_EVENTS,
    register_claim_decision_probe,
};
use condition_order_probes::{
    ACCEPT_PROBE_OFFER, CANCEL_PROBE_APPLICATION, CancelCaseOrderProbeFlow, ConditionOrderOutcome,
    DECIDE_PROBE_APPLICATION, DeferredChoiceOrderProbeFlow, OPEN_DECISION_PROBE_GATE,
    OPEN_OFFER_PROBE_GATE, REJECT_PROBE_OFFER, register_condition_order_probes,
};
use dex_examples_rust::control_patterns::cancel_case::{
    CANCEL_APPLICATION, DECIDE_APPLICATION, LoanApplication, LoanApplicationFlow, RunCreditCheck,
    STOPPED_CREDIT_CHECK_FLOW_ID,
};
use dex_examples_rust::control_patterns::child_flows_business_identity::{
    Order, OrderFulfillmentFlow, RECORD_SHIPMENT_OUTCOME, SHIPMENT_OUTCOME, SHIPMENT_RECORDS,
    SHIPMENT_REJECTED, SHIPMENT_STARTED, SHIPMENT_TIMEOUT, SHIPMENT_UNAVAILABLE, Shipment,
    ShipmentFlow, ShipmentRecord, ShipmentReport, ShipmentRequest, shipment_start_request_id,
};
use dex_examples_rust::control_patterns::critical_section::{
    ContractEdit, ContractEditFlow, ContractEditRecord,
};
use dex_examples_rust::control_patterns::deferred_choice::{
    ACCEPT_CUSTOMER_OFFER, AwaitOfferResponse, OFFER_RESPONSE_RECORDED,
    OFFER_RESPONSE_WINDOW_CLOSED, OfferResponseFlow, REJECT_CUSTOMER_OFFER,
    RouteResponseBeforeExpiry,
};
use dex_examples_rust::control_patterns::fail_fast::{
    ExpenseClaim, ExpenseReimbursementFlow, PAYOUT_OUTCOME, PayoutOutcome,
};
use dex_examples_rust::control_patterns::inbound_event_loop::{
    AwaitTicketMessage, CURRENT_TRANSCRIPT_CHUNK, MAX_REPLY_LENGTH, RESOLVE_TICKET,
    SEND_TICKET_REPLY, SupportTicketConversationFlow, TRANSCRIPT_CHUNKS,
};
use dex_examples_rust::control_patterns::locked_decision_rounds::{
    ANSWER_CHOSEN, ANSWER_NOT_CHOSEN, ANSWER_ROUND_FAILED, ArbitrateDecisionRound, CandidateAnswer,
    CandidateKey, ClaimDecisionFlow, ClaimReview, ClaimWithdrawal, DECISION_ARBITRATION_FAILED,
    DECISION_DEADLINE, EVENT_APPROVAL, EVENT_DENIAL, EVENT_WITHDRAWAL, GET_CURRENT_ROUND_ID,
    OpenDecisionRound, ROUND_OUTCOMES, ROUND_WINDOW_CLOSED, ROUND_WINDOWS, ReviewerDecision,
    RoundOutcome, SUBMISSION_RECEIVED, SUBMISSION_ROUND_CLOSED, round_id_of, round_invoke_options,
    submit_claim_withdrawal_with_round_locks, submit_reviewer_decision_with_round_locks,
};
use dex_examples_rust::data_storage::entity_flow::FakeAccountArchive;
use dex_examples_rust::patterns::control_long_running_work::{
    ProcessRecordBatch, REQUEST_STOP, RecordBackfillFlow, SET_BATCH_SIZE,
};
use dex_examples_rust::patterns::polling::FakeJobService;
use dex_examples_rust::shared::example_pull_worker_options;
use dex_examples_rust::{create_example_registry, create_worker_registry};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, Flow, FlowConfig, FlowResult, FlowStatus,
    IdReusePolicy, Rpc, SdkError, SdkResult, StartFlowOptions, Step, StepDurability,
    StepExecutionId, StopFlowOptions, TimerId, Value, WaitForStepCompletionOptions, Worker,
    WorkerOptions,
};
use offer_response_window_probe::{
    ACCEPT_GATED_PROBE_OFFER, ACCEPT_WINDOW_PROBE_OFFER, ACCEPT_WINDOW_PROBE_OFFER_WHEN_RELEASED,
    HELD_RESPONSE_GATE, HeldResponseReleaseGuard, OPEN_OFFER_DECISION_GATE, OPEN_WINDOW_PROBE_GATE,
    OfferResponseDecisionGateProbeFlow, OfferResponseWindowProbeFlow, REJECT_GATED_PROBE_OFFER,
    REJECT_WINDOW_PROBE_OFFER, register_offer_response_window_probe,
    wait_until_execute_waits_for_locks,
};
use tempfile::TempDir;
use worker_harness::{await_pull_registration, new_temporary_refund_flow};

const WAIT_TIMEOUT: Duration = Duration::from_secs(30);
const POLL_INTERVAL: Duration = Duration::from_millis(50);

struct ControlPatternsEnvironment {
    client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
    _cache_directory: TempDir,
    _refund_ledger_directory: TempDir,
}

impl ControlPatternsEnvironment {
    fn start() -> Self {
        let polling_jobs = Arc::new(FakeJobService::default());
        let server_address =
            std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
        let cache_directory = tempfile::tempdir().expect("create control patterns cache directory");
        let cache = Arc::new(
            BlobCache::open(
                BlobCacheConfig::new(cache_directory.path(), 64 * 1024 * 1024, 10_000)
                    .expect("valid control patterns cache config"),
            )
            .expect("open control patterns cache"),
        );
        let refund_ledger_directory =
            tempfile::tempdir().expect("create control patterns refund ledger directory");
        let (customer_refund_flow, _refund_billing) =
            new_temporary_refund_flow(refund_ledger_directory.path());
        let client = Arc::new(
            Client::try_new(
                create_example_registry(Arc::clone(&polling_jobs), customer_refund_flow.clone())
                    .and_then(register_condition_order_probes)
                    .and_then(register_offer_response_window_probe)
                    .and_then(register_claim_decision_probe)
                    .expect("register Rust examples"),
                Arc::clone(&cache),
                ClientOptions::new().server_address(server_address.clone()),
            )
            .expect("create control patterns Client"),
        );
        let worker_registry = create_worker_registry(
            Arc::clone(&client),
            polling_jobs,
            customer_refund_flow,
            Arc::new(FakeAccountArchive::default()),
        )
        .and_then(register_condition_order_probes)
        .and_then(register_offer_response_window_probe)
        .and_then(register_claim_decision_probe)
        .expect("register Rust example Worker");
        let worker_options = WorkerOptions::new()
            .server_address(&server_address)
            .pull(example_pull_worker_options());
        let worker = Arc::new(
            Worker::try_new(worker_registry, Arc::clone(&cache), worker_options)
                .expect("create control patterns Worker"),
        );
        let thread_worker = Arc::clone(&worker);
        let worker_thread = thread::Builder::new()
            .name("dex-control-patterns-worker".to_string())
            .spawn(move || thread_worker.start())
            .expect("start control patterns Worker thread");
        await_pull_registration(&worker);
        client.health_check().expect("Dex health check");
        Self {
            client,
            worker,
            worker_thread: Some(worker_thread),
            cache,
            _cache_directory: cache_directory,
            _refund_ledger_directory: refund_ledger_directory,
        }
    }

    fn start_flow<SomeFlow: Flow>(
        &self,
        flow: &SomeFlow,
        prefix: &str,
        input: SomeFlow::StartInput,
    ) -> String {
        let flow_id = unique_flow_id(prefix);
        self.client
            .start_flow(flow, &flow_id, input)
            .unwrap_or_else(|error| panic!("start {}: {error}", flow.flow_type()));
        flow_id
    }

    fn invoke<Input: Value, Output: Value>(
        &self,
        flow_id: &str,
        rpc: Rpc<Input, Output>,
        input: Input,
    ) -> Output {
        self.client
            .invoke_rpc(flow_id, rpc, input)
            .unwrap_or_else(|error| panic!("invoke RPC on {flow_id}: {error}"))
    }

    fn wait_for_step<SomeStep: Step>(&self, flow_id: &str, step: &SomeStep) {
        self.client
            .wait_for_step_completion(
                flow_id,
                StepExecutionId::of(step).execution_number(1),
                WaitForStepCompletionOptions::new().request_timeout(WAIT_TIMEOUT),
            )
            .unwrap_or_else(|error| panic!("wait for {}-1: {error}", step.step_type()));
    }

    fn wait_for_closed_flow(&self, flow_id: &str, expected: FlowStatus) -> FlowResult {
        let result = self
            .client
            .wait_for_flow_with_timeout(flow_id, WAIT_TIMEOUT)
            .unwrap_or_else(|error| panic!("wait for {flow_id}: {error}"));
        assert_eq!(
            result.status(),
            expected,
            "{flow_id} closed with {:?}: {:?}",
            result.error_type(),
            result.error_message()
        );
        result
    }

    fn payout_outcome(&self, flow_id: &str) -> PayoutOutcome {
        let (outcome,) = self
            .client
            .get_attributes(flow_id, (&*PAYOUT_OUTCOME,))
            .unwrap_or_else(|error| panic!("read PayoutOutcome of {flow_id}: {error}"));
        outcome.unwrap_or_else(|| panic!("{flow_id} has no PayoutOutcome"))
    }

    fn wait_for_completed_flow(&self, flow_id: &str) -> FlowResult {
        self.wait_for_closed_flow(flow_id, FlowStatus::Completed)
    }

    /// Retries until the Timer of `AwaitOfferResponse` is registered.
    fn skip_offer_expiry(&self, flow_id: &str) {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            match self.client.skip_timer(
                flow_id,
                StepExecutionId::of(&AwaitOfferResponse),
                TimerId::by_condition_index(0),
            ) {
                Ok(()) => return,
                Err(error) => assert!(
                    Instant::now() < deadline,
                    "skip the offer expiry of {flow_id}: {error}"
                ),
            }
            thread::sleep(POLL_INTERVAL);
        }
    }

    fn poll_flow_status_until(&self, flow_id: &str, expected: FlowStatus) {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            let status = self
                .client
                .describe_flow(flow_id)
                .unwrap_or_else(|error| panic!("describe {flow_id}: {error}"))
                .status;
            if status == expected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "{flow_id} stayed {status:?}, expected {expected:?}"
            );
            thread::sleep(POLL_INTERVAL);
        }
    }

    fn contract_edit_records(&self, flow_id: &str) -> Vec<ContractEditRecord> {
        let result = self.wait_for_completed_flow(flow_id);
        let mut outputs = outputs_of::<Vec<ContractEditRecord>>(&result, "FinishContractEdits");
        assert_eq!(
            outputs.len(),
            1,
            "exactly one FinishContractEdits completion"
        );
        outputs.remove(0)
    }

    /// Asserts that legal ended with `legal_outcome`, finance still saved,
    /// and the edits never overlapped.
    fn assert_contract_edit_outcomes(&self, flow_id: &str, legal_outcome: &str) {
        let records = self.contract_edit_records(flow_id);
        let outcomes = records
            .iter()
            .map(|record| (record.reviewer.as_str(), record.outcome.as_str()))
            .collect::<BTreeMap<_, _>>();
        assert_eq!(
            outcomes,
            BTreeMap::from([("finance", "saved"), ("legal", legal_outcome)])
        );
        assert_contract_edits_do_not_overlap(&records);
    }
}

impl Drop for ControlPatternsEnvironment {
    fn drop(&mut self) {
        self.worker.stop();
        if let Some(worker_thread) = self.worker_thread.take() {
            worker_thread
                .join()
                .expect("join control patterns Worker")
                .expect("stop control patterns Worker");
        }
        self.cache.close().expect("close control patterns cache");
    }
}

#[derive(Clone, Copy, Debug)]
enum OfferResponse {
    Accept,
    Reject,
    Expire,
}

#[test]
#[ignore = "requires dexcli dev"]
fn deferred_choice_routes_on_the_customer_response() {
    let environment = ControlPatternsEnvironment::start();
    for (response, expected_step, expected_output) in [
        (OfferResponse::Accept, "FulfillOffer", "fulfilled offer-1"),
        (
            OfferResponse::Reject,
            "CloseRejectedOffer",
            "rejected offer-1",
        ),
        (OfferResponse::Expire, "ExpireOffer", "expired offer-1"),
    ] {
        let flow_id = environment.start_flow(
            &OfferResponseFlow::default(),
            "deferred-choice",
            "offer-1".to_string(),
        );
        match response {
            OfferResponse::Accept => {
                environment.invoke(&flow_id, ACCEPT_CUSTOMER_OFFER, "looks good".to_string());
            }
            OfferResponse::Reject => {
                environment.invoke(&flow_id, REJECT_CUSTOMER_OFFER, "too expensive".to_string());
            }
            OfferResponse::Expire => environment.skip_offer_expiry(&flow_id),
        }
        let result = environment.wait_for_completed_flow(&flow_id);
        assert_eq!(
            completion_step_types(&result),
            [expected_step],
            "{response:?}"
        );
        assert_eq!(
            outputs_of::<String>(&result, expected_step),
            [expected_output],
            "{response:?}"
        );
    }
}

#[test]
#[ignore = "requires dexcli dev"]
fn fail_fast_routes_a_rejected_bank_account_after_one_attempt() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ExpenseReimbursementFlow::default(),
        "pattern-fail-fast",
        ExpenseClaim {
            amount_cents: 12_000,
            bank_account: "not-a-bank-account".to_string(),
        },
    );
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(completion_step_types(&result), ["RecordRejectedClaim"]);
    assert_eq!(
        outputs_of::<String>(&result, "RecordRejectedClaim"),
        ["rejected: bank account is invalid"]
    );
    assert_eq!(
        environment.payout_outcome(&flow_id),
        PayoutOutcome {
            status: "REJECTED".to_string(),
            detail: "bank account is invalid".to_string(),
            submit_attempt: 1,
        }
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn fail_fast_retries_a_provider_timeout() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ExpenseReimbursementFlow::default(),
        "pattern-fail-fast",
        ExpenseClaim {
            amount_cents: 12_000,
            bank_account: "12345678".to_string(),
        },
    );
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(completion_step_types(&result), ["SubmitPayout"]);
    assert_eq!(
        environment.payout_outcome(&flow_id),
        PayoutOutcome {
            status: "PAID".to_string(),
            detail: format!("payout-{flow_id}"),
            submit_attempt: 2,
        }
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn deferred_choice_response_after_the_decision_gets_window_closed() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &OfferResponseWindowProbeFlow::default(),
        "deferred-choice-window",
        "offer-3".to_string(),
    );
    let outcome = environment.invoke(&flow_id, ACCEPT_WINDOW_PROBE_OFFER, "yes".to_string());
    assert_eq!(outcome, OFFER_RESPONSE_RECORDED);
    environment.wait_for_step(&flow_id, &AwaitOfferResponse);

    let outcome = environment.invoke(
        &flow_id,
        REJECT_WINDOW_PROBE_OFFER,
        "changed my mind".to_string(),
    );
    assert_eq!(outcome, OFFER_RESPONSE_WINDOW_CLOSED);

    environment.invoke(&flow_id, OPEN_WINDOW_PROBE_GATE, ());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<String>(&result, "FulfillOffer"),
        ["fulfilled offer-3"]
    );
    assert!(outputs_of::<String>(&result, "CloseRejectedOffer").is_empty());
}

#[test]
#[ignore = "requires dexcli dev"]
fn deferred_choice_second_reply_gets_window_closed_before_the_decision() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &OfferResponseDecisionGateProbeFlow::default(),
        "deferred-choice-double",
        "offer-5".to_string(),
    );
    // AwaitOfferResponse has not started, so only the first reply can close the window.
    let first = environment.invoke(&flow_id, ACCEPT_GATED_PROBE_OFFER, "yes".to_string());
    let second = environment.invoke(&flow_id, REJECT_GATED_PROBE_OFFER, "no".to_string());
    assert_eq!(first, OFFER_RESPONSE_RECORDED);
    assert_eq!(second, OFFER_RESPONSE_WINDOW_CLOSED);

    environment.invoke(&flow_id, OPEN_OFFER_DECISION_GATE, ());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<String>(&result, "FulfillOffer"),
        ["fulfilled offer-5"]
    );
    assert!(outputs_of::<String>(&result, "CloseRejectedOffer").is_empty());
    assert!(outputs_of::<String>(&result, "ExpireOffer").is_empty());
}

#[test]
#[ignore = "requires dexcli dev"]
fn deferred_choice_response_committed_after_the_timer_won_is_taken() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &OfferResponseWindowProbeFlow::default(),
        "deferred-choice-late",
        "offer-4".to_string(),
    );
    let _release_on_failure = HeldResponseReleaseGuard;
    // The Worker runs on its own thread, so the held RPC does not block this test.
    let held_response = {
        let client = Arc::clone(&environment.client);
        let flow_id = flow_id.clone();
        thread::spawn(move || {
            client.invoke_rpc(
                &flow_id,
                ACCEPT_WINDOW_PROBE_OFFER_WHEN_RELEASED,
                "yes, just in time".to_string(),
            )
        })
    };
    assert!(
        HELD_RESPONSE_GATE.wait_until_entered(WAIT_TIMEOUT),
        "{flow_id}: the held response RPC never ran"
    );
    // The Timer wins while the RPC holds the window lock, so Execute waits for the RPC.
    environment.skip_offer_expiry(&flow_id);
    let run_id = environment
        .client
        .describe_flow(&flow_id)
        .unwrap_or_else(|error| panic!("describe {flow_id}: {error}"))
        .run_id;
    assert!(
        wait_until_execute_waits_for_locks(&flow_id, &run_id, "AwaitOfferResponse", WAIT_TIMEOUT),
        "{flow_id}: AwaitOfferResponse Execute never waited for the window lock"
    );
    HELD_RESPONSE_GATE.release();
    let outcome = held_response
        .join()
        .expect("join the held response RPC")
        .unwrap_or_else(|error| panic!("held response RPC on {flow_id}: {error}"));
    assert_eq!(outcome, OFFER_RESPONSE_RECORDED);

    environment.wait_for_step(&flow_id, &RouteResponseBeforeExpiry);
    environment.invoke(&flow_id, OPEN_WINDOW_PROBE_GATE, ());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<String>(&result, "FulfillOffer"),
        ["fulfilled offer-4"]
    );
    assert!(outputs_of::<String>(&result, "ExpireOffer").is_empty());
}

/// Starts a claim review and waits until its first round is open.
fn start_claim_review<SomeFlow: Flow<StartInput = ClaimReview>>(
    environment: &ControlPatternsEnvironment,
    flow: &SomeFlow,
    prefix: &str,
    review: ClaimReview,
) -> String {
    let flow_id = environment.start_flow(flow, prefix, review);
    wait_for_open_round(environment, &flow_id, 1);
    flow_id
}

fn wait_for_open_round(environment: &ControlPatternsEnvironment, flow_id: &str, round_number: u32) {
    environment
        .client
        .wait_for_step_completion(
            flow_id,
            StepExecutionId::of(&OpenDecisionRound).execution_number(round_number),
            WaitForStepCompletionOptions::new().request_timeout(WAIT_TIMEOUT),
        )
        .unwrap_or_else(|error| panic!("wait for OpenDecisionRound-{round_number}: {error}"));
}

/// Runs `call` on its own thread and panics when it has no answer within `WAIT_TIMEOUT`.
fn call_within_wait_timeout<T: Send + 'static>(
    target: String,
    call: impl FnOnce() -> T + Send + 'static,
) -> T {
    let (answer_sender, answer_receiver) = mpsc::channel();
    // The receiver is gone only after the timeout panic below, so the send result is not joined.
    thread::spawn(move || answer_sender.send(call()));
    answer_receiver
        .recv_timeout(WAIT_TIMEOUT)
        .unwrap_or_else(|error| panic!("{target}: no answer within {WAIT_TIMEOUT:?}: {error}"))
}

/// Retries lock conflicts and panics on any other error; callers bound the total time.
fn retry_lock_conflicts<T>(target: &str, submit: impl Fn() -> SdkResult<T>) -> T {
    loop {
        match submit() {
            Ok(output) => return output,
            Err(SdkError::RpcLockConflict { .. }) => thread::sleep(POLL_INTERVAL),
            Err(error) => panic!("{target}: {error}"),
        }
    }
}

/// Calls a submission RPC with the round's locks and retries lock conflicts.
fn submit_to_round<Input, Output>(
    client: &Arc<Client>,
    flow_id: &str,
    rpc: Rpc<Input, Output>,
    round_id: &str,
    input: Input,
) -> Output
where
    Input: Value + Clone + Send + 'static,
    Output: Value + Send + 'static,
{
    let client = Arc::clone(client);
    let target = format!("submit to {round_id} of {flow_id}");
    let (flow_id, round_id) = (flow_id.to_string(), round_id.to_string());
    call_within_wait_timeout(target.clone(), move || {
        retry_lock_conflicts(&target, || {
            client.invoke_rpc_with_options(
                &flow_id,
                rpc,
                input.clone(),
                round_invoke_options(&round_id),
            )
        })
    })
}

fn submit_reviewer_decision(
    client: &Arc<Client>,
    flow_id: &str,
    request_id: &str,
    decision: ReviewerDecision,
) -> String {
    let client = Arc::clone(client);
    let target = format!("submit to {} of {flow_id}", decision.round_id);
    let (flow_id, request_id) = (flow_id.to_string(), request_id.to_string());
    call_within_wait_timeout(target.clone(), move || {
        retry_lock_conflicts(&target, || {
            submit_reviewer_decision_with_round_locks(
                &client,
                &flow_id,
                &request_id,
                decision.clone(),
            )
        })
    })
}

fn submit_claim_withdrawal(
    client: &Arc<Client>,
    flow_id: &str,
    request_id: &str,
    withdrawal: ClaimWithdrawal,
) -> String {
    let client = Arc::clone(client);
    let target = format!("submit to {} of {flow_id}", withdrawal.round_id);
    let (flow_id, request_id) = (flow_id.to_string(), request_id.to_string());
    call_within_wait_timeout(target.clone(), move || {
        retry_lock_conflicts(&target, || {
            submit_claim_withdrawal_with_round_locks(
                &client,
                &flow_id,
                &request_id,
                withdrawal.clone(),
            )
        })
    })
}

/// Reads one round's window and outcome directly from the Flow.
fn read_round_record(
    client: &Client,
    flow_id: &str,
    round_id: &str,
) -> (Option<String>, Option<RoundOutcome>) {
    client
        .get_attributes(
            flow_id,
            (
                &ROUND_WINDOWS.instance(round_id),
                &ROUND_OUTCOMES.instance(round_id),
            ),
        )
        .unwrap_or_else(|error| panic!("read {round_id} of {flow_id}: {error}"))
}

/// Retries until the deadline Timer of one `ArbitrateDecisionRound` execution is registered.
fn skip_round_deadline(environment: &ControlPatternsEnvironment, flow_id: &str, round_number: u32) {
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        match environment.client.skip_timer(
            flow_id,
            StepExecutionId::of(&ArbitrateDecisionRound).execution_number(round_number),
            TimerId::by_condition_index(0),
        ) {
            Ok(()) => return,
            Err(error) => assert!(
                Instant::now() < deadline,
                "skip the round {round_number} deadline of {flow_id}: {error}"
            ),
        }
        thread::sleep(POLL_INTERVAL);
    }
}

/// Waits for the Flow and returns the outcome of its only completion Step.
fn claim_outcome(
    environment: &ControlPatternsEnvironment,
    flow_id: &str,
    step_type: &str,
) -> RoundOutcome {
    let result = environment.wait_for_completed_flow(flow_id);
    let step_types = result
        .completions()
        .iter()
        .map(|completion| completion.step_type.clone())
        .collect::<Vec<_>>();
    assert_eq!(step_types, [step_type], "{flow_id}");
    outputs_of::<RoundOutcome>(&result, step_type).remove(0)
}

fn first_round_answer(event_type: &str, event_id: &str, answer: &str) -> CandidateAnswer {
    CandidateAnswer {
        key: CandidateKey {
            round_id: round_id_of(1),
            event_type: event_type.to_string(),
            event_id: event_id.to_string(),
        },
        answer: answer.to_string(),
    }
}

fn claim_review(claim_id: &str, fail_arbitration: bool) -> ClaimReview {
    ClaimReview {
        claim_id: claim_id.to_string(),
        fail_arbitration,
    }
}

fn reviewer_decision(event_id: &str, approved: bool) -> ReviewerDecision {
    ReviewerDecision {
        round_id: round_id_of(1),
        event_id: event_id.to_string(),
        approved,
    }
}

fn claim_withdrawal(round_id: &str, event_id: &str) -> ClaimWithdrawal {
    ClaimWithdrawal {
        round_id: round_id.to_string(),
        event_id: event_id.to_string(),
    }
}

fn probe_decision(event_id: &str, approved: bool) -> ProbeClaimEvent {
    ProbeClaimEvent {
        decision: Some(reviewer_decision(event_id, approved)),
        ..ProbeClaimEvent::default()
    }
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_approve_the_admitted_decision() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-approve",
        claim_review("claim-1", false),
    );
    let round_id = environment
        .client
        .invoke_rpc_without_input(&flow_id, GET_CURRENT_ROUND_ID)
        .unwrap_or_else(|error| panic!("read the current round of {flow_id}: {error}"));
    assert_eq!(round_id, round_id_of(1));

    let outcome = submit_reviewer_decision(
        &environment.client,
        &flow_id,
        "review-1-submit",
        reviewer_decision("review-1", true),
    );
    assert_eq!(outcome, SUBMISSION_RECEIVED);

    let claim = claim_outcome(&environment, &flow_id, "PayClaim");
    assert_eq!(claim.decision, EVENT_APPROVAL);
    assert_eq!(
        claim.answers,
        [first_round_answer(
            EVENT_APPROVAL,
            "review-1",
            ANSWER_CHOSEN
        )]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_rank_a_withdrawal_over_decisions() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionProbeFlow::default(),
        "locked-rounds-rank",
        claim_review("claim-2", false),
    );
    let outcomes = submit_to_round(
        &environment.client,
        &flow_id,
        SUBMIT_PROBE_CLAIM_EVENTS,
        &round_id_of(1),
        vec![
            probe_decision("review-1", true),
            probe_decision("review-1", true),
            probe_decision("review-2", false),
            ProbeClaimEvent {
                withdrawal: Some(claim_withdrawal(&round_id_of(1), "withdraw-1")),
                ..ProbeClaimEvent::default()
            },
        ],
    );
    assert_eq!(outcomes, [SUBMISSION_RECEIVED; 4]);

    let claim = claim_outcome(&environment, &flow_id, "CloseClaim");
    assert_eq!(claim.decision, EVENT_WITHDRAWAL);
    // The retried approval added no second candidate.
    assert_eq!(
        claim.answers,
        [
            first_round_answer(EVENT_APPROVAL, "review-1", ANSWER_NOT_CHOSEN),
            first_round_answer(EVENT_DENIAL, "review-2", ANSWER_NOT_CHOSEN),
            first_round_answer(EVENT_WITHDRAWAL, "withdraw-1", ANSWER_CHOSEN),
        ]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_break_a_tie_by_admission_order() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionProbeFlow::default(),
        "locked-rounds-tie",
        claim_review("claim-3", false),
    );
    let outcomes = submit_to_round(
        &environment.client,
        &flow_id,
        SUBMIT_PROBE_CLAIM_EVENTS,
        &round_id_of(1),
        vec![
            probe_decision("review-1", false),
            probe_decision("review-2", true),
        ],
    );
    assert_eq!(outcomes, [SUBMISSION_RECEIVED; 2]);

    let claim = claim_outcome(&environment, &flow_id, "CloseClaim");
    assert_eq!(claim.decision, EVENT_DENIAL);
    assert_eq!(
        claim.answers,
        [
            first_round_answer(EVENT_DENIAL, "review-1", ANSWER_CHOSEN),
            first_round_answer(EVENT_APPROVAL, "review-2", ANSWER_NOT_CHOSEN),
        ]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_reject_a_late_submission_for_a_closed_round() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-deadline",
        claim_review("claim-4", false),
    );
    skip_round_deadline(&environment, &flow_id, 1);
    wait_for_open_round(&environment, &flow_id, 2);
    let current_round = environment
        .client
        .invoke_rpc_without_input(&flow_id, GET_CURRENT_ROUND_ID)
        .unwrap_or_else(|error| panic!("read the current round of {flow_id}: {error}"));
    assert_eq!(current_round, round_id_of(2));

    // A late submission for the first round never reaches the second.
    let late = submit_claim_withdrawal(
        &environment.client,
        &flow_id,
        "withdraw-late-submit",
        claim_withdrawal(&round_id_of(1), "withdraw-late"),
    );
    assert_eq!(late, SUBMISSION_ROUND_CLOSED);

    skip_round_deadline(&environment, &flow_id, 2);
    let claim = claim_outcome(&environment, &flow_id, "EscalateClaim");
    assert_eq!(claim.decision, DECISION_DEADLINE);
    assert_eq!(claim.round_number, 2);
    assert!(claim.answers.is_empty());
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_keep_a_candidate_admitted_after_the_timer_fired_eligible() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionProbeFlow::default(),
        "locked-rounds-late",
        claim_review("claim-5", false),
    );
    let _release_on_failure = HeldWithdrawalReleaseGuard;
    // The Worker runs on its own thread, so the held RPC does not block this test.
    let held_withdrawal = {
        let client = Arc::clone(&environment.client);
        let flow_id = flow_id.clone();
        thread::spawn(move || {
            submit_to_round(
                &client,
                &flow_id,
                SUBMIT_CLAIM_WITHDRAWAL_WHEN_RELEASED,
                &round_id_of(1),
                claim_withdrawal(&round_id_of(1), "withdraw-1"),
            )
        })
    };
    assert!(
        HELD_WITHDRAWAL_GATE.wait_until_entered(WAIT_TIMEOUT),
        "{flow_id}: the held withdrawal RPC never ran"
    );
    // The Timer wins while the RPC holds the round's locks, so Execute waits for the RPC.
    skip_round_deadline(&environment, &flow_id, 1);
    let run_id = environment
        .client
        .describe_flow(&flow_id)
        .unwrap_or_else(|error| panic!("describe {flow_id}: {error}"))
        .run_id;
    assert!(
        wait_until_execute_waits_for_locks(
            &flow_id,
            &run_id,
            "ArbitrateDecisionRound",
            WAIT_TIMEOUT
        ),
        "{flow_id}: ArbitrateDecisionRound Execute never waited for the round's locks"
    );
    HELD_WITHDRAWAL_GATE.release();
    let outcome = held_withdrawal
        .join()
        .expect("join the held withdrawal RPC");
    assert_eq!(outcome, SUBMISSION_RECEIVED);

    let claim = claim_outcome(&environment, &flow_id, "CloseClaim");
    assert_eq!(claim.decision, EVENT_WITHDRAWAL);
    assert_eq!(claim.round_number, 1);
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_close_the_round_on_the_failure_route() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-failure",
        claim_review("claim-6", true),
    );
    let outcome = submit_reviewer_decision(
        &environment.client,
        &flow_id,
        "review-1-submit",
        reviewer_decision("review-1", true),
    );
    assert_eq!(outcome, SUBMISSION_RECEIVED);

    let claim = claim_outcome(&environment, &flow_id, "EscalateClaim");
    assert_eq!(claim.decision, DECISION_ARBITRATION_FAILED);
    assert_eq!(
        claim.answers,
        [first_round_answer(
            EVENT_APPROVAL,
            "review-1",
            ANSWER_ROUND_FAILED
        )]
    );
    // The failed attempts staged a closed window and an approval; recovery found the window open.
    let (window, recorded) = read_round_record(&environment.client, &flow_id, &round_id_of(1));
    assert_eq!(window.as_deref(), Some(ROUND_WINDOW_CLOSED));
    assert_eq!(recorded, Some(claim));
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_answer_closed_for_an_unknown_round() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-unknown",
        claim_review("claim-7", false),
    );
    // A submission that names a round other than the open one is never received.
    let wrong = submit_claim_withdrawal(
        &environment.client,
        &flow_id,
        "withdraw-wrong-submit",
        claim_withdrawal(&round_id_of(9), "withdraw-wrong"),
    );
    assert_eq!(wrong, SUBMISSION_ROUND_CLOSED);

    let outcome = submit_reviewer_decision(
        &environment.client,
        &flow_id,
        "review-1-submit",
        reviewer_decision("review-1", true),
    );
    assert_eq!(outcome, SUBMISSION_RECEIVED);
    let claim = claim_outcome(&environment, &flow_id, "PayClaim");
    assert_eq!(
        claim.answers,
        [first_round_answer(
            EVENT_APPROVAL,
            "review-1",
            ANSWER_CHOSEN
        )]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_return_the_recorded_result_to_a_same_id_retry() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-retry",
        claim_review("claim-8", false),
    );
    let approval = reviewer_decision("review-1", true);
    let outcome = submit_reviewer_decision(
        &environment.client,
        &flow_id,
        "review-1-submit",
        approval.clone(),
    );
    assert_eq!(outcome, SUBMISSION_RECEIVED);
    let claim = claim_outcome(&environment, &flow_id, "PayClaim");

    // The round is closed now, yet the retry returns the recorded result and adds nothing.
    let retried =
        submit_reviewer_decision(&environment.client, &flow_id, "review-1-submit", approval);
    assert_eq!(retried, SUBMISSION_RECEIVED);
    let (window, recorded) = read_round_record(&environment.client, &flow_id, &round_id_of(1));
    assert_eq!(window.as_deref(), Some(ROUND_WINDOW_CLOSED));
    assert_eq!(claim.answers.len(), 1);
    assert_eq!(recorded, Some(claim));
}

#[test]
#[ignore = "requires dexcli dev"]
fn locked_decision_rounds_reject_a_new_submission_after_the_flow_closed() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = start_claim_review(
        &environment,
        &ClaimDecisionFlow::default(),
        "locked-rounds-closed-flow",
        claim_review("claim-9", false),
    );
    let outcome = submit_reviewer_decision(
        &environment.client,
        &flow_id,
        "review-1-submit",
        reviewer_decision("review-1", true),
    );
    assert_eq!(outcome, SUBMISSION_RECEIVED);
    claim_outcome(&environment, &flow_id, "PayClaim");

    // Dex rejects a new request before the handler runs, so the caller gets an error, not "closed".
    let client = Arc::clone(&environment.client);
    let late_flow_id = flow_id.clone();
    let late = call_within_wait_timeout(
        format!("late withdrawal to {} of {flow_id}", round_id_of(1)),
        move || {
            submit_claim_withdrawal_with_round_locks(
                &client,
                &late_flow_id,
                "withdraw-late-submit",
                claim_withdrawal(&round_id_of(1), "withdraw-late"),
            )
        },
    );
    assert!(
        matches!(late, Err(SdkError::FlowNotActiveOrNotFound { .. })),
        "{flow_id}: {late:?}"
    );
}

/// At the default batch size the backfill needs 100 seconds, longer than the wait timeout.
#[test]
#[ignore = "requires dexcli dev"]
fn control_long_running_work_reads_the_batch_size_each_batch() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &RecordBackfillFlow::default(),
        "control-long-running-work-batch",
        (),
    );
    for invalid_size in [0, 1001] {
        let error = environment
            .client
            .invoke_rpc(&flow_id, SET_BATCH_SIZE, invalid_size)
            .expect_err("an out-of-range batch size is rejected");
        assert!(
            error
                .to_string()
                .contains("batch size must be between 1 and 1000"),
            "{error}"
        );
    }
    // The first batch has used the default size, so a later batch must read the new one.
    environment.wait_for_step(&flow_id, &ProcessRecordBatch);
    environment.invoke(&flow_id, SET_BATCH_SIZE, 1000);

    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(single_output(&result), "processed 1000 records");
}

#[test]
#[ignore = "requires dexcli dev"]
fn control_long_running_work_stops_before_the_next_batch() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &RecordBackfillFlow::default(),
        "control-long-running-work-stop",
        (),
    );
    environment.wait_for_step(&flow_id, &ProcessRecordBatch);
    environment
        .client
        .invoke_rpc_without_input(&flow_id, REQUEST_STOP)
        .unwrap_or_else(|error| panic!("request stop on {flow_id}: {error}"));

    let result = environment.wait_for_completed_flow(&flow_id);
    let output = single_output(&result);
    let record: i64 = output
        .strip_prefix("stopped before record ")
        .and_then(|record| record.parse().ok())
        .unwrap_or_else(|| panic!("unexpected stop output: {output}"));
    assert!(record >= 11, "{output}");
}

#[test]
#[ignore = "requires dexcli dev"]
fn inbound_event_loop_records_replies_before_the_resolution() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &SupportTicketConversationFlow::default(),
        "inbound-event-loop",
        String::new(),
    );
    let blank_reply = environment
        .client
        .invoke_rpc(&flow_id, SEND_TICKET_REPLY, "  ".to_string())
        .expect_err("a blank reply is rejected");
    assert!(
        blank_reply.to_string().contains("reply text is required"),
        "{blank_reply}"
    );
    let blank_reason = environment
        .client
        .invoke_rpc(&flow_id, RESOLVE_TICKET, " ".to_string())
        .expect_err("a blank resolution is rejected");
    assert!(
        blank_reason
            .to_string()
            .contains("resolution reason is required"),
        "{blank_reason}"
    );

    let replies = ["printer is offline", "restarted it, still offline"];
    for reply in replies {
        environment.invoke(&flow_id, SEND_TICKET_REPLY, reply.to_string());
    }
    wait_for_ticket_transcript(&environment, &flow_id, &replies);
    environment.invoke(
        &flow_id,
        RESOLVE_TICKET,
        "replaced the network cable".to_string(),
    );

    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        single_output(&result),
        "resolved: replaced the network cable"
    );
    assert_eq!(ticket_transcript_texts(&environment, &flow_id), replies);
}

#[test]
#[ignore = "requires dexcli dev"]
fn inbound_event_loop_counts_reply_length_in_characters() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &SupportTicketConversationFlow::default(),
        "inbound-event-loop-length",
        String::new(),
    );
    // Each emoji is one character but four UTF-8 bytes and two UTF-16 code units.
    let longest_reply = "😀".repeat(MAX_REPLY_LENGTH);

    let too_long = environment
        .client
        .invoke_rpc(&flow_id, SEND_TICKET_REPLY, format!("{longest_reply}😀"))
        .expect_err("a reply over the limit is rejected");
    assert!(
        too_long
            .to_string()
            .contains("reply text exceeds 4000 characters"),
        "{too_long}"
    );
    environment.invoke(&flow_id, SEND_TICKET_REPLY, longest_reply.clone());
    environment.invoke(&flow_id, RESOLVE_TICKET, "answered".to_string());

    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(single_output(&result), "resolved: answered");
    assert_eq!(
        ticket_transcript_texts(&environment, &flow_id),
        [longest_reply.as_str()]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn inbound_event_loop_closes_a_quiet_ticket() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &SupportTicketConversationFlow::default(),
        "inbound-event-loop-inactive",
        String::new(),
    );
    environment.invoke(&flow_id, SEND_TICKET_REPLY, "is anyone there?".to_string());
    wait_for_ticket_transcript(&environment, &flow_id, &["is anyone there?"]);

    // The reply ended execution 1, so execution 2 holds the inactivity Timer.
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        match environment.client.skip_timer(
            &flow_id,
            StepExecutionId::of(&AwaitTicketMessage).execution_number(2),
            TimerId::by_condition_index(0),
        ) {
            Ok(()) => break,
            Err(error) => assert!(
                Instant::now() < deadline,
                "skip the inactivity Timer of {flow_id}: {error}"
            ),
        }
        thread::sleep(POLL_INTERVAL);
    }

    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(single_output(&result), "closed after inactivity");
}

/// Reads the reply texts of the current transcript chunk with a Client Attribute read.
fn ticket_transcript_texts(environment: &ControlPatternsEnvironment, flow_id: &str) -> Vec<String> {
    let (chunk,) = environment
        .client
        .get_attributes(
            flow_id,
            (&TRANSCRIPT_CHUNKS.instance(CURRENT_TRANSCRIPT_CHUNK),),
        )
        .unwrap_or_else(|error| panic!("read the transcript of {flow_id}: {error}"));
    chunk
        .unwrap_or_default()
        .replies
        .into_iter()
        .map(|reply| reply.text)
        .collect()
}

/// Polls the current transcript chunk until it holds exactly `expected`.
fn wait_for_ticket_transcript(
    environment: &ControlPatternsEnvironment,
    flow_id: &str,
    expected: &[&str],
) {
    let deadline = Instant::now() + WAIT_TIMEOUT;
    loop {
        let texts = ticket_transcript_texts(environment, flow_id);
        if texts == expected {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{flow_id} transcript is {texts:?}, expected {expected:?}"
        );
        thread::sleep(POLL_INTERVAL);
    }
}

fn single_output(result: &FlowResult) -> String {
    let outputs = result
        .completions()
        .iter()
        .map(|completion| {
            completion
                .decode::<String>()
                .unwrap_or_else(|error| panic!("decode the ticket outcome: {error}"))
        })
        .collect::<Vec<_>>();
    assert_eq!(outputs.len(), 1, "{outputs:?}");
    outputs[0].clone()
}

#[test]
#[ignore = "requires dexcli dev"]
fn critical_section_runs_one_edit_at_a_time() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ContractEditFlow::default(),
        "critical-section",
        vec![
            contract_edit("legal"),
            contract_edit("finance"),
            contract_edit("procurement"),
        ],
    );
    let records = environment.contract_edit_records(&flow_id);
    let mut reviewers = records
        .iter()
        .map(|record| record.reviewer.as_str())
        .collect::<Vec<_>>();
    reviewers.sort_unstable();
    assert_eq!(reviewers, ["finance", "legal", "procurement"]);
    for record in &records {
        assert_eq!(record.outcome, "saved", "{record:?}");
    }
    assert_contract_edits_do_not_overlap(&records);
}

#[test]
#[ignore = "requires dexcli dev"]
fn critical_section_returns_the_token_when_an_edit_fails() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ContractEditFlow::default(),
        "critical-section-failure",
        vec![
            ContractEdit {
                should_fail_edit: true,
                ..contract_edit("legal")
            },
            contract_edit("finance"),
        ],
    );
    environment.assert_contract_edit_outcomes(&flow_id, "failed");
}

#[test]
#[ignore = "requires dexcli dev"]
fn critical_section_returns_the_token_when_a_handoff_fails() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ContractEditFlow::default(),
        "critical-section-handoff-failure",
        vec![
            ContractEdit {
                should_fail_handoff: true,
                ..contract_edit("legal")
            },
            contract_edit("finance"),
        ],
    );
    environment.assert_contract_edit_outcomes(&flow_id, "failed");
}

#[test]
#[ignore = "requires dexcli dev"]
fn critical_section_returns_the_token_on_an_early_exit() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &ContractEditFlow::default(),
        "critical-section-early-exit",
        vec![
            ContractEdit {
                should_withdraw: true,
                ..contract_edit("legal")
            },
            contract_edit("finance"),
        ],
    );
    environment.assert_contract_edit_outcomes(&flow_id, "withdrawn");
}

#[test]
#[ignore = "requires dexcli dev"]
fn cancel_case_stops_the_running_child_flow() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &LoanApplicationFlow::default(),
        "cancel-case",
        loan_application("applicant-1", 3600),
    );
    environment.invoke(
        &flow_id,
        CANCEL_APPLICATION,
        "applicant withdrew".to_string(),
    );
    let result = environment.wait_for_closed_flow(&flow_id, FlowStatus::Failed);
    assert_canceled_by_the_applicant(&result);
    let (child_flow_id,) = environment
        .client
        .get_attributes(&flow_id, (&*STOPPED_CREDIT_CHECK_FLOW_ID,))
        .expect("read the stopped credit check Flow ID");
    let child_flow_id = child_flow_id.expect("a credit check Flow was stopped");
    assert!(!child_flow_id.is_empty());
    environment.poll_flow_status_until(&child_flow_id, FlowStatus::Canceled);
}

#[test]
#[ignore = "requires dexcli dev"]
fn cancel_case_after_the_child_flow_finished() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &LoanApplicationFlow::default(),
        "cancel-case-late",
        loan_application("applicant-2", 1),
    );
    environment.wait_for_step(&flow_id, &RunCreditCheck::default());
    environment.invoke(
        &flow_id,
        CANCEL_APPLICATION,
        "applicant withdrew".to_string(),
    );
    let result = environment.wait_for_closed_flow(&flow_id, FlowStatus::Failed);
    assert_canceled_by_the_applicant(&result);
}

#[test]
#[ignore = "requires dexcli dev"]
fn cancel_case_completes_with_the_underwriter_decision() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &LoanApplicationFlow::default(),
        "cancel-case-decided",
        loan_application("applicant-3", 1),
    );
    environment.wait_for_step(&flow_id, &RunCreditCheck::default());
    environment.invoke(&flow_id, DECIDE_APPLICATION, "approved".to_string());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<String>(&result, "AwaitUnderwriterDecision"),
        ["approved after credit report for applicant-3"]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn deferred_choice_declared_first_response_wins_when_both_are_pending() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &DeferredChoiceOrderProbeFlow::default(),
        "deferred-choice-order",
        (),
    );
    // Publish the later-declared response first: declaration order wins.
    environment.invoke(&flow_id, REJECT_PROBE_OFFER, "no".to_string());
    environment.invoke(&flow_id, ACCEPT_PROBE_OFFER, "yes".to_string());
    environment.invoke(&flow_id, OPEN_OFFER_PROBE_GATE, ());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<ConditionOrderOutcome>(&result, "AwaitOfferProbeResponse"),
        [ConditionOrderOutcome::new("accepted", 1)]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn cancel_case_cancel_wins_when_both_are_pending() {
    let environment = ControlPatternsEnvironment::start();
    let flow_id = environment.start_flow(
        &CancelCaseOrderProbeFlow::default(),
        "cancel-case-order",
        (),
    );
    environment.invoke(&flow_id, DECIDE_PROBE_APPLICATION, "approved".to_string());
    environment.invoke(
        &flow_id,
        CANCEL_PROBE_APPLICATION,
        "applicant withdrew".to_string(),
    );
    environment.invoke(&flow_id, OPEN_DECISION_PROBE_GATE, ());
    let result = environment.wait_for_completed_flow(&flow_id);
    assert_eq!(
        outputs_of::<ConditionOrderOutcome>(&result, "AwaitProbeDecision"),
        [ConditionOrderOutcome::new("canceled", 1)]
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_records_the_report_before_the_shipment_closes() {
    let environment = ControlPatternsEnvironment::start();
    let order_id = unique_flow_id("order");
    let delivered = format!("{order_id}-1");
    environment.start_order(
        &order_id,
        Order {
            shipments: vec![shipment(&delivered, "Seattle", 1)],
            reconcile_interval_seconds: 3600,
        },
    );
    let run_id = environment.wait_for_claimed_run(&order_id, &delivered);
    // The reconcile Timer waits an hour, so only the report can fill the outcome.
    environment.wait_for_shipment_record(
        &order_id,
        &delivered,
        &ShipmentRecord {
            status: Some(SHIPMENT_STARTED.to_string()),
            run_id: Some(run_id),
            outcome: Some("delivered to Seattle".to_string()),
        },
    );
    environment.assert_running(&order_id);
    environment.terminate_flows(&[&order_id]);
}

#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_accepts_reports_only_from_the_claimed_run() {
    let environment = ControlPatternsEnvironment::start();
    let order_id = unique_flow_id("order");
    let delivered = format!("{order_id}-1");
    let canceled = format!("{order_id}-2");
    environment.start_order(
        &order_id,
        Order {
            shipments: vec![
                shipment(&delivered, "Seattle", 1),
                shipment(&canceled, "Portland", 3600),
            ],
            reconcile_interval_seconds: 2,
        },
    );
    let delivered_run_id = environment.wait_for_claimed_run(&order_id, &delivered);
    let canceled_run_id = environment.wait_for_claimed_run(&order_id, &canceled);
    let delivered_record = ShipmentRecord {
        status: Some("completed".to_string()),
        run_id: Some(delivered_run_id.clone()),
        outcome: Some("delivered to Seattle".to_string()),
    };
    environment.wait_for_shipment_record(&order_id, &delivered, &delivered_record);

    // A repeated report, a report from another run, and an unknown number change nothing.
    let unknown = format!("{order_id}-9");
    for (shipment_number, shipment_run_id) in [
        (&delivered, delivered_run_id.as_str()),
        (&canceled, "another-run"),
        (&canceled, ""),
        (&unknown, "another-run"),
    ] {
        environment.invoke_retrying_lock_conflicts(
            &order_id,
            RECORD_SHIPMENT_OUTCOME,
            ShipmentReport {
                shipment_number: shipment_number.clone(),
                shipment_run_id: shipment_run_id.to_string(),
                outcome: "delivered to Boise".to_string(),
            },
        );
    }
    assert_eq!(
        environment.shipment_record(&order_id, &delivered),
        delivered_record
    );
    assert_eq!(
        environment.shipment_record(&order_id, &canceled),
        ShipmentRecord {
            status: Some(SHIPMENT_STARTED.to_string()),
            run_id: Some(canceled_run_id.clone()),
            outcome: None,
        }
    );
    environment.assert_no_shipment_record(&order_id, &unknown);

    environment
        .client
        .stop_flow(
            &canceled,
            StopFlowOptions::cancel().reason("customer canceled the parcel"),
        )
        .expect("cancel the shipment");
    environment.wait_for_completed_flow(&order_id);
    assert_eq!(
        environment.shipment_record(&order_id, &canceled),
        ShipmentRecord {
            status: Some("canceled".to_string()),
            run_id: Some(canceled_run_id),
            outcome: None,
        }
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_rejects_a_shipment_number_owned_by_another_request() {
    let environment = ControlPatternsEnvironment::start();
    let first_order_id = unique_flow_id("order");
    let shared = shipment(&format!("{first_order_id}-1"), "Boise", 3600);
    let number = shared.shipment_number.clone();
    let order = Order {
        shipments: vec![shared.clone()],
        reconcile_interval_seconds: 3600,
    };
    environment.start_order(&first_order_id, order);
    let run_id = environment.wait_for_claimed_run(&first_order_id, &number);

    // Replaying the same start request returns the claimed run.
    let options = StartFlowOptions::new()
        .timeout(SHIPMENT_TIMEOUT)
        .id_reuse_policy(IdReusePolicy::Disallow)
        .request_id(shipment_start_request_id(&first_order_id, &shared))
        .ignore_already_started(true);
    let replayed_run_id = environment
        .client
        .start_flow_with_options(
            &ShipmentFlow::default(),
            &number,
            ShipmentRequest {
                order_flow_id: first_order_id.clone(),
                shipment: shared.clone(),
            },
            options,
        )
        .expect("replay the start request");
    assert_eq!(replayed_run_id, run_id);

    // Another order with the same shipment number sends a different request.
    let second_order_id = unique_flow_id("order");
    let second_shipment = format!("{second_order_id}-2");
    environment.start_order(
        &second_order_id,
        Order {
            shipments: vec![shared, shipment(&second_shipment, "Austin", 3600)],
            reconcile_interval_seconds: 3600,
        },
    );
    let rejected = ShipmentRecord {
        status: Some(SHIPMENT_REJECTED.to_string()),
        ..ShipmentRecord::default()
    };
    environment.wait_for_shipment_record(&second_order_id, &number, &rejected);
    // Reports to the second order, from the owning run or with no run ID, leave the rejected record as it is.
    for report_run_id in [run_id.as_str(), ""] {
        environment.invoke_retrying_lock_conflicts(
            &second_order_id,
            RECORD_SHIPMENT_OUTCOME,
            ShipmentReport {
                shipment_number: number.clone(),
                shipment_run_id: report_run_id.to_string(),
                outcome: "delivered to Boise".to_string(),
            },
        );
    }
    assert_eq!(
        environment.shipment_record(&second_order_id, &number),
        rejected
    );
    environment.terminate_flows(&[&number, &first_order_id, &second_shipment, &second_order_id]);
}

#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_ignores_a_reopened_shipment_number() {
    let environment = ControlPatternsEnvironment::start();
    let order_id = unique_flow_id("order");
    let number = format!("{order_id}-1");
    environment.start_order(
        &order_id,
        Order {
            shipments: vec![shipment(&number, "Seattle", 3600)],
            reconcile_interval_seconds: 10,
        },
    );
    let claimed_run_id = environment.wait_for_claimed_run(&order_id, &number);
    environment
        .client
        .stop_flow(&number, StopFlowOptions::cancel())
        .expect("cancel the claimed run");
    environment.wait_for_shipment_status(&number, FlowStatus::Canceled);

    // Another caller reopens the number; its run reports to the same order and completes.
    environment
        .client
        .start_flow_with_options(
            &ShipmentFlow::default(),
            &number,
            ShipmentRequest {
                order_flow_id: order_id.clone(),
                shipment: shipment(&number, "Portland", 1),
            },
            StartFlowOptions::new().id_reuse_policy(IdReusePolicy::AllowIfNotRunning),
        )
        .expect("reopen the shipment number");
    environment.wait_for_shipment_status(&number, FlowStatus::Completed);

    // The order has not read the shipment yet, and it ignored the other run's report.
    environment.assert_running(&order_id);
    assert_eq!(
        environment.shipment_record(&order_id, &number),
        ShipmentRecord {
            status: Some(SHIPMENT_STARTED.to_string()),
            run_id: Some(claimed_run_id.clone()),
            outcome: None,
        }
    );

    environment.wait_for_completed_flow(&order_id);
    assert_eq!(
        environment.shipment_record(&order_id, &number),
        ShipmentRecord {
            status: Some(SHIPMENT_UNAVAILABLE.to_string()),
            run_id: Some(claimed_run_id),
            outcome: None,
        }
    );
}

#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_fails_an_invalid_order() {
    let environment = ControlPatternsEnvironment::start();
    type InvalidOrderCase = (&'static str, fn(&str) -> Order, &'static str);
    let cases: [InvalidOrderCase; 3] = [
        (
            "duplicate shipment number",
            |number| Order {
                shipments: vec![
                    shipment(number, "Seattle", 1),
                    shipment(number, "Portland", 1),
                ],
                reconcile_interval_seconds: 2,
            },
            "duplicate shipment number: ",
        ),
        (
            "negative delivery delay",
            |number| Order {
                shipments: vec![shipment(number, "Seattle", -1)],
                reconcile_interval_seconds: 2,
            },
            "negative delivery delay for shipment: ",
        ),
        (
            "zero reconcile interval",
            |number| Order {
                shipments: vec![shipment(number, "Seattle", 1)],
                reconcile_interval_seconds: 0,
            },
            "reconcile interval must be positive",
        ),
    ];
    for (name, order, expected_message) in cases {
        let order_id = unique_flow_id("order");
        let number = format!("{order_id}-1");
        environment.start_order(&order_id, order(&number));
        let result = environment.wait_for_closed_flow(&order_id, FlowStatus::Failed);
        let message = result.error_message().unwrap_or_default();
        assert!(message.contains(expected_message), "{name}: {message}");
        environment.assert_no_shipment_record(&order_id, &number);
        assert!(
            matches!(
                environment.client.describe_flow(&number),
                Err(SdkError::FlowNotFound { .. })
            ),
            "{name}: no shipment {number} starts"
        );
    }
}

// The explicit SYNC options override the Flow's ASYNC default, so the outcome stays readable once
// the order recorded it. This does not prove the commit order of the two Steps.
#[test]
#[ignore = "requires dexcli dev"]
fn child_flows_business_identity_keeps_the_outcome_readable_when_sync_overrides_an_async_default() {
    let environment = ControlPatternsEnvironment::start();
    let order_id = unique_flow_id("order");
    let number = format!("{order_id}-1");
    environment.start_order(
        &order_id,
        Order {
            shipments: vec![shipment(&number, "Austin", 3)],
            reconcile_interval_seconds: 3600,
        },
    );
    let run_id = environment.wait_for_claimed_run(&order_id, &number);
    environment
        .client
        .update_flow_config(
            &number,
            FlowConfig::new().step_durability(StepDurability::Async),
        )
        .expect("switch the shipment to ASYNC defaults");
    environment.wait_for_shipment_record(
        &order_id,
        &number,
        &ShipmentRecord {
            status: Some(SHIPMENT_STARTED.to_string()),
            run_id: Some(run_id),
            outcome: Some("delivered to Austin".to_string()),
        },
    );
    let (outcome,) = environment
        .client
        .get_attributes(&number, (&*SHIPMENT_OUTCOME,))
        .expect("read the shipment outcome");
    assert_eq!(outcome, Some("delivered to Austin".to_string()));
    environment.terminate_flows(&[&order_id]);
}

impl ControlPatternsEnvironment {
    /// The report RPC fails fast while `AwaitShipment` holds the same Attribute lock.
    fn invoke_retrying_lock_conflicts<Input: Value + Clone, Output: Value>(
        &self,
        flow_id: &str,
        rpc: Rpc<Input, Output>,
        input: Input,
    ) -> Output {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            match self.client.invoke_rpc(flow_id, rpc, input.clone()) {
                Ok(output) => return output,
                Err(SdkError::RpcLockConflict { .. }) if Instant::now() < deadline => {
                    thread::sleep(POLL_INTERVAL);
                }
                Err(error) => panic!("invoke locking RPC on {flow_id}: {error}"),
            }
        }
    }

    fn assert_running(&self, flow_id: &str) {
        let status = self
            .client
            .describe_flow(flow_id)
            .unwrap_or_else(|error| panic!("describe {flow_id}: {error}"))
            .status;
        assert_eq!(status, FlowStatus::Running, "{flow_id}");
    }

    fn terminate_flows(&self, flow_ids: &[&str]) {
        for flow_id in flow_ids {
            self.client
                .stop_flow(flow_id, StopFlowOptions::terminate())
                .unwrap_or_else(|error| panic!("terminate {flow_id}: {error}"));
        }
    }

    /// Polls until the order holds `expected` as the record of the shipment.
    fn wait_for_shipment_record(
        &self,
        order_id: &str,
        shipment_number: &str,
        expected: &ShipmentRecord,
    ) {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            let record = self
                .client
                .get_attributes(order_id, (SHIPMENT_RECORDS.instance(shipment_number),))
                .map(|(record,)| record);
            if matches!(&record, Ok(Some(record)) if record == expected) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "record of {shipment_number} is {record:?}, expected {expected:?}"
            );
            thread::sleep(POLL_INTERVAL);
        }
    }

    fn start_order(&self, order_id: &str, order: Order) {
        self.client
            .start_flow(&OrderFulfillmentFlow::default(), order_id, order)
            .unwrap_or_else(|error| panic!("start order {order_id}: {error}"));
    }

    /// Polls until the shipment exists and has `expected` status.
    fn wait_for_shipment_status(&self, shipment_number: &str, expected: FlowStatus) {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            let status = self
                .client
                .describe_flow(shipment_number)
                .map(|info| info.status);
            if matches!(status, Ok(status) if status == expected) {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "shipment {shipment_number} is {status:?}, expected {expected:?}"
            );
            thread::sleep(POLL_INTERVAL);
        }
    }

    /// Polls until the order claimed a run of the shipment and returns its run ID.
    fn wait_for_claimed_run(&self, order_id: &str, shipment_number: &str) -> String {
        let deadline = Instant::now() + WAIT_TIMEOUT;
        loop {
            let record = self
                .client
                .get_attributes(order_id, (SHIPMENT_RECORDS.instance(shipment_number),))
                .map(|(record,)| record);
            if let Ok(Some(ShipmentRecord {
                run_id: Some(run_id),
                ..
            })) = &record
            {
                return run_id.clone();
            }
            assert!(
                Instant::now() < deadline,
                "record of {shipment_number} is {record:?}, expected a claimed run"
            );
            thread::sleep(POLL_INTERVAL);
        }
    }

    fn assert_no_shipment_record(&self, order_id: &str, shipment_number: &str) {
        let (record,) = self
            .client
            .get_attributes(order_id, (SHIPMENT_RECORDS.instance(shipment_number),))
            .unwrap_or_else(|error| panic!("read the record of {shipment_number}: {error}"));
        assert_eq!(record, None, "{order_id} has a record of {shipment_number}");
    }

    fn shipment_record(&self, order_id: &str, shipment_number: &str) -> ShipmentRecord {
        let (record,) = self
            .client
            .get_attributes(order_id, (SHIPMENT_RECORDS.instance(shipment_number),))
            .unwrap_or_else(|error| panic!("read the record of {shipment_number}: {error}"));
        record.unwrap_or_else(|| panic!("{order_id} has no record of {shipment_number}"))
    }
}

fn shipment(shipment_number: &str, destination: &str, delivery_delay_seconds: i64) -> Shipment {
    Shipment {
        shipment_number: shipment_number.to_string(),
        destination: destination.to_string(),
        delivery_delay_seconds,
    }
}

fn unique_flow_id(prefix: &str) -> String {
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("current time after Unix epoch")
        .as_nanos();
    format!("rust-pattern-{prefix}-{}-{timestamp}", std::process::id())
}

fn contract_edit(reviewer: &str) -> ContractEdit {
    ContractEdit {
        reviewer: reviewer.to_string(),
        ..ContractEdit::default()
    }
}

fn loan_application(applicant_id: &str, credit_report_delay_seconds: u64) -> LoanApplication {
    LoanApplication {
        applicant_id: applicant_id.to_string(),
        credit_report_delay_seconds,
    }
}

fn completion_step_types(result: &FlowResult) -> Vec<String> {
    result
        .completions()
        .iter()
        .map(|completion| completion.step_type.clone())
        .collect()
}

/// Decodes the outputs of one Step type in execution order.
fn outputs_of<Output: Value>(result: &FlowResult, step_type: &str) -> Vec<Output> {
    result
        .completions()
        .iter()
        .filter(|completion| completion.step_type == step_type)
        .map(|completion| {
            completion
                .decode()
                .unwrap_or_else(|error| panic!("decode {step_type} output: {error}"))
        })
        .collect()
}

fn assert_canceled_by_the_applicant(result: &FlowResult) {
    let error_message = result.error_message().unwrap_or_default();
    assert!(
        error_message.contains("application canceled: applicant withdrew"),
        "{error_message}"
    );
}

fn assert_contract_edits_do_not_overlap(records: &[ContractEditRecord]) {
    for (index, left) in records.iter().enumerate() {
        for right in &records[index + 1..] {
            let is_disjoint = left.finished_at_millis <= right.started_at_millis
                || right.finished_at_millis <= left.started_at_millis;
            assert!(is_disjoint, "{left:?} overlaps {right:?}");
        }
    }
}
