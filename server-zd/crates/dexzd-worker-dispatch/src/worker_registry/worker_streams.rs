// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Worker stream kinds, the Step backoff of streams without reserved-slot dispatch, clean
//! half-close, and the start and end of an assignment.

use super::*;
use dexzd_metrics::WorkerStreamProtocolError;
use dexzd_protocol::dex::{PollWorkerSlotKind, PollWorkerTaskRegister};

const FIRST_STEP_BACKOFF: Duration = Duration::from_millis(300);
const LONGEST_STEP_BACKOFF: Duration = Duration::from_secs(2);
/// How long a clean half-close with a task outstanding waits for a reset of the same stream.
const HALF_CLOSE_RESET_GRACE: Duration = Duration::from_millis(200);

/// How a stream takes tasks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum StreamSlot {
    /// An SDK without reserved-slot dispatch: one queue, and capacity rejections are normal.
    Legacy,
    /// One reserved Worker slot for Steps and RPCs.
    ReservedStepAndRpc,
    /// One reserved Worker slot for RPCs only (plan D57).
    ReservedRpcOnly,
}

impl StreamSlot {
    /// Returns the slot of a validated registration.
    pub(super) fn of(registration: &PollWorkerTaskRegister) -> Self {
        if !registration.supports_reserved_slot_dispatch {
            return Self::Legacy;
        }
        match PollWorkerSlotKind::try_from(registration.slot_kind) {
            Ok(PollWorkerSlotKind::RpcOnly) => Self::ReservedRpcOnly,
            _ => Self::ReservedStepAndRpc,
        }
    }

    pub(super) fn is_reserved(self) -> bool {
        self != Self::Legacy
    }

    pub(super) fn may_run_steps(self) -> bool {
        self != Self::ReservedRpcOnly
    }
}

/// Returns the Flow types whose durable queues a registration may claim from.
pub(super) fn backlog_flow_types(registration: &PollWorkerTaskRegister) -> Vec<String> {
    if !registration.supports_reserved_slot_dispatch {
        return (registration.queue != registration.app_worker_id)
            .then(|| registration.queue.clone())
            .into_iter()
            .collect();
    }
    if StreamSlot::of(registration) == StreamSlot::ReservedRpcOnly {
        return Vec::new();
    }
    let mut flow_types = registration.flow_types.clone();
    flow_types.sort();
    flow_types.dedup();
    flow_types
}

/// Returns the queues a validated registration serves: a reserved slot serves its sticky queue
/// and every declared Flow type (plan D58), a legacy stream its one queue.
pub(super) fn subscribed_queues(registration: &PollWorkerTaskRegister) -> Vec<String> {
    if !registration.supports_reserved_slot_dispatch {
        return vec![registration.queue.clone()];
    }
    let mut queues = vec![registration.app_worker_id.clone()];
    for flow_type in &registration.flow_types {
        if !queues.contains(flow_type) {
            queues.push(flow_type.clone());
        }
    }
    queues
}

/// A Step capacity backoff of a legacy stream; dropping it stops its wake-up timer.
pub(super) struct StepBackoff {
    duration: Duration,
    ends_at: Instant,
    end_timer: JoinHandle<()>,
}

impl Drop for StepBackoff {
    fn drop(&mut self) {
        self.end_timer.abort();
    }
}

/// Why a task frame was not sent.
pub(super) enum TaskSendError {
    /// The stream half-closed or is gone, so the Worker never received the task.
    NotDelivered,
    /// The node lease is no longer valid; the stream stays with the caller.
    LeaseInvalid,
}

/// What an admitted hand-out holds until its task frame is enqueued.
pub(super) trait HandOutAdmission {
    /// Records that the task frame was enqueued on the Worker's stream.
    fn record_enqueued(&mut self);
}

impl HandOutAdmission for () {
    fn record_enqueued(&mut self) {}
}

/// Why a task frame that needed admission did not go out.
pub(super) enum AdmittedSendError<E> {
    /// The send failed as an unconditional send fails.
    Send(TaskSendError),
    /// The stream's output closed, so the Worker never got the task; disconnect it outside the registry lock.
    OutputClosed,
    /// The admission refused the hand-out; the stream stays with the caller.
    Refused(E),
}

impl WorkerStream {
    /// Returns when the stream's Step backoff ends, or `None` when Steps may use it at `now`.
    pub(super) fn step_backoff_end(&self, now: Instant) -> Option<Instant> {
        let state = self.state.lock().expect("Worker state lock poisoned");
        state
            .step_backoff
            .as_ref()
            .map(|backoff| backoff.ends_at)
            .filter(|ends_at| *ends_at > now)
    }
}

/// Stops sending on a reserved-slot stream the Worker cleanly half-closed, then tells its
/// assignment, after every earlier frame, so it can tell whether the task had output.
///
/// Some clients cancel a call with END_STREAM followed by RST_STREAM. A reset within
/// [`HALF_CLOSE_RESET_GRACE`] drops the response side, so the assignment ends as a
/// disconnect instead of a half-close.
pub(super) async fn half_close(dispatch: &WorkerDispatch, worker: &WorkerStream) {
    let frames = {
        let mut registry = dispatch.lock_registry();
        registry.take_idle(worker);
        let mut state = worker.state.lock().expect("Worker state lock poisoned");
        state.is_send_stopped = true;
        state
            .current
            .as_ref()
            .map(|assignment| assignment.frames.clone())
    };
    let Some(frames) = frames else {
        return;
    };
    if tokio::time::timeout(HALF_CLOSE_RESET_GRACE, worker.output.closed())
        .await
        .is_ok()
    {
        tracing::debug!("Worker reset its stream right after half-closing it");
        return;
    }
    if frames.send(AssignmentFrame::HalfClosed).await.is_err() {
        tracing::debug!("half-close reached an abandoned assignment");
    }
}

/// Sends `task_frame` on a stream this caller took, checking the node lease and the stream's
/// half-close under the stream's state lock, with no await in between. It also refuses once
/// matching began ending streams; an attempt drain does not withhold the frame.
///
/// Returns the receiver of the Worker's frames for the task, [`TaskSendError::LeaseInvalid`]
/// when the node may not hand out tasks (the stream stays taken), or
/// [`TaskSendError::NotDelivered`] when the stream half-closed, is gone, or matching is
/// ending its streams.
pub(super) fn send_task_frame(
    dispatch: &WorkerDispatch,
    worker: &WorkerStream,
    task_id: &str,
    task_type: &TaskTypeKey,
    task_frame: dexzd_protocol::dex::PollWorkerTask,
) -> Result<mpsc::Receiver<AssignmentFrame>, TaskSendError> {
    // RPC hand-outs must pass hand-out admission, which records them.
    debug_assert_eq!(task_type.kind, TaskKind::Step, "an RPC skipped admission");
    let admit_always = || Ok::<(), std::convert::Infallible>(());
    let response = Ok(PollWorkerTaskResponse {
        frame: Some(poll_worker_task_response::Frame::Task(task_frame)),
    });
    let prepared = PreparedTaskFrame::new(task_id, task_type, response.into());
    send_admitted_task_frame(dispatch, worker, prepared, admit_always).map_err(
        |error| match error {
            AdmittedSendError::Send(error) => error,
            // The only caller disconnects the stream on `NotDelivered`.
            AdmittedSendError::OutputClosed => TaskSendError::NotDelivered,
            AdmittedSendError::Refused(never) => match never {},
        },
    )
}

/// A task's stream output and its assignment, built before hand-out admission so admission is last.
pub(super) struct PreparedTaskFrame {
    assignment: Assignment,
    output: WorkerStreamOutput,
    receiver: mpsc::Receiver<AssignmentFrame>,
}

impl PreparedTaskFrame {
    pub(super) fn new(task_id: &str, task_type: &TaskTypeKey, output: WorkerStreamOutput) -> Self {
        let (sender, receiver) = mpsc::channel(32);
        Self {
            assignment: Assignment {
                task_id: task_id.to_owned(),
                task_type: task_type.clone(),
                frames: sender,
                has_output: false,
            },
            output,
            receiver,
        }
    }

    /// Prepares the task of `request` for a stream that is not picked yet. It shares the payload;
    /// the stream's response side builds the frame.
    pub(super) fn for_dispatch(
        task_id: &str,
        task_type: &TaskTypeKey,
        request: &DispatchRequest,
    ) -> Self {
        let output = WorkerStreamOutput::Task {
            task_id: task_id.to_owned(),
            deadline: request.deadline,
            payload: request.payload.clone(),
        };
        Self::new(task_id, task_type, output)
    }
}

/// The task a stream runs.
pub(super) struct Assignment {
    pub(super) task_id: String,
    pub(super) task_type: TaskTypeKey,
    pub(super) frames: mpsc::Sender<AssignmentFrame>,
    /// The Worker sent output for the task, so it may be running it.
    pub(super) has_output: bool,
}

pub(super) enum AssignmentFrame {
    Output(Box<PollWorkerTaskFrame>),
    Reject(PollWorkerTaskRejectReason),
    /// The Worker cleanly half-closed the stream after every earlier frame.
    HalfClosed,
}

/// Sends like [`send_admitted_task_frame`] while the caller still holds `registry`'s lock from the pick.
///
/// Returns what [`send_admitted_task_frame`] returns. When that enqueued an RPC, the stream's
/// Worker became the preference of `flow` (queue and Flow ID) under the same lock, so the
/// preference follows hand-out order; a Step set its preference at the pick. The caller cleans
/// up a failure after it releases the registry lock.
pub(super) fn send_picked_task_frame<G: HandOutAdmission, E>(
    dispatch: &WorkerDispatch,
    registry: &mut Registry,
    worker: &WorkerStream,
    prepared: PreparedTaskFrame,
    admit: impl FnOnce() -> Result<G, E>,
    (queue_key, flow_id): (&MatchingQueueKey, &str),
) -> Result<mpsc::Receiver<AssignmentFrame>, AdmittedSendError<E>> {
    let is_rpc = prepared.assignment.task_type.kind == TaskKind::Rpc;
    let sent = send_admitted_task_frame(dispatch, worker, prepared, admit);
    if sent.is_ok()
        && is_rpc
        && let Some(queue) = registry.queues.get_mut(queue_key)
    {
        let affinity_duration = dispatch.inner.config.affinity_duration;
        queue.remember(flow_id, &worker.app_worker_id, affinity_duration);
    }
    sent
}

/// Sends like [`send_task_frame`]; `admit` is the hand-out admission point, right before the enqueue.
///
/// The guard `admit` returns is held through the enqueue. The network may deliver the frame later.
/// It takes no registry lock, so a caller may hold that lock around it.
///
/// Returns the receiver of the Worker's frames, [`AdmittedSendError::Refused`] with the error of
/// `admit` (the stream stays with the caller), [`AdmittedSendError::OutputClosed`] when the
/// enqueue failed because the stream's output closed (the caller disconnects the stream), or
/// [`AdmittedSendError::Send`] as [`send_task_frame`] fails otherwise.
pub(super) fn send_admitted_task_frame<G: HandOutAdmission, E>(
    dispatch: &WorkerDispatch,
    worker: &WorkerStream,
    prepared: PreparedTaskFrame,
    admit: impl FnOnce() -> Result<G, E>,
) -> Result<mpsc::Receiver<AssignmentFrame>, AdmittedSendError<E>> {
    // Read before the state lock: stream readers hold this watch while taking that lock.
    let is_stream_shutdown = *dispatch.inner.stream_shutdown.borrow();
    let mut state = worker.state.lock().expect("Worker state lock poisoned");
    if state.is_send_stopped || state.is_closing || is_stream_shutdown {
        return Err(AdmittedSendError::Send(TaskSendError::NotDelivered));
    }
    if !dispatch.may_hand_out_tasks() {
        return Err(AdmittedSendError::Send(TaskSendError::LeaseInvalid));
    }
    let mut admission = admit().map_err(AdmittedSendError::Refused)?;
    #[cfg(test)]
    if let Some(hook) = &*dispatch
        .inner
        .admitted_hand_out_hook_for_test
        .lock()
        .unwrap()
    {
        hook();
    }
    state.current = Some(prepared.assignment);
    let is_sent = worker.output.send(prepared.output).is_ok();
    if is_sent {
        admission.record_enqueued();
    }
    drop(admission);
    if !is_sent {
        state.current = None;
        return Err(AdmittedSendError::OutputClosed);
    }
    Ok(prepared.receiver)
}

/// How an assignment ended on its stream.
pub(super) enum AssignmentEnd {
    /// The Worker sent the task's final output.
    Final,
    /// The Worker declined the task before any output.
    Rejected(PollWorkerTaskRejectReason),
}

/// Ends the assignment of `task_id` and makes the stream idle again.
///
/// An unknown type goes into the unsupported type cache first, so no dispatch of that type
/// takes the stream once it is idle. A legacy capacity rejection starts or doubles the
/// stream's Step backoff; a Step's final output ends it. Returns false when the stream must close because matching shuts down.
pub(super) fn finish_assignment(
    dispatch: &WorkerDispatch,
    worker: &WorkerStream,
    task_id: &str,
    end: AssignmentEnd,
) -> bool {
    let mut state = worker.state.lock().expect("Worker state lock poisoned");
    let Some(assignment) = state
        .current
        .take_if(|assignment| assignment.task_id == task_id)
    else {
        return true;
    };
    let task_type = assignment.task_type;
    state.is_busy = false;
    match end {
        // An RPC result says nothing about the Worker's Step capacity or Step types.
        AssignmentEnd::Final if task_type.kind == TaskKind::Step => {
            state.step_backoff = None;
            drop(state);
            dispatch
                .lock_registry()
                .release_reprobes_after_step(worker, Instant::now());
            state = worker.state.lock().expect("Worker state lock poisoned");
        }
        AssignmentEnd::Final => {}
        AssignmentEnd::Rejected(PollWorkerTaskRejectReason::NoCapacity)
            if worker.slot == StreamSlot::Legacy =>
        {
            let duration = state
                .step_backoff
                .as_ref()
                .map_or(FIRST_STEP_BACKOFF, |backoff| {
                    (backoff.duration * 2).min(LONGEST_STEP_BACKOFF)
                });
            let ends_at = Instant::now() + duration;
            let timer_dispatch = dispatch.clone();
            let stream_id = worker.id;
            let end_timer = tokio::spawn(async move {
                tokio::time::sleep_until(tokio::time::Instant::from_std(ends_at)).await;
                timer_dispatch.end_step_backoff(stream_id);
            });
            state.step_backoff = Some(StepBackoff {
                duration,
                ends_at,
                end_timer,
            });
        }
        AssignmentEnd::Rejected(reason) => {
            let is_unknown_type = match task_type.kind {
                TaskKind::Step => reason == PollWorkerTaskRejectReason::UnknownStep,
                TaskKind::Rpc => reason == PollWorkerTaskRejectReason::UnknownRpc,
            };
            if is_unknown_type {
                drop(state);
                record_declined_type(dispatch, worker, task_type);
                state = worker.state.lock().expect("Worker state lock poisoned");
            }
        }
    }
    if state.is_closing {
        send_reconnect(worker, "matching server is closing");
        return false;
    }
    drop(state);
    dispatch.make_idle(worker);
    true
}

/// Caches that `worker`'s Worker declined `task_type`, unless the stream is gone: its
/// disconnect already removed the Worker's entries, and nothing would remove a later one.
fn record_declined_type(dispatch: &WorkerDispatch, worker: &WorkerStream, task_type: TaskTypeKey) {
    let mut registry = dispatch.lock_registry();
    if registry.streams.contains_key(&worker.id) {
        registry
            .unsupported_types
            .insert(task_type, &worker.app_worker_id);
    }
}

/// Records a Worker stream that broke the dispatch protocol.
pub(super) fn record_protocol_error(dispatch: &WorkerDispatch, error: WorkerStreamProtocolError) {
    dispatch
        .inner
        .metrics
        .worker_stream_protocol_errors
        .record(error);
}

pub(super) fn send_reconnect(worker: &WorkerStream, reason: &str) {
    if worker
        .output
        .send(
            Ok(PollWorkerTaskResponse {
                frame: Some(poll_worker_task_response::Frame::Reconnect(
                    PollWorkerTaskReconnect {
                        reason: reason.to_owned(),
                    },
                )),
            })
            .into(),
        )
        .is_err()
    {
        tracing::debug!("Worker response stream closed before reconnect");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dexzd_clock::SystemWallClock;

    fn registered_stream(dispatch: &WorkerDispatch, app_worker_id: &str) -> Arc<WorkerStream> {
        let (output, _response) = mpsc::unbounded_channel();
        let (close, _closing) = watch::channel(false);
        let worker = Arc::new(WorkerStream {
            id: Uuid::now_v7(),
            tenant_id: 7,
            queue_keys: Vec::new(),
            task_queue: String::new(),
            backlog_flow_types: Vec::new(),
            app_worker_id: app_worker_id.to_owned(),
            slot: StreamSlot::ReservedStepAndRpc,
            output,
            close,
            state: Mutex::new(WorkerState::default()),
        });
        let mut registry = dispatch.lock_registry();
        registry
            .worker_stream_ids
            .insert((7, app_worker_id.to_owned()), HashSet::from([worker.id]));
        registry.streams.insert(worker.id, worker.clone());
        worker
    }

    /// A decline that races the Worker's final disconnect leaves no entry behind: nothing
    /// would remove it, and its eviction would wait forever for a Step the Worker never runs.
    #[test]
    fn a_decline_after_the_final_disconnect_records_nothing() {
        let config = MatchingConfig {
            unsupported_type_cache_entries: 1,
            ..MatchingConfig::default()
        };
        let dispatch = WorkerDispatch::new(config, Arc::new(SystemWallClock));
        let task_type = TaskTypeKey {
            tenant_id: 7,
            task_queue: String::new(),
            flow_type: "Flow".to_owned(),
            kind: TaskKind::Step,
            name: "Missing".to_owned(),
        };
        let gone = registered_stream(&dispatch, "gone");
        dispatch.disconnect(gone.id);
        record_declined_type(&dispatch, &gone, task_type.clone());
        let present = registered_stream(&dispatch, "present");
        record_declined_type(&dispatch, &present, task_type.clone());
        let registry = dispatch.lock_registry();
        assert!(!registry.unsupported_types.excludes(&task_type, "gone"));
        assert!(registry.unsupported_types.excludes(&task_type, "present"));
    }
}
