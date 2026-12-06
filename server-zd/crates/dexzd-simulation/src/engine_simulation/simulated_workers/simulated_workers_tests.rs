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

use dexzd_engine::{FlowAddress, RpcInvokeError, RpcWorkerInvoker, WorkerRpcInvocation};
use dexzd_keyspace::{PartitionId, RunId, TenantId};
use dexzd_worker_dispatch::{DispatchCallerGate, DispatchHandOutRecord};
use tokio::time::Instant;

use super::SimulatedWorkers;
use crate::engine_simulation::event_trace::EventTrace;

fn invocation(
    caller_gate: &DispatchCallerGate,
    caller_hand_out_by: Instant,
    hand_out_record: &DispatchHandOutRecord,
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
        hand_out_record: hand_out_record.clone(),
    }
}

fn calm_workers() -> (Arc<SimulatedWorkers>, Arc<EventTrace>) {
    let trace = Arc::new(EventTrace::new(Instant::now()));
    let workers = Arc::new(SimulatedWorkers::new(7, false, false, Arc::clone(&trace)));
    workers.set_calm(true);
    (workers, trace)
}

/// Asserts the refusal, that nothing was handed out, and that no Worker behavior was drawn or traced.
async fn assert_refused(
    caller_gate: &DispatchCallerGate,
    hand_out_by: Instant,
    refusal: &RpcInvokeError,
) {
    let (workers, trace) = calm_workers();
    let port = workers.dispatcher_for("node-1");
    let record = DispatchHandOutRecord::new();
    let result = port
        .invoke_worker_rpc(invocation(caller_gate, hand_out_by, &record))
        .await;
    assert_eq!(result.as_ref().err(), Some(refusal));
    assert!(!record.is_handed_out());
    assert!(workers.behavior_counts().is_empty());
    assert_eq!(trace.event_count(), 0);
}

#[tokio::test(start_paused = true)]
async fn a_closed_gate_refuses_before_any_simulated_worker_draw() {
    let closed_gate = DispatchCallerGate::new();
    closed_gate.close();
    let hand_out_by = Instant::now() + Duration::from_millis(100);
    assert_refused(&closed_gate, hand_out_by, &RpcInvokeError::CallersLeft).await;
}

#[tokio::test(start_paused = true)]
async fn a_past_cutoff_refuses_before_any_simulated_worker_draw() {
    let hand_out_by = Instant::now() + Duration::from_millis(100);
    tokio::time::advance(Duration::from_millis(100)).await;
    let open_gate = DispatchCallerGate::new();
    assert_refused(
        &open_gate,
        hand_out_by,
        &RpcInvokeError::CallerDeadlineExceeded,
    )
    .await;
}

/// Real dispatch checks the gate first, so callers leaving wins over a cutoff that also passed.
#[tokio::test(start_paused = true)]
async fn a_closed_gate_at_the_exact_cutoff_reports_that_callers_left() {
    let hand_out_by = Instant::now() + Duration::from_millis(100);
    tokio::time::advance(Duration::from_millis(100)).await;
    assert_eq!(Instant::now(), hand_out_by);
    let closed_gate = DispatchCallerGate::new();
    closed_gate.close();
    assert_refused(&closed_gate, hand_out_by, &RpcInvokeError::CallersLeft).await;
}

#[tokio::test(start_paused = true)]
async fn callers_leaving_after_a_simulated_hand_out_leave_the_rpc_running() {
    let (workers, _trace) = calm_workers();
    let port = workers.dispatcher_for("node-1");
    let gate = DispatchCallerGate::new();
    let record = DispatchHandOutRecord::new();
    let call = port.invoke_worker_rpc(invocation(
        &gate,
        Instant::now() + Duration::from_millis(100),
        &record,
    ));
    tokio::pin!(call);
    assert!(futures::poll!(call.as_mut()).is_pending());
    assert!(record.is_handed_out());
    gate.close();
    let result = call.await;
    assert!(result.is_ok(), "{result:?}");
    assert!(record.is_handed_out());
}
