// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Hand-out admission against caller departure, cancel, and cutoff, and the hand-out record.

use std::sync::atomic::AtomicBool;

use super::*;
use crate::{DispatchCallerGate, DispatchHandOutRecord};

impl WorkerDispatch {
    /// Waits at the pause armed by [`arm_hand_out_pause`], once; a no-op when none is armed.
    pub(in crate::worker_registry) async fn pause_before_hand_out_for_test(&self) {
        let pause = self
            .inner
            .hand_out_pause_for_test
            .lock()
            .expect("hand-out pause lock poisoned")
            .take();
        if let Some(pause) = pause {
            pause.0.notify_one();
            pause.1.notified().await;
        }
    }
}

/// Makes the next search pause after it prepared a task frame, right before it picks a stream
/// and admits the hand-out: returns (paused, resume).
fn arm_hand_out_pause(dispatch: &WorkerDispatch) -> Arc<(Notify, Notify)> {
    let pause = Arc::new((Notify::new(), Notify::new()));
    *dispatch
        .inner
        .hand_out_pause_for_test
        .lock()
        .expect("hand-out pause lock poisoned") = Some(pause.clone());
    pause
}

fn gated_rpc_request(index: usize, gate: &DispatchCallerGate) -> DispatchRequest {
    DispatchRequest {
        caller_gate: Some(gate.clone()),
        ..rpc_request(index, None)
    }
}

/// Returns the IDs of the task frames already queued on a Worker stream.
fn queued_task_ids(responses: &mut WorkerResponses) -> Vec<String> {
    let mut task_ids = Vec::new();
    while let Ok(output) = responses.try_recv() {
        if let Ok(PollWorkerTaskResponse {
            frame: Some(poll_worker_task_response::Frame::Task(task)),
        }) = output.into_response()
        {
            task_ids.push(task.task_id);
        }
    }
    task_ids
}

async fn reject_task(
    dispatch: &WorkerDispatch,
    worker: &WorkerStream,
    task_id: String,
    reason: PollWorkerTaskRejectReason,
) {
    let frame = PollWorkerTaskRequest {
        frame: Some(poll_worker_task_request::Frame::Reject(
            dexzd_protocol::dex::PollWorkerTaskReject {
                task_id,
                reason: reason as i32,
            },
        )),
    };
    worker_protocol::process_worker_frame(dispatch, worker, frame)
        .await
        .expect("a task rejection is valid");
}

/// Asserts that no frame reached the Worker and that its stream serves the next RPC.
async fn assert_stream_serves_next_rpc(
    dispatch: &WorkerDispatch,
    worker: &WorkerStream,
    responses: &mut WorkerResponses,
) {
    assert_eq!(queued_task_ids(responses), Vec::<String>::new());
    assert_eq!(dispatch.inner.metrics.matching_queued_tasks.get(), 0);
    assert_registry_is_consistent(dispatch, 1);
    let next = dispatch
        .dispatch(rpc_request(1, None))
        .expect("dispatch starts");
    let task_id = within_test_wait_limit("the next RPC task", next_task_id(responses))
        .await
        .expect("a task");
    complete_rpc(dispatch, worker, task_id).await;
    assert!(matches!(
        within_test_wait_limit("the next RPC outcome", single_outcome(next)).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

/// Starts `request`, pauses it right before it picks a stream, runs `interrupt`, and resumes.
///
/// Returns the dispatch outcome and whether a Worker may have run the task.
async fn interrupt_before_hand_out(
    dispatch: &WorkerDispatch,
    request: DispatchRequest,
    interrupt: impl AsyncFnOnce(&DispatchHandle),
) -> (DispatchOutcome, bool) {
    let pause = arm_hand_out_pause(dispatch);
    let handle = dispatch.dispatch(request).expect("dispatch starts");
    within_test_wait_limit("the hand-out pause", pause.0.notified()).await;
    interrupt(&handle).await;
    pause.1.notify_one();
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the refused outcome", single_outcome(handle)).await;
    (outcome, hand_outs.is_handed_out())
}

/// A last caller leaving between the search's check and admission stops the hand-out.
#[tokio::test]
async fn a_caller_gate_closed_at_admission_sends_no_frame_and_frees_the_stream() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    // Lock 1 is the check before the pick; lock 2 is hand-out admission.
    gate.close_on_lock_for_test(2);
    let handle = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the refused outcome", single_outcome(handle)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(gate.is_closed() && !hand_outs.is_handed_out());
    assert_stream_serves_next_rpc(&dispatch, &worker, &mut responses).await;
}

/// Callers leaving after the frame was prepared stop the hand-out.
#[tokio::test]
async fn callers_leaving_after_preparation_stop_the_hand_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let close_gate = async |_: &DispatchHandle| gate.close();
    let (outcome, is_handed_out) =
        interrupt_before_hand_out(&dispatch, gated_rpc_request(0, &gate), close_gate).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(!is_handed_out);
    assert_stream_serves_next_rpc(&dispatch, &worker, &mut responses).await;
}

/// A cancel after the frame was prepared stops the hand-out.
#[tokio::test]
async fn a_cancel_after_preparation_stops_the_hand_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let cancel = async |handle: &DispatchHandle| handle.cancel();
    let (outcome, is_handed_out) =
        interrupt_before_hand_out(&dispatch, gated_rpc_request(0, &gate), cancel).await;
    assert!(matches!(outcome, DispatchOutcome::Cancelled), "{outcome:?}");
    assert!(!is_handed_out);
    assert_stream_serves_next_rpc(&dispatch, &worker, &mut responses).await;
}

/// The transport cutoff passing while the frame is prepared stops the hand-out.
#[tokio::test(start_paused = true)]
async fn a_cutoff_passing_during_preparation_stops_the_hand_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let request = DispatchRequest {
        caller_hand_out_by: Some(tokio::time::Instant::now() + Duration::from_millis(100)),
        ..gated_rpc_request(0, &gate)
    };
    let pass_cutoff = async |_: &DispatchHandle| {
        tokio::time::advance(Duration::from_millis(100)).await;
    };
    let (outcome, is_handed_out) = interrupt_before_hand_out(&dispatch, request, pass_cutoff).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallerDeadlineExceeded),
        "{outcome:?}"
    );
    assert!(!is_handed_out);
    assert_stream_serves_next_rpc(&dispatch, &worker, &mut responses).await;
}

/// A search with no Worker ends exactly at the caller's transport cutoff, on the Tokio clock.
#[tokio::test(start_paused = true)]
async fn a_waiting_search_ends_at_the_transport_cutoff() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let gate = DispatchCallerGate::new();
    let started_at = tokio::time::Instant::now();
    let request = DispatchRequest {
        caller_hand_out_by: Some(started_at + Duration::from_millis(100)),
        ..gated_rpc_request(0, &gate)
    };
    let handle = dispatch.dispatch(request).expect("dispatch starts");
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the refused outcome", single_outcome(handle)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallerDeadlineExceeded),
        "{outcome:?}"
    );
    assert_eq!(started_at.elapsed(), Duration::from_millis(100));
    assert!(!hand_outs.is_handed_out());
}

/// Admission holds the caller gate's lock through the enqueue, so a close waits for it.
#[tokio::test]
async fn admission_holds_the_caller_gate_through_the_enqueue() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let is_gate_held = Arc::new(AtomicBool::new(false));
    let observed_gate = gate.clone();
    let observed = is_gate_held.clone();
    *dispatch
        .inner
        .admitted_hand_out_hook_for_test
        .lock()
        .expect("admission hook lock poisoned") = Some(Box::new(move || {
        observed.store(observed_gate.is_locked_for_test(), Ordering::SeqCst);
    }));
    let handle = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    let task_id = within_test_wait_limit("the RPC task", next_task_id(&mut responses))
        .await
        .expect("a task");
    assert!(is_gate_held.load(Ordering::SeqCst));
    assert!(handle.is_handed_out());
    gate.close();
    complete_rpc(&dispatch, &worker, task_id).await;
    assert!(matches!(
        within_test_wait_limit("the RPC outcome", single_outcome(handle)).await,
        DispatchOutcome::WorkerResult { .. }
    ));
}

/// A Worker lost before any output may have run the RPC, whatever ends the search.
#[tokio::test]
async fn a_worker_lost_before_output_keeps_the_rpc_handed_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let handle = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    within_test_wait_limit("the RPC task", next_task_id(&mut responses))
        .await
        .expect("a task");
    dispatch.disconnect(worker.id);
    gate.close();
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the RPC outcome", single_outcome(handle)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(hand_outs.is_handed_out());
}

/// A Worker lost after the search window, with handler time left, may have run the RPC.
#[tokio::test]
async fn a_worker_lost_after_the_search_window_keeps_the_rpc_handed_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let search_wait = Duration::from_millis(20);
    let request = DispatchRequest {
        sticky_wait: Some(Duration::ZERO),
        dispatch_wait: Some(search_wait),
        ..rpc_request(0, None)
    };
    let started_at = Instant::now();
    let handle = dispatch.dispatch(request).expect("dispatch starts");
    within_test_wait_limit("the RPC task", next_task_id(&mut responses))
        .await
        .expect("a task");
    wait_until("the search window ends", || {
        started_at.elapsed() > search_wait
    })
    .await;
    dispatch.disconnect(worker.id);
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the RPC outcome", single_outcome(handle)).await;
    assert!(
        matches!(&outcome, DispatchOutcome::DispatchError { reason, .. }
            if *reason == DispatchTaskErrorReason::WorkerDisconnected),
        "{outcome:?}"
    );
    assert!(hand_outs.is_handed_out());
}

/// A Worker that declined the RPC did not run it, so the dispatch records no hand-out.
#[tokio::test]
async fn callers_leaving_after_a_worker_declined_leave_the_rpc_not_handed_out() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (worker, mut responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let handle = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    let task_id = within_test_wait_limit("the RPC task", next_task_id(&mut responses))
        .await
        .expect("a task");
    reject_task(
        &dispatch,
        &worker,
        task_id,
        PollWorkerTaskRejectReason::UnknownRpc,
    )
    .await;
    gate.close();
    let hand_outs = handle.hand_outs.clone();
    let outcome = within_test_wait_limit("the RPC outcome", single_outcome(handle)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(!hand_outs.is_handed_out());
}

/// A later Worker's decline revokes only its own hand-out, not that of a Worker lost before output.
#[tokio::test]
async fn a_later_decline_keeps_the_hand_out_of_a_worker_lost_before_output() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (lost, mut lost_responses) = connect_stream(&dispatch, "worker-a");
    let gate = DispatchCallerGate::new();
    let record = DispatchHandOutRecord::new();
    let request = DispatchRequest {
        hand_out_record: Some(record.clone()),
        ..gated_rpc_request(0, &gate)
    };
    let handle = dispatch.dispatch(request).expect("dispatch starts");
    within_test_wait_limit("the first task", next_task_id(&mut lost_responses))
        .await
        .expect("a task");
    dispatch.disconnect(lost.id);
    let (declining, mut declining_responses) = connect_stream(&dispatch, "worker-b");
    let task_id =
        within_test_wait_limit("the rematched task", next_task_id(&mut declining_responses))
            .await
            .expect("a task");
    reject_task(
        &dispatch,
        &declining,
        task_id,
        PollWorkerTaskRejectReason::UnknownRpc,
    )
    .await;
    gate.close();
    let outcome = within_test_wait_limit("the RPC outcome", single_outcome(handle)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(record.is_handed_out(), "the caller's record keeps worker-a");
}

/// Returns the Worker the request's Flow prefers on its Flow type queue.
fn preferred_worker(dispatch: &WorkerDispatch, request: &DispatchRequest) -> Option<String> {
    let key = MatchingQueueKey::new(request.tenant_id, &request.task_queue, &request.flow_type);
    let registry = dispatch.lock_registry();
    let queue = registry.queues.get(&key)?;
    queue
        .affinity
        .get(&request.flow_id)
        .map(|(app_worker_id, _)| app_worker_id.clone())
}

/// A hand-out refused on another Worker keeps the Flow's preference for its busy Worker.
#[tokio::test]
async fn a_refused_hand_out_keeps_the_flows_preferred_worker() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (preferred, mut preferred_responses) = connect_stream(&dispatch, "worker-a");
    let first = dispatch
        .dispatch(rpc_request(0, None))
        .expect("dispatch starts");
    let task_id = within_test_wait_limit("the first task", next_task_id(&mut preferred_responses))
        .await
        .expect("a task");
    complete_rpc(&dispatch, &preferred, task_id).await;
    within_test_wait_limit("the first outcome", single_outcome(first)).await;
    let (_other, mut other_responses) = connect_stream(&dispatch, "worker-b");
    let busy = dispatch
        .dispatch(rpc_request(0, None))
        .expect("dispatch starts");
    let busy_task_id =
        within_test_wait_limit("the busy task", next_task_id(&mut preferred_responses))
            .await
            .expect("a task");
    let gate = DispatchCallerGate::new();
    let close_gate = async |_: &DispatchHandle| gate.close();
    let (outcome, is_handed_out) =
        interrupt_before_hand_out(&dispatch, gated_rpc_request(0, &gate), close_gate).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert!(!is_handed_out);
    assert_eq!(queued_task_ids(&mut other_responses), Vec::<String>::new());
    let request = rpc_request(0, None);
    assert_eq!(
        preferred_worker(&dispatch, &request).as_deref(),
        Some("worker-a")
    );
    complete_rpc(&dispatch, &preferred, busy_task_id).await;
    within_test_wait_limit("the busy outcome", single_outcome(busy)).await;
}

/// A refused hand-out keeps the preference a concurrent dispatch set for the same app Worker ID.
#[tokio::test]
async fn a_refused_hand_out_keeps_a_concurrent_preference_for_the_same_worker_id() {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (first_stream, mut first_responses) = connect_stream(&dispatch, "worker-b");
    let (second_stream, mut second_responses) = connect_stream(&dispatch, "worker-b");
    let gate = DispatchCallerGate::new();
    let pause = arm_hand_out_pause(&dispatch);
    let refused = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    within_test_wait_limit("the hand-out pause", pause.0.notified()).await;
    let concurrent = dispatch
        .dispatch(rpc_request(0, None))
        .expect("dispatch starts");
    let (serving, task_id) = tokio::select! {
        task_id = next_task_id(&mut first_responses) => (first_stream, task_id),
        task_id = next_task_id(&mut second_responses) => (second_stream, task_id),
    };
    let request = rpc_request(0, None);
    wait_until("the enqueued RPC sets the preference", || {
        preferred_worker(&dispatch, &request).is_some()
    })
    .await;
    gate.close();
    pause.1.notify_one();
    let outcome = within_test_wait_limit("the refused outcome", single_outcome(refused)).await;
    assert!(
        matches!(outcome, DispatchOutcome::CallersLeft),
        "{outcome:?}"
    );
    assert_eq!(
        preferred_worker(&dispatch, &request).as_deref(),
        Some("worker-b")
    );
    complete_rpc(&dispatch, &serving, task_id.expect("the concurrent task")).await;
    within_test_wait_limit("the concurrent outcome", single_outcome(concurrent)).await;
}

/// An RPC declined with `reason` goes to another Worker; callers leaving afterwards do not stop it.
async fn assert_declined_rpc_rematches(slot: StreamSlot, reason: PollWorkerTaskRejectReason) {
    let dispatch = WorkerDispatch::new(MatchingConfig::default(), Arc::new(SystemWallClock));
    let (declining, mut declining_responses) =
        connect_stream_with_slot(&dispatch, "worker-a", slot);
    let gate = DispatchCallerGate::new();
    let handle = dispatch
        .dispatch(gated_rpc_request(0, &gate))
        .expect("dispatch starts");
    let declined_task_id =
        within_test_wait_limit("the first task", next_task_id(&mut declining_responses))
            .await
            .expect("a task");
    reject_task(&dispatch, &declining, declined_task_id, reason).await;
    wait_until("the decline is recorded", || !handle.is_handed_out()).await;
    let (serving, mut serving_responses) = connect_stream(&dispatch, "worker-b");
    let task_id =
        within_test_wait_limit("the rematched task", next_task_id(&mut serving_responses))
            .await
            .expect("a task");
    gate.close();
    complete_rpc(&dispatch, &serving, task_id).await;
    let hand_outs = handle.hand_outs.clone();
    assert!(matches!(
        within_test_wait_limit("the RPC outcome", single_outcome(handle)).await,
        DispatchOutcome::WorkerResult { app_worker_id, .. } if app_worker_id == "worker-b"
    ));
    assert!(hand_outs.is_handed_out());
}

#[tokio::test]
async fn an_rpc_declined_as_unknown_rematches() {
    assert_declined_rpc_rematches(
        StreamSlot::ReservedStepAndRpc,
        PollWorkerTaskRejectReason::UnknownRpc,
    )
    .await;
}

#[tokio::test]
async fn an_rpc_declined_for_capacity_by_a_legacy_stream_rematches() {
    assert_declined_rpc_rematches(StreamSlot::Legacy, PollWorkerTaskRejectReason::NoCapacity).await;
}
