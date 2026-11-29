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

use dexzd_protocol::dex::{
    ErrorSubStatus, InvokeRpcRequest, InvokeRpcResponse, InvokeWorkerRpcResponse,
};
use futures::poll;
use tokio::sync::Notify;
use tokio::time::Instant;

use crate::flow_coordination::tests::fixtures::{
    TENANT, flow, locking_attempt_command, start_flow, string_value,
};
use crate::flow_coordination::tests::test_support::FlowCoordinationHarness;
use crate::flow_coordination::{CommitUrgency, FlowCoordinationError, WorkerRpcResult, grpc_code};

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

fn worker_invocation_count(harness: &FlowCoordinationHarness) -> usize {
    harness.rpc_invoker.invocations.lock().unwrap().len()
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

/// Lets spawned shared RPC tasks reach their lock queues.
async fn let_rpc_tasks_queue() {
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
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
    assert_eq!(worker_invocation_count(&harness), 0);
}

#[tokio::test(start_paused = true)]
async fn waiting_multi_key_rpc_is_first_in_line_on_its_free_key() {
    let harness = FlowCoordinationHarness::new();
    start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiter = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, waiting_rpc_request("waiter", &["balance", "free"])),
    );
    assert!(poll!(waiter.as_mut()).is_pending());
    let_rpc_tasks_queue().await;

    let error = harness
        .registry
        .invoke_rpc(TENANT, fail_fast_rpc_request("probe", &["free"]))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "has an earlier waiting RPC");

    *harness.rpc_invoker.gate.lock().unwrap() = None;
    script_output(&harness, "holder");
    script_output(&harness, "waiter");
    gate.notify_one();
    let holder_response = harness.drive(holder).await.unwrap();
    assert_eq!(holder_response.output, Some(string_value("holder")));
    let waiter_response = harness.drive(waiter).await.unwrap();
    assert_eq!(waiter_response.output, Some(string_value("waiter")));
    assert_eq!(worker_invocation_count(&harness), 2);
}

#[tokio::test(start_paused = true)]
async fn waiting_rpc_leaves_its_queue_when_every_caller_leaves() {
    let harness = FlowCoordinationHarness::new();
    start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut starter = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("waiter", &["balance", "second"]),
    ));
    assert!(poll!(starter.as_mut()).is_pending());
    let_rpc_tasks_queue().await;
    let mut joiner = Box::pin(harness.registry.invoke_rpc(
        TENANT,
        waiting_rpc_request("waiter", &["balance", "second"]),
    ));
    assert!(poll!(joiner.as_mut()).is_pending());

    drop(starter);
    let_rpc_tasks_queue().await;
    let error = harness
        .registry
        .invoke_rpc(TENANT, fail_fast_rpc_request("probe-1", &["second"]))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "has an earlier waiting RPC");

    drop(joiner);
    let_rpc_tasks_queue().await;
    *harness.rpc_invoker.gate.lock().unwrap() = None;
    script_output(&harness, "probe-2");
    let probe = harness
        .drive(
            harness
                .registry
                .invoke_rpc(TENANT, fail_fast_rpc_request("probe-2", &["second"])),
        )
        .await
        .unwrap();
    assert_eq!(probe.output, Some(string_value("probe-2")));

    script_output(&harness, "holder");
    gate.notify_one();
    harness.drive(holder).await.unwrap();
    let_rpc_tasks_queue().await;
    let invoked_inputs: Vec<_> = harness
        .rpc_invoker
        .invocations
        .lock()
        .unwrap()
        .iter()
        .map(|invocation| invocation.request.input.clone())
        .collect();
    assert_eq!(
        invoked_inputs,
        vec![Some(string_value("holder")), Some(string_value("probe-2"))],
        "the abandoned waiter never reaches a Worker"
    );
}

#[tokio::test(start_paused = true)]
async fn retry_of_a_waited_rpc_returns_its_recorded_reply() {
    let harness = FlowCoordinationHarness::new();
    // Real apply writes the request dedup row that the retry replays.
    harness
        .applier
        .uses_real_apply
        .store(true, Ordering::SeqCst);
    start_flow(&harness, "order-1").await.unwrap();
    let (holder, gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiter = Box::pin(
        harness
            .registry
            .invoke_rpc(TENANT, waiting_rpc_request("waited", &["balance"])),
    );
    assert!(poll!(waiter.as_mut()).is_pending());
    let_rpc_tasks_queue().await;

    *harness.rpc_invoker.gate.lock().unwrap() = None;
    script_output(&harness, "holder");
    script_output(&harness, "waited");
    gate.notify_one();
    harness.drive(holder).await.unwrap();
    let response = harness.drive(waiter).await.unwrap();
    assert_eq!(response.output, Some(string_value("waited")));

    let replayed = harness
        .drive(
            harness
                .registry
                .invoke_rpc(TENANT, waiting_rpc_request("waited", &["balance"])),
        )
        .await
        .unwrap();
    assert_eq!(replayed.output, Some(string_value("waited")));
    assert_eq!(worker_invocation_count(&harness), 2);
}

#[tokio::test(start_paused = true)]
async fn full_rpc_lock_queue_fails_with_a_lock_conflict_that_names_the_queue() {
    let harness = FlowCoordinationHarness::new();
    start_flow(&harness, "order-1").await.unwrap();
    let (_holder, _gate) = hold_balance_with_an_rpc(&harness).await;
    let mut waiters = Vec::new();
    for index in 0..64 {
        let mut waiter = Box::pin(harness.registry.invoke_rpc(
            TENANT,
            waiting_rpc_request(&format!("waiter-{index}"), &["balance"]),
        ));
        assert!(poll!(waiter.as_mut()).is_pending());
        waiters.push(waiter);
    }
    let_rpc_tasks_queue().await;

    let error = harness
        .registry
        .invoke_rpc(TENANT, waiting_rpc_request("one-too-many", &["balance"]))
        .await
        .unwrap_err();
    assert_lock_conflict(&error, "the RPC lock queue is full");
}

#[tokio::test(start_paused = true)]
async fn rpc_lock_wait_above_the_handler_timeout_is_rejected() {
    let harness = FlowCoordinationHarness::new();
    start_flow(&harness, "order-1").await.unwrap();
    for (timeout_seconds, lock_wait_millis) in [(1, 1_001), (0, 60_001)] {
        let request = InvokeRpcRequest {
            timeout_seconds,
            lock_wait_millis: Some(lock_wait_millis),
            ..waiting_rpc_request("too-long", &["balance"])
        };
        let error = harness
            .registry
            .invoke_rpc(TENANT, request)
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
    assert_eq!(worker_invocation_count(&harness), 0);
}
