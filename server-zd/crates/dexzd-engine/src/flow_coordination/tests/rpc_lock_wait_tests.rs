// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use dexzd_keyspace::RunId;
use dexzd_protocol::dex::{
    ErrorSubStatus, InvokeRpcRequest, InvokeRpcResponse, InvokeWorkerRpcResponse, Value,
};
use futures::poll;
use tokio::sync::Notify;
use tokio::time::Instant;

use crate::flow_coordination::tests::fixtures::{
    TENANT, attributes_set_command, flow, locking_attempt_command, start_flow, string_value,
};
use crate::flow_coordination::tests::test_support::FlowCoordinationHarness;
use crate::flow_coordination::{
    CommitUrgency, FlowCoordinationConfig, FlowCoordinationError, WorkerRpcResult, grpc_code,
};

type RpcCall<'a> =
    Pin<Box<dyn Future<Output = Result<InvokeRpcResponse, FlowCoordinationError>> + 'a>>;

/// A locked RPC with the default lock wait: half the 60-second default handler timeout.
fn waiting_rpc_request(request_id: &str, lock_keys: &[&str]) -> InvokeRpcRequest {
    InvokeRpcRequest {
        flow_id: "order-1".to_owned(),
        rpc_name: "approveOrder".to_owned(),
        request_id: request_id.to_owned(),
        input: Some(string_value(request_id)),
        lock_attribute_keys: lock_keys.iter().map(|key| (*key).to_owned()).collect(),
        ..InvokeRpcRequest::default()
    }
}

fn fail_fast_rpc_request(request_id: &str, lock_keys: &[&str]) -> InvokeRpcRequest {
    InvokeRpcRequest {
        lock_wait_millis: Some(0),
        ..waiting_rpc_request(request_id, lock_keys)
    }
}

fn script_output(harness: &FlowCoordinationHarness, text: &str) {
    harness
        .rpc_invoker
        .results
        .lock()
        .unwrap()
        .push_back(Ok(WorkerRpcResult {
            response: InvokeWorkerRpcResponse {
                output: Some(string_value(text)),
                ..InvokeWorkerRpcResponse::default()
            },
            app_worker_id: "worker-1".to_owned(),
            pull_routing: None,
        }));
}

/// Returns the inputs of every Worker RPC call so far; each test RPC's input is its request ID.
fn worker_inputs(harness: &FlowCoordinationHarness) -> Vec<Option<Value>> {
    harness
        .rpc_invoker
        .invocations
        .lock()
        .unwrap()
        .iter()
        .map(|invocation| invocation.request.input.clone())
        .collect()
}

fn inputs(request_ids: &[&str]) -> Vec<Option<Value>> {
    request_ids
        .iter()
        .map(|request_id| Some(string_value(request_id)))
        .collect()
}

fn assert_lock_conflict(error: &FlowCoordinationError, reason: &str) {
    assert_eq!(error.grpc_code(), grpc_code::ABORTED, "{error:?}");
    assert_eq!(
        error.sub_status(),
        ErrorSubStatus::WorkerApiError,
        "SDKs map this pair to their lock conflict error"
    );
    assert!(error.to_string().contains(reason), "{error}");
}

fn has_rpc_on_key(harness: &FlowCoordinationHarness, run_id: RunId, key: &str) -> bool {
    harness
        .registry
        .inner
        .has_rpc_holder_or_waiter(&flow("order-1"), run_id, key)
}

/// Lets tasks run until an RPC holds or queues on `key`.
async fn until_rpc_on_key(harness: &FlowCoordinationHarness, run_id: RunId, key: &str) {
    for _ in 0..1_000 {
        if has_rpc_on_key(harness, run_id, key) {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("no RPC holds or queues on {key}");
}

/// Lets tasks run until no RPC holds or queues on `key`.
async fn until_no_rpc_on_key(harness: &FlowCoordinationHarness, run_id: RunId, key: &str) {
    for _ in 0..1_000 {
        if !has_rpc_on_key(harness, run_id, key) {
            return;
        }
        tokio::task::yield_now().await;
    }
    panic!("an RPC still holds or queues on {key}");
}

/// Returns once every task is idle; paused time advances only then.
async fn until_idle() {
    tokio::time::sleep(Duration::from_millis(1)).await;
}

/// Starts an RPC that holds `balance` at the Worker until the returned gate opens.
///
/// The holder takes its scripted result only after the gate opens.
async fn hold_balance_with_an_rpc(harness: &FlowCoordinationHarness) -> (RpcCall<'_>, Arc<Notify>) {
    let gate = Arc::new(Notify::new());
    *harness.rpc_invoker.gate.lock().unwrap() = Some(Arc::clone(&gate));
    let mut holder: RpcCall<'_> = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, fail_fast_rpc_request("holder", &["balance"])),
    );
    tokio::select! {
        _ = &mut holder => panic!("the holder waits at the gate"),
        () = harness.rpc_invoker.entered.notified() => {}
    }
    (holder, gate)
}

/// Opens the holder's gate after scripting `outputs` in order, and finishes the holder.
async fn release_holder(
    harness: &FlowCoordinationHarness,
    holder: RpcCall<'_>,
    gate: &Notify,
    outputs: &[&str],
) {
    *harness.rpc_invoker.gate.lock().unwrap() = None;
    script_output(harness, "holder");
    for output in outputs {
        script_output(harness, output);
    }
    gate.notify_one();
    let response = harness.drive(holder).await.unwrap();
    assert_eq!(response.output, Some(string_value("holder")));
}

/// Leaves a write proposed but uncommitted, so a locked RPC waits at its sync barrier.
async fn propose_uncommitted_write(harness: &FlowCoordinationHarness, run_id: RunId) {
    harness
        .registry
        .propose(
            flow("order-1"),
            attributes_set_command("order-1", run_id, "balance", string_value("pending")),
            CommitUrgency::Batched,
        )
        .await
        .unwrap();
}

fn harness_with_real_apply(config: &FlowCoordinationConfig) -> FlowCoordinationHarness {
    let harness = FlowCoordinationHarness::with_config(config);
    // Real apply writes the request dedup row that a retry replays.
    harness
        .applier
        .uses_real_apply
        .store(true, Ordering::SeqCst);
    harness
}

#[tokio::test(start_paused = true)]
async fn rpc_lock_wait_ends_at_the_caller_answer_time_before_any_worker_runs() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    harness
        .registry
        .propose(
            flow("order-1"),
            locking_attempt_command("order-1", run_id, "balance"),
            CommitUrgency::Batched,
        )
        .await
        .unwrap();
    let started = Instant::now();
    let answer_by = started + Duration::from_millis(1800);

    let error = harness
        .drive(harness.registry.invoke_rpc_with_caller_deadline(
            TENANT,
            waiting_rpc_request("deadline", &["balance"]),
            Some(answer_by),
        ))
        .await
        .unwrap_err();

    assert_lock_conflict(&error, "is locked by a Step");
    assert!(Instant::now() >= answer_by);
    assert!(
        Instant::now() < started + Duration::from_secs(2),
        "the caller deadline, not the 30-second lock wait, ends the wait"
    );
    assert!(worker_inputs(&harness).is_empty());
}

#[tokio::test(start_paused = true)]
async fn rpc_after_its_caller_left_never_takes_a_free_lock() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let mut caller = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, fail_fast_rpc_request("left", &["balance"])),
    );
    assert!(poll!(caller.as_mut()).is_pending());
    drop(caller);

    until_idle().await;
    assert!(!has_rpc_on_key(&harness, run_id, "balance"));
    assert!(worker_inputs(&harness).is_empty());
}

#[tokio::test(start_paused = true)]
async fn rpc_past_its_caller_deadline_is_not_dispatched_even_with_a_free_lock() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let error = harness
        .drive(harness.registry.invoke_rpc_with_caller_deadline(
            TENANT,
            fail_fast_rpc_request("late", &["balance"]),
            Some(Instant::now()),
        ))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "the caller deadline passed");
    assert!(!has_rpc_on_key(&harness, run_id, "balance"));

    script_output(&harness, "in-time");
    let response = harness
        .drive(harness.registry.invoke_rpc_with_caller_deadline(
            TENANT,
            fail_fast_rpc_request("in-time", &["balance"]),
            Some(Instant::now() + Duration::from_secs(1)),
        ))
        .await
        .unwrap();
    assert_eq!(response.output, Some(string_value("in-time")));
    assert_eq!(worker_inputs(&harness), inputs(&["in-time"]));
}

#[tokio::test(start_paused = true)]
async fn caller_deadline_passing_at_the_sync_barrier_prevents_dispatch() {
    let harness = harness_with_real_apply(&FlowCoordinationConfig::default());
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    propose_uncommitted_write(&harness, run_id).await;
    let started = Instant::now();
    let mut caller = Box::pin(harness.registry.invoke_rpc_with_caller_deadline(
        TENANT,
        waiting_rpc_request("late", &["balance"]),
        Some(started + Duration::from_secs(1)),
    ));
    assert!(poll!(caller.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "balance").await;

    let error = tokio::time::timeout(Duration::from_secs(5), caller)
        .await
        .expect("the caller deadline ends the barrier wait")
        .unwrap_err();
    assert_lock_conflict(&error, "the caller deadline passed");
    assert!(Instant::now() < started + Duration::from_secs(2));
    assert!(
        harness.commit_next(),
        "the barrier write commits after the deadline"
    );
    until_idle().await;
    assert!(worker_inputs(&harness).is_empty());
    assert!(!has_rpc_on_key(&harness, run_id, "balance"));

    script_output(&harness, "retry");
    let response = harness
        .drive(
            harness
                .registry
                .invoke_rpc(TENANT, waiting_rpc_request("retry", &["balance"])),
        )
        .await
        .unwrap();
    assert_eq!(response.output, Some(string_value("retry")));
    assert_eq!(worker_inputs(&harness), inputs(&["retry"]));
}

#[tokio::test(start_paused = true)]
async fn every_caller_leaving_at_the_sync_barrier_prevents_dispatch() {
    let harness = harness_with_real_apply(&FlowCoordinationConfig::default());
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    propose_uncommitted_write(&harness, run_id).await;
    let mut caller = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, waiting_rpc_request("left", &["balance"])),
    );
    assert!(poll!(caller.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "balance").await;

    drop(caller);
    until_no_rpc_on_key(&harness, run_id, "balance").await;
    assert!(harness.commit_next());
    until_idle().await;
    assert!(worker_inputs(&harness).is_empty());
}

#[tokio::test(start_paused = true)]
async fn waiting_multi_key_rpc_is_first_in_line_on_its_free_key() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiter = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, waiting_rpc_request("waiter", &["balance", "free"])),
    );
    assert!(poll!(waiter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "free").await;

    let error = harness
        .registry
        .invoke_rpc(TENANT, fail_fast_rpc_request("probe", &["free"]))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "has an earlier waiting RPC");

    release_holder(&harness, holder, &gate, &["waiter"]).await;
    let waiter_response = harness.drive(waiter).await.unwrap();
    assert_eq!(waiter_response.output, Some(string_value("waiter")));
    assert_eq!(worker_inputs(&harness), inputs(&["holder", "waiter"]));
}

#[tokio::test(start_paused = true)]
async fn waiting_rpc_leaves_its_queue_when_every_caller_leaves() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut starter = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("waiter", &["balance", "second"]),
    ));
    assert!(poll!(starter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;
    let mut joiner = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("waiter", &["balance", "second"]),
    ));
    assert!(poll!(joiner.as_mut()).is_pending());

    drop(starter);
    until_idle().await;
    assert!(
        has_rpc_on_key(&harness, run_id, "second"),
        "the joiner keeps the call queued"
    );

    drop(joiner);
    until_no_rpc_on_key(&harness, run_id, "second").await;
    *harness.rpc_invoker.gate.lock().unwrap() = None;
    script_output(&harness, "probe");
    let probe = harness
        .drive(
            harness
                .registry
                .invoke_rpc(TENANT, fail_fast_rpc_request("probe", &["second"])),
        )
        .await
        .unwrap();
    assert_eq!(probe.output, Some(string_value("probe")));

    release_holder(&harness, holder, &gate, &[]).await;
    until_idle().await;
    assert_eq!(
        worker_inputs(&harness),
        inputs(&["holder", "probe"]),
        "the abandoned waiter never reaches a Worker"
    );
}

#[tokio::test(start_paused = true)]
async fn longer_deadline_joiner_stays_bound_by_the_starter_deadline() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let started = Instant::now();
    let mut starter = Box::pin(harness.registry.invoke_rpc_with_caller_deadline(
        TENANT,
        waiting_rpc_request("shared", &["balance", "second"]),
        Some(started + Duration::from_secs(1)),
    ));
    assert!(poll!(starter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;
    let mut joiner = Box::pin(harness.registry.invoke_rpc_with_caller_deadline(
        TENANT,
        waiting_rpc_request("shared", &["balance", "second"]),
        Some(started + Duration::from_secs(10)),
    ));
    assert!(poll!(joiner.as_mut()).is_pending());
    drop(starter);

    let error = joiner.await.unwrap_err();
    assert_lock_conflict(&error, "is locked by another RPC");
    assert!(Instant::now() < started + Duration::from_secs(2));
    release_holder(&harness, holder, &gate, &[]).await;
    until_idle().await;
    assert_eq!(worker_inputs(&harness), inputs(&["holder"]));
}

#[tokio::test(start_paused = true)]
async fn shorter_deadline_joiner_leaving_alone_lets_the_starter_succeed() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut starter = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("shared", &["balance", "second"]),
    ));
    assert!(poll!(starter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;
    let mut joiner = Box::pin(harness.registry.invoke_rpc_with_caller_deadline(
        TENANT,
        waiting_rpc_request("shared", &["balance", "second"]),
        Some(Instant::now() + Duration::from_millis(500)),
    ));
    assert!(poll!(joiner.as_mut()).is_pending());
    drop(joiner);
    until_idle().await;
    assert!(has_rpc_on_key(&harness, run_id, "second"));

    release_holder(&harness, holder, &gate, &["shared"]).await;
    let response = harness.drive(starter).await.unwrap();
    assert_eq!(response.output, Some(string_value("shared")));
    assert_eq!(worker_inputs(&harness), inputs(&["holder", "shared"]));
}

#[tokio::test(start_paused = true)]
async fn same_id_retry_around_a_cancelled_wait_runs_the_rpc_once() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut first = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("retried", &["balance", "second"]),
    ));
    assert!(poll!(first.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;

    // The retry joins before the shared task sees that the first caller left.
    drop(first);
    let mut joined = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("retried", &["balance", "second"]),
    ));
    assert!(poll!(joined.as_mut()).is_pending());
    until_idle().await;
    assert!(has_rpc_on_key(&harness, run_id, "second"));

    // This retry enters the table only after the cancelled call has left it.
    drop(joined);
    until_no_rpc_on_key(&harness, run_id, "second").await;
    let mut restarted = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("retried", &["balance", "second"]),
    ));
    assert!(poll!(restarted.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;
    until_idle().await;
    assert!(
        has_rpc_on_key(&harness, run_id, "second"),
        "the cancelled call's cleanup leaves the new call queued"
    );

    release_holder(&harness, holder, &gate, &["retried"]).await;
    let response = harness.drive(restarted).await.unwrap();
    assert_eq!(response.output, Some(string_value("retried")));
    assert_eq!(worker_inputs(&harness), inputs(&["holder", "retried"]));
}

#[tokio::test(start_paused = true)]
async fn retry_of_a_waited_rpc_returns_its_recorded_reply() {
    let harness = harness_with_real_apply(&FlowCoordinationConfig::default());
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiter = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("waited", &["balance", "second"]),
    ));
    assert!(poll!(waiter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;

    release_holder(&harness, holder, &gate, &["waited"]).await;
    let response = harness.drive(waiter).await.unwrap();
    assert_eq!(response.output, Some(string_value("waited")));

    let replayed = harness
        .drive(harness.registry.invoke_rpc(
            TENANT,
            waiting_rpc_request("waited", &["balance", "second"]),
        ))
        .await
        .unwrap();
    assert_eq!(replayed.output, Some(string_value("waited")));
    assert_eq!(worker_inputs(&harness), inputs(&["holder", "waited"]));
}

#[tokio::test(start_paused = true)]
async fn full_rpc_lock_queue_fails_with_a_lock_conflict_that_names_the_queue() {
    let harness = FlowCoordinationHarness::new();
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let (_holder, _gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiters = Vec::new();
    for index in 0..64 {
        let marker_key = format!("marker-{index}");
        let mut waiter = Box::pin(harness.registry.invoke_rpc(
            TENANT,
            waiting_rpc_request(&format!("waiter-{index}"), &["balance", &marker_key]),
        ));
        assert!(poll!(waiter.as_mut()).is_pending());
        until_rpc_on_key(&harness, run_id, &marker_key).await;
        waiters.push(waiter);
    }

    let error = harness
        .registry
        .invoke_rpc(TENANT, waiting_rpc_request("one-too-many", &["balance"]))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "the RPC lock queue is full");
}

#[tokio::test(start_paused = true)]
async fn rpc_lock_wait_up_to_the_effective_handler_timeout_is_accepted() {
    let config = FlowCoordinationConfig {
        rpc_default_timeout: Duration::from_secs(2),
        ..FlowCoordinationConfig::default()
    };
    let harness = FlowCoordinationHarness::with_config(&config);
    start_flow(&harness, "order-1").await.unwrap();
    for (request_id, timeout_seconds, lock_wait_millis) in
        [("default-equal", 0, 2_000), ("explicit-equal", 1, 1_000)]
    {
        script_output(&harness, request_id);
        let request = InvokeRpcRequest {
            timeout_seconds,
            lock_wait_millis: Some(lock_wait_millis),
            ..waiting_rpc_request(request_id, &["balance"])
        };
        let response = harness
            .drive(harness.registry.invoke_rpc(TENANT, request))
            .await
            .unwrap();
        assert_eq!(response.output, Some(string_value(request_id)));
    }
    for (request_id, timeout_seconds, lock_wait_millis) in
        [("default-over", 0, 2_001), ("explicit-over", 1, 1_001)]
    {
        let request = InvokeRpcRequest {
            timeout_seconds,
            lock_wait_millis: Some(lock_wait_millis),
            ..waiting_rpc_request(request_id, &["balance"])
        };
        let error = harness
            .drive(harness.registry.invoke_rpc(TENANT, request))
            .await
            .unwrap_err();
        assert_eq!(error.grpc_code(), grpc_code::INVALID_ARGUMENT, "{error:?}");
        assert!(
            error
                .to_string()
                .contains("exceeds the RPC handler timeout"),
            "{error}"
        );
    }
    assert_eq!(
        worker_inputs(&harness),
        inputs(&["default-equal", "explicit-equal"])
    );
}

#[tokio::test(start_paused = true)]
async fn lock_wait_cap_skips_replays_joins_and_unlocked_rpcs() {
    let config = FlowCoordinationConfig {
        rpc_default_timeout: Duration::from_secs(2),
        ..FlowCoordinationConfig::default()
    };
    let harness = harness_with_real_apply(&config);
    let run_id = start_flow(&harness, "order-1").await.unwrap();
    let over_cap = |request: InvokeRpcRequest| InvokeRpcRequest {
        lock_wait_millis: Some(60_000),
        ..request
    };

    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut starter = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("shared", &["balance", "second"]),
    ));
    assert!(poll!(starter.as_mut()).is_pending());
    until_rpc_on_key(&harness, run_id, "second").await;
    let mut joiner = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        over_cap(waiting_rpc_request("shared", &["balance", "second"])),
    ));
    assert!(poll!(joiner.as_mut()).is_pending());

    release_holder(&harness, holder, &gate, &["shared"]).await;
    assert_eq!(
        harness.drive(starter).await.unwrap().output,
        Some(string_value("shared"))
    );
    assert_eq!(
        harness.drive(joiner).await.unwrap().output,
        Some(string_value("shared"))
    );
    let replayed = harness
        .drive(harness.registry.invoke_rpc(
            TENANT,
            over_cap(waiting_rpc_request("shared", &["balance", "second"])),
        ))
        .await
        .unwrap();
    assert_eq!(replayed.output, Some(string_value("shared")));

    script_output(&harness, "unlocked");
    let unlocked = harness
        .drive(
            harness
                .registry
                .invoke_rpc(TENANT, over_cap(waiting_rpc_request("unlocked", &[]))),
        )
        .await
        .unwrap();
    assert_eq!(unlocked.output, Some(string_value("unlocked")));
    assert_eq!(
        worker_inputs(&harness),
        inputs(&["holder", "shared", "unlocked"])
    );
}
