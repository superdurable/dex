// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use dexzd_keyspace::PartitionId;
use dexzd_protocol::dex::{
    DispatchTaskErrorReason, InvokeExecuteMethodRequest, InvokeWaitForMethodRequest,
    InvokeWorkerRpcRequest, PollWorkerTaskFrame,
};
use dexzd_request_validation::quote_go_string;
use tokio::sync::{Notify, watch};

use super::task_frames::{UNKNOWN_OUTCOME_DETAIL, disconnected_outcome};
use super::unsupported_types::{TaskKind, TaskTypeKey};

/// One ordered frame from the Worker, an assignment change, or the terminal dispatch outcome.
#[derive(Debug)]
pub enum DispatchEvent {
    /// The task was sent to this Worker, which may still reject it before any output.
    Assigned {
        /// Assigned Worker process ID.
        app_worker_id: String,
    },
    /// The assigned Worker rejected the task or disconnected before any output; matching
    /// continues with another Worker.
    Unassigned,
    /// A non-final heartbeat or stream write from the assigned Worker.
    Output(PollWorkerTaskFrame),
    /// The unique final outcome of the dispatch.
    Completed(DispatchOutcome),
}

/// The terminal result of one dispatch.
#[derive(Debug)]
pub enum DispatchOutcome {
    /// A final WaitFor, Execute, or RPC result and the Worker that served it.
    WorkerResult {
        /// Final Worker frame.
        frame: PollWorkerTaskFrame,
        /// Serving Worker process ID.
        app_worker_id: String,
    },
    /// A Worker error response and the Worker that returned it.
    WorkerError {
        /// Final Worker error frame.
        frame: PollWorkerTaskFrame,
        /// Serving Worker process ID.
        app_worker_id: String,
    },
    /// A matching failure with the same reason values as DispatchTaskErrorReason.
    DispatchError {
        /// Matching failure reason.
        reason: DispatchTaskErrorReason,
        /// Human-readable diagnostic.
        detail: String,
    },
    /// The caller cancelled this dispatch.
    Cancelled,
    /// The method deadline elapsed before a final Worker frame.
    DeadlineExceeded,
    /// The matching owner shut down while waiting for a Worker, or its node lease is no longer
    /// valid.
    ServerClosing,
    /// The caller hand-out deadline passed before any Worker received the task.
    CallerDeadlineExceeded,
    /// Every caller left before any Worker received the task.
    CallersLeft,
}

/// The unmodified Worker request carried by a pull task.
#[derive(Debug, Clone)]
pub enum DispatchTaskPayload {
    /// Runs a Step's WaitFor method.
    WaitFor(InvokeWaitForMethodRequest),
    /// Runs a Step's Execute method.
    Execute(InvokeExecuteMethodRequest),
    /// Invokes a Worker RPC.
    Rpc(InvokeWorkerRpcRequest),
}

/// Inputs for one server-generated pull task.
#[derive(Debug, Clone)]
pub struct DispatchRequest {
    /// Tenant containing the Flow and its Worker queues; use zero for the default tenant.
    pub tenant_id: u64,
    /// Flow instance ID used for same-Flow affinity.
    pub flow_id: String,
    /// Flow type queue used after an optional sticky Worker search.
    pub flow_type: String,
    /// Task queue of the Flow; empty for the default task queue. Only its Workers are searched.
    pub task_queue: String,
    /// Worker process ID preferred while the sticky wait lasts.
    pub sticky_app_worker_id: Option<String>,
    /// Worker request sent without modifying its application payload.
    pub payload: DispatchTaskPayload,
    /// Method deadline, including Worker processing time.
    pub deadline: SystemTime,
    /// Override for the 5-second sticky wait; zero skips the sticky search.
    pub sticky_wait: Option<Duration>,
    /// Override for the 10-second total Worker search.
    pub dispatch_wait: Option<Duration>,
    /// Partition of the Flow; removing the partition ends the search while it waits.
    pub partition: Option<PartitionId>,
    /// The caller's transport cutoff; no Worker receives the task from then on. `None` sets no bound.
    pub caller_hand_out_by: Option<Instant>,
    /// Closed once every caller left; no Worker receives the task after that.
    pub caller_gate: Option<DispatchCallerGate>,
}

impl DispatchRequest {
    /// Returns the outcome of an RPC search that ended after a Worker took the task and was
    /// lost before any output, or `None` when the usual no-Worker result applies.
    ///
    /// Step dispatches keep the usual result; their attempts record it.
    pub(super) fn lost_worker_outcome(&self, has_unknown_outcome: bool) -> Option<DispatchOutcome> {
        let is_rpc = matches!(self.payload, DispatchTaskPayload::Rpc(_));
        (is_rpc && has_unknown_outcome).then(|| disconnected_outcome(UNKNOWN_OUTCOME_DETAIL))
    }

    /// Returns the outcome for a search its callers abandoned, or `None` while a caller waits.
    ///
    /// `has_unknown_outcome` reports that an earlier attempt's Worker took the task and was lost
    /// before any output; the result then names a disconnect, whose outcome is unknown.
    pub(super) fn abandoned_outcome(&self, has_unknown_outcome: bool) -> Option<DispatchOutcome> {
        let is_gate_closed = self
            .caller_gate
            .as_ref()
            .is_some_and(DispatchCallerGate::is_closed);
        self.departure_outcome(is_gate_closed, has_unknown_outcome)
    }

    /// Admits one hand-out: returns guards to hold until the task frame is enqueued, or the
    /// outcome when the dispatch was cancelled, its callers left, or the hand-out deadline passed.
    ///
    /// Holding the guards orders the enqueue against [`DispatchHandle::cancel`] and
    /// [`DispatchCallerGate::close`].
    ///
    /// [`DispatchHandle::cancel`]: super::DispatchHandle::cancel
    pub(super) fn admit_hand_out<'a>(
        &'a self,
        cancel: &'a watch::Receiver<bool>,
        has_unknown_outcome: bool,
    ) -> Result<HandOutGuards<'a>, Box<DispatchOutcome>> {
        let is_cancelled = cancel.borrow();
        if *is_cancelled {
            return Err(Box::new(DispatchOutcome::Cancelled));
        }
        let mut open_gate = self
            .caller_gate
            .as_ref()
            .map(DispatchCallerGate::lock_state);
        let is_gate_closed = open_gate.as_ref().is_some_and(|state| state.is_closed);
        if let Some(outcome) = self.departure_outcome(is_gate_closed, has_unknown_outcome) {
            return Err(Box::new(outcome));
        }
        if let Some(state) = open_gate.as_mut() {
            state.has_handed_out = true;
        }
        Ok(HandOutGuards {
            _is_cancelled: is_cancelled,
            _open_gate: open_gate,
        })
    }

    fn departure_outcome(
        &self,
        is_gate_closed: bool,
        has_unknown_outcome: bool,
    ) -> Option<DispatchOutcome> {
        let is_past_hand_out = self
            .caller_hand_out_by
            .is_some_and(|hand_out_by| Instant::now() >= hand_out_by);
        if !is_gate_closed && !is_past_hand_out {
            return None;
        }
        if has_unknown_outcome {
            return Some(disconnected_outcome(UNKNOWN_OUTCOME_DETAIL));
        }
        Some(if is_gate_closed {
            DispatchOutcome::CallersLeft
        } else {
            DispatchOutcome::CallerDeadlineExceeded
        })
    }

    /// Completes when the hand-out deadline passes or every caller leaves; never without either.
    pub(super) async fn abandoned(&self) {
        let caller_deadline = async {
            match self.caller_hand_out_by {
                Some(hand_out_by) => {
                    tokio::time::sleep_until(tokio::time::Instant::from_std(hand_out_by)).await;
                }
                None => std::future::pending().await,
            }
        };
        let callers_left = async {
            match &self.caller_gate {
                Some(gate) => gate.wait_until_closed().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            () = caller_deadline => {},
            () = callers_left => {},
        }
    }

    /// Returns the task type the payload runs, as the unsupported type cache names it.
    pub(super) fn task_type(&self) -> TaskTypeKey {
        let (kind, name) = match &self.payload {
            DispatchTaskPayload::WaitFor(value) => (TaskKind::Step, &value.step_type),
            DispatchTaskPayload::Execute(value) => (TaskKind::Step, &value.step_type),
            DispatchTaskPayload::Rpc(value) => (TaskKind::Rpc, &value.rpc_name),
        };
        TaskTypeKey {
            tenant_id: self.tenant_id,
            task_queue: self.task_queue.clone(),
            flow_type: self.flow_type.clone(),
            kind,
            name: name.clone(),
        }
    }

    pub(super) fn unknown_name_detail(&self) -> String {
        match &self.payload {
            DispatchTaskPayload::WaitFor(value) => format!(
                "no pull Worker registered Step {} for Flow type {}",
                quote_go_string(&value.step_type),
                quote_go_string(&value.flow_type)
            ),
            DispatchTaskPayload::Execute(value) => format!(
                "no pull Worker registered Step {} for Flow type {}",
                quote_go_string(&value.step_type),
                quote_go_string(&value.flow_type)
            ),
            DispatchTaskPayload::Rpc(value) => format!(
                "no pull Worker registered RPC {} for Flow type {}",
                quote_go_string(&value.rpc_name),
                quote_go_string(&value.flow_type)
            ),
        }
    }
}

/// Closes once every caller of a dispatch left; no Worker receives the task after it closes.
///
/// The owner of the callers closes it, for example when its last caller leaves. Matching holds
/// its lock while it enqueues a task frame, so a close either comes first and stops the
/// hand-out, or waits until the frame is enqueued.
#[derive(Clone, Default)]
pub struct DispatchCallerGate {
    inner: Arc<DispatchCallerGateInner>,
}

#[derive(Default)]
struct DispatchCallerGateInner {
    state: Mutex<CallerGateState>,
    closed: Notify,
    /// Closes the gate as its lock is taken for this many more times; zero never does.
    #[cfg(test)]
    closing_lock_countdown_for_test: std::sync::atomic::AtomicUsize,
}

#[derive(Default)]
pub(super) struct CallerGateState {
    pub(super) is_closed: bool,
    /// Set as a Worker is handed the task, before the enqueue; it never clears.
    pub(super) has_handed_out: bool,
}

impl DispatchCallerGate {
    /// Creates an open gate.
    pub fn new() -> Self {
        Self::default()
    }

    /// Closes the gate; once this returns, matching hands the task to no Worker.
    pub fn close(&self) {
        self.lock_state().is_closed = true;
        self.inner.closed.notify_waiters();
    }

    /// Returns whether the gate is closed.
    pub fn is_closed(&self) -> bool {
        self.lock_state().is_closed
    }

    /// Returns whether a Worker may have received the task through this gate.
    ///
    /// Returns `false` only when no Worker received it. A `true` may follow an enqueue whose
    /// frame never reached the Worker.
    pub fn has_handed_out(&self) -> bool {
        self.lock_state().has_handed_out
    }

    /// Records that a Worker received the task; matching does this itself as it hands it out.
    ///
    /// Stand-ins for Worker dispatch, such as test fakes, call it when they act as a hand-out.
    pub fn record_hand_out(&self) {
        self.lock_state().has_handed_out = true;
    }

    /// Completes once the gate is closed.
    pub async fn wait_until_closed(&self) {
        loop {
            let closed = self.inner.closed.notified();
            tokio::pin!(closed);
            // Registers before the check, so a close in between still wakes this wait.
            closed.as_mut().enable();
            if self.is_closed() {
                return;
            }
            closed.await;
        }
    }

    pub(super) fn lock_state(&self) -> MutexGuard<'_, CallerGateState> {
        #[cfg_attr(
            not(test),
            expect(unused_mut, reason = "only tests close the gate here")
        )]
        let mut state = self
            .inner
            .state
            .lock()
            .expect("dispatch caller gate lock poisoned");
        #[cfg(test)]
        self.count_down_closing_lock_for_test(&mut state);
        state
    }

    /// Makes the `lock_count`-th lock from now close the gate, as a racing last caller would.
    #[cfg(test)]
    pub(super) fn close_on_lock_for_test(&self, lock_count: usize) {
        self.inner
            .closing_lock_countdown_for_test
            .store(lock_count, std::sync::atomic::Ordering::SeqCst);
    }

    #[cfg(test)]
    fn count_down_closing_lock_for_test(&self, state: &mut CallerGateState) {
        use std::sync::atomic::Ordering;
        let countdown = &self.inner.closing_lock_countdown_for_test;
        let remaining = countdown.load(Ordering::SeqCst);
        if remaining == 0 {
            return;
        }
        countdown.store(remaining - 1, Ordering::SeqCst);
        if remaining == 1 {
            state.is_closed = true;
        }
    }
}

impl fmt::Debug for DispatchCallerGate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DispatchCallerGate")
            .finish_non_exhaustive()
    }
}

impl PartialEq for DispatchCallerGate {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }
}

/// Locks that keep a cancel or a caller-gate close from passing a hand-out in progress.
pub(super) struct HandOutGuards<'a> {
    _is_cancelled: watch::Ref<'a, bool>,
    _open_gate: Option<MutexGuard<'a, CallerGateState>>,
}
