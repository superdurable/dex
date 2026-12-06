// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Simulated RPC hand-outs honor the caller gate and the caller's transport cutoff.

use std::sync::Arc;
use std::time::Duration;

use dexzd_engine::{
    FlowAddress, RpcInvokeError, RpcWorkerInvoker, WorkerRpcInvocation, WorkerRpcOutcome,
};
use dexzd_keyspace::{PartitionId, RunId, TenantId};
use dexzd_worker_dispatch::DispatchCallerGate;
use tokio::time::Instant;

use super::SimulatedWorkers;
use crate::engine_simulation::event_trace::EventTrace;

fn invocation(
    caller_gate: &DispatchCallerGate,
    caller_hand_out_by: Instant,
) -> WorkerRpcInvocation {
    WorkerRpcInvocation {
        partition: PartitionId(0),
        flow: FlowAddress {
            tenant_id: TenantId::DEFAULT,
            flow_id: "flow".to_owned(),
        },
        run_id: RunId([0; 16]),
        flow_type: "Flow".to_owned(),
        task_queue: String::new(),
        sticky_app_worker_id: String::new(),
        request: Default::default(),
        deadline: caller_hand_out_by + Duration::from_secs(5),
        caller_hand_out_by: Some(caller_hand_out_by),
        caller_gate: Some(caller_gate.clone()),
    }
}

fn calm_workers() -> (Arc<SimulatedWorkers>, Arc<EventTrace>) {
    let trace = Arc::new(EventTrace::new(Instant::now()));
    let workers = Arc::new(SimulatedWorkers::new(7, false, false, Arc::clone(&trace)));
    workers.set_calm(true);
    (workers, trace)
}

fn assert_refused(outcome: &WorkerRpcOutcome, refusal: &RpcInvokeError) {
    assert_eq!(outcome.result.as_ref().err(), Some(refusal));
    assert!(!outcome.is_handed_out);
}

#[tokio::test(start_paused = true)]
async fn a_closed_gate_or_past_cutoff_refuses_before_any_simulated_worker_draw() {
    let (workers, trace) = calm_workers();
    let port = workers.dispatcher_for("node-1");
    let hand_out_by = Instant::now() + Duration::from_millis(100);

    let closed_gate = DispatchCallerGate::new();
    closed_gate.close();
    let outcome = port
        .invoke_worker_rpc(invocation(&closed_gate, hand_out_by))
        .await;
    assert_refused(&outcome, &RpcInvokeError::CallersLeft);

    tokio::time::advance(Duration::from_millis(100)).await;
    let late = port
        .invoke_worker_rpc(invocation(&DispatchCallerGate::new(), hand_out_by))
        .await;
    assert_refused(&late, &RpcInvokeError::CallerDeadlineExceeded);
    assert!(workers.behavior_counts().is_empty());
    assert_eq!(trace.event_count(), 0);
}

#[tokio::test(start_paused = true)]
async fn callers_leaving_after_a_simulated_hand_out_leave_the_rpc_running() {
    let (workers, _trace) = calm_workers();
    let port = workers.dispatcher_for("node-1");
    let gate = DispatchCallerGate::new();
    let call = port.invoke_worker_rpc(invocation(
        &gate,
        Instant::now() + Duration::from_millis(100),
    ));
    tokio::pin!(call);
    assert!(futures::poll!(call.as_mut()).is_pending());
    gate.close();
    let outcome = call.await;
    assert!(outcome.result.is_ok(), "{:?}", outcome.result);
    assert!(outcome.is_handed_out);
}
