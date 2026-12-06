// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::{Arc, MutexGuard};
use std::time::{Duration, SystemTime};

use dexzd_keyspace::PartitionId;
use dexzd_protocol::dex::{
    DispatchTaskErrorReason, InvokeExecuteMethodRequest, InvokeWaitForMethodRequest,
    InvokeWorkerRpcRequest, PollWorkerTaskFrame,
};
use dexzd_request_validation::quote_go_string;
use tokio::sync::watch;
use tokio::time::Instant;

use super::unsupported_types::{TaskKind, TaskTypeKey};
use super::worker_streams::HandOutAdmission;
use crate::dispatch_caller_gate::CallerGateState;
use crate::{DispatchCallerGate, DispatchHandOutRecord};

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
    /// Shared with the Worker stream that builds the task frame, so waiting holds no copy.
    pub payload: Arc<DispatchTaskPayload>,
    /// Method deadline, including Worker processing time.
    pub deadline: SystemTime,
    /// Override for the 5-second sticky wait; zero skips the sticky search.
    pub sticky_wait: Option<Duration>,
    /// Override for the 10-second total Worker search.
    pub dispatch_wait: Option<Duration>,
    /// Partition of the Flow; removing the partition ends the search while it waits.
    pub partition: Option<PartitionId>,
    /// The caller's transport cutoff, on the Tokio clock; no task frame is enqueued from then on.
    pub caller_hand_out_by: Option<Instant>,
    /// Closed once every caller left; no Worker receives the task after that.
    pub caller_gate: Option<DispatchCallerGate>,
    /// The caller's copy of the hand-out record; `None` gives the dispatch a record of its own.
    pub hand_out_record: Option<DispatchHandOutRecord>,
}

impl DispatchRequest {
    /// Returns the outcome for a search its callers abandoned, or `None` while a caller waits.
    pub(super) fn abandoned_outcome(&self) -> Option<DispatchOutcome> {
        let is_gate_closed = self
            .caller_gate
            .as_ref()
            .is_some_and(DispatchCallerGate::is_closed);
        self.departure_outcome(is_gate_closed)
    }

    /// Admits one hand-out: returns guards to hold until the task frame is enqueued, or the
    /// outcome when the dispatch was cancelled, its callers left, or the hand-out deadline passed.
    ///
    /// The guards order the enqueue against [`DispatchHandle::cancel`] and [`DispatchCallerGate::close`].
    ///
    /// [`DispatchHandle::cancel`]: super::DispatchHandle::cancel
    pub(super) fn admit_hand_out<'a>(
        &'a self,
        cancel: &'a watch::Receiver<bool>,
        hand_outs: &'a DispatchHandOutRecord,
    ) -> Result<HandOutGuards<'a>, Box<DispatchOutcome>> {
        let is_cancelled = cancel.borrow();
        if *is_cancelled {
            return Err(Box::new(DispatchOutcome::Cancelled));
        }
        let open_gate = self
            .caller_gate
            .as_ref()
            .map(DispatchCallerGate::lock_state);
        let is_gate_closed = open_gate.as_ref().is_some_and(|state| state.is_closed);
        if let Some(outcome) = self.departure_outcome(is_gate_closed) {
            return Err(Box::new(outcome));
        }
        Ok(HandOutGuards {
            _is_cancelled: is_cancelled,
            _open_gate: open_gate,
            hand_outs,
        })
    }

    fn departure_outcome(&self, is_gate_closed: bool) -> Option<DispatchOutcome> {
        let is_past_hand_out = self
            .caller_hand_out_by
            .is_some_and(|hand_out_by| Instant::now() >= hand_out_by);
        if is_gate_closed {
            Some(DispatchOutcome::CallersLeft)
        } else {
            is_past_hand_out.then_some(DispatchOutcome::CallerDeadlineExceeded)
        }
    }

    /// Completes when the hand-out deadline passes or every caller leaves; never without either.
    pub(super) async fn abandoned(&self) {
        let caller_deadline = async {
            match self.caller_hand_out_by {
                Some(hand_out_by) => tokio::time::sleep_until(hand_out_by).await,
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
        let (kind, name) = match &*self.payload {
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
        match &*self.payload {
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

/// Locks that keep a cancel or a caller-gate close from passing a hand-out in progress.
pub(super) struct HandOutGuards<'a> {
    _is_cancelled: watch::Ref<'a, bool>,
    _open_gate: Option<MutexGuard<'a, CallerGateState>>,
    hand_outs: &'a DispatchHandOutRecord,
}

impl HandOutAdmission for HandOutGuards<'_> {
    fn record_enqueued(&mut self) {
        self.hand_outs.record_hand_out();
    }
}
