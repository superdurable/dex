// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Node-owned RPC calls shared by concurrent request IDs.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use dexzd_keyspace::RunId;
use dexzd_protocol::dex::{ErrorSubStatus, InvokeRpcResponse};
use dexzd_worker_dispatch::DispatchCallerGate;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;
use tokio_util::task::TaskTracker;
use tokio_util::task::task_tracker::TaskTrackerToken;

use crate::flow_coordination::{FlowAddress, FlowCoordinationError, grpc_code};

type RpcResult = Result<InvokeRpcResponse, FlowCoordinationError>;
type RpcRequestKey = (FlowAddress, RunId, String);
pub(crate) type RpcResultReceiver = watch::Receiver<Option<RpcResult>>;

pub(crate) struct RpcRequestTable {
    requests: Mutex<BTreeMap<RpcRequestKey, PendingRpcRequest>>,
    maximum_requests: usize,
    tasks: TaskTracker,
    pub(crate) draining: CancellationToken,
    pub(crate) stopped: CancellationToken,
}

struct PendingRpcRequest {
    // A sender, not a receiver, so the table never counts as a caller; `caller_count` counts them.
    result: watch::Sender<Option<RpcResult>>,
    caller_count: usize,
    /// Closed, under the table lock, when `caller_count` reaches zero; it never reopens.
    caller_gate: DispatchCallerGate,
    may_have_reached_worker: Arc<AtomicBool>,
}

pub(crate) struct RpcRequestGuard {
    table: Arc<RpcRequestTable>,
    key: RpcRequestKey,
    sender: Option<watch::Sender<Option<RpcResult>>>,
    caller_gate: DispatchCallerGate,
    /// Set as Worker dispatch starts; cleared only when dispatch refused before any hand-out.
    may_have_reached_worker: Arc<AtomicBool>,
    _task: TaskTrackerToken,
}

/// How a caller of a shared call was admitted.
pub(crate) enum RpcRequestAdmission {
    /// The caller waits for the call; `guard` is present when this caller started it.
    Waiting {
        caller: RpcCaller,
        guard: Option<RpcRequestGuard>,
    },
    /// Every caller of the same-ID call left, so it ends without new callers.
    PreviousCallLeaving(LeavingRpcCall),
}

/// A shared call that every caller left; a same-ID caller waits for it to end.
pub(crate) struct LeavingRpcCall {
    result: RpcResultReceiver,
    may_have_reached_worker: Arc<AtomicBool>,
}

/// One caller waiting for a shared call; dropping the last one closes the call's caller gate.
pub(crate) struct RpcCaller {
    table: Arc<RpcRequestTable>,
    key: RpcRequestKey,
    caller_gate: DispatchCallerGate,
    result: RpcResultReceiver,
}

impl RpcRequestTable {
    pub(crate) fn new(maximum_requests: usize) -> Self {
        Self {
            requests: Mutex::new(BTreeMap::new()),
            maximum_requests,
            tasks: TaskTracker::new(),
            draining: CancellationToken::new(),
            stopped: CancellationToken::new(),
        }
    }

    pub(crate) fn join_or_insert(
        self: &Arc<Self>,
        flow: &FlowAddress,
        run_id: RunId,
        request_id: &str,
    ) -> Result<RpcRequestAdmission, FlowCoordinationError> {
        let mut requests = self
            .requests
            .lock()
            .expect("RPC request table lock is not poisoned");
        let key = (flow.clone(), run_id, request_id.to_owned());
        // A repeated request ID joins the in-flight call whatever its content.
        if let Some(pending) = requests.get_mut(&key) {
            if pending.caller_count == 0 {
                return Ok(RpcRequestAdmission::PreviousCallLeaving(LeavingRpcCall {
                    result: pending.result.subscribe(),
                    may_have_reached_worker: Arc::clone(&pending.may_have_reached_worker),
                }));
            }
            pending.caller_count += 1;
            let caller = RpcCaller {
                table: Arc::clone(self),
                key,
                caller_gate: pending.caller_gate.clone(),
                result: pending.result.subscribe(),
            };
            return Ok(RpcRequestAdmission::Waiting {
                caller,
                guard: None,
            });
        }
        if self.tasks.is_closed() {
            return Err(FlowCoordinationError::NodeStopping {
                detail: "node is draining RPC tasks".to_owned(),
            });
        }
        if requests.len() >= self.maximum_requests {
            return Err(FlowCoordinationError::rejected(
                grpc_code::RESOURCE_EXHAUSTED,
                ErrorSubStatus::Uncategorized,
                format!(
                    "node reached its {} in-flight RPC request limit",
                    self.maximum_requests
                ),
            ));
        }
        let (sender, receiver) = watch::channel(None);
        let caller_gate = DispatchCallerGate::new();
        let may_have_reached_worker = Arc::new(AtomicBool::new(false));
        requests.insert(
            key.clone(),
            PendingRpcRequest {
                result: sender.clone(),
                caller_count: 1,
                caller_gate: caller_gate.clone(),
                may_have_reached_worker: Arc::clone(&may_have_reached_worker),
            },
        );
        let caller = RpcCaller {
            table: Arc::clone(self),
            key: key.clone(),
            caller_gate: caller_gate.clone(),
            result: receiver,
        };
        // Reserve task ownership under the admission lock so shutdown cannot miss a not-yet-spawned task.
        let guard = RpcRequestGuard {
            table: Arc::clone(self),
            key,
            sender: Some(sender),
            caller_gate,
            may_have_reached_worker,
            _task: self.tasks.token(),
        };
        Ok(RpcRequestAdmission::Waiting {
            caller,
            guard: Some(guard),
        })
    }

    pub(crate) fn close(&self) {
        let _requests = self
            .requests
            .lock()
            .expect("RPC request table lock is not poisoned");
        self.tasks.close();
        self.draining.cancel();
    }

    pub(crate) fn stop(&self) {
        self.close();
        self.stopped.cancel();
    }

    pub(crate) async fn wait(&self) {
        self.tasks.wait().await;
    }

    fn lock_requests(
        &self,
    ) -> std::sync::MutexGuard<'_, BTreeMap<RpcRequestKey, PendingRpcRequest>> {
        self.requests
            .lock()
            .expect("RPC request table lock is not poisoned")
    }
}

impl RpcRequestGuard {
    pub(crate) fn finish(mut self, result: RpcResult) {
        self.resolve(result);
    }

    /// Completes once no caller waits for the result.
    ///
    /// The call stays in the table until it finishes. A same-ID caller arriving after the last
    /// one left waits for it to leave the table, then starts a new call.
    pub(crate) async fn all_callers_left(&self) {
        self.caller_gate.wait_until_closed().await;
    }

    /// Returns whether a caller waits for the result; the gate closes under the table lock.
    pub(crate) fn has_callers(&self) -> bool {
        !self.caller_gate.is_closed()
    }

    /// Returns the gate that Worker dispatch checks while it hands the call to a Worker.
    pub(crate) fn dispatch_caller_gate(&self) -> DispatchCallerGate {
        self.caller_gate.clone()
    }

    /// Records, before the RPC goes to Worker dispatch, that a Worker may run it.
    pub(crate) fn record_worker_dispatch_started(&self) {
        self.may_have_reached_worker.store(true, Ordering::SeqCst);
    }

    /// Records that Worker dispatch refused the RPC before any Worker received it.
    pub(crate) fn record_worker_dispatch_refused(&self) {
        self.may_have_reached_worker.store(false, Ordering::SeqCst);
    }

    fn resolve(&mut self, result: RpcResult) {
        if let Some(sender) = self.sender.take() {
            let mut requests = self.table.lock_requests();
            sender.send_replace(Some(result));
            requests.remove(&self.key);
        }
    }
}

impl Drop for RpcRequestGuard {
    fn drop(&mut self) {
        self.resolve(Err(FlowCoordinationError::Internal {
            detail: "RPC task ended without a result".to_owned(),
        }));
    }
}

impl RpcCaller {
    /// Waits for the call's result.
    ///
    /// Returns the shared result, or `NodeStopping` when the call ended without one.
    pub(crate) async fn wait_for_result(&mut self) -> RpcResult {
        self.result
            .wait_for(Option::is_some)
            .await
            .map_err(|_| FlowCoordinationError::NodeStopping {
                detail: "RPC task ended without a result".to_owned(),
            })?
            .as_ref()
            .expect("wait_for observed a result")
            .clone()
    }
}

impl LeavingRpcCall {
    /// Waits for the call to leave the table.
    ///
    /// Returns the call's result when a Worker may have received it, so the RPC never runs
    /// twice; returns `None` when no Worker received it and the caller may start it anew.
    pub(crate) async fn wait_until_left(mut self) -> Option<RpcResult> {
        // A dropped sender also means the call left the table.
        let result = match self.result.wait_for(Option::is_some).await {
            Ok(result) => result.clone(),
            Err(_) => None,
        };
        if !self.may_have_reached_worker.load(Ordering::SeqCst) {
            return None;
        }
        Some(result.unwrap_or_else(|| {
            Err(FlowCoordinationError::NodeStopping {
                detail: "RPC task ended without a result".to_owned(),
            })
        }))
    }
}

impl Drop for RpcCaller {
    fn drop(&mut self) {
        let mut requests = self.table.lock_requests();
        // A finished call may have left the table, and a new one may hold the same key.
        let Some(pending) = requests
            .get_mut(&self.key)
            .filter(|pending| pending.caller_gate == self.caller_gate)
        else {
            return;
        };
        pending.caller_count -= 1;
        if pending.caller_count == 0 {
            pending.caller_gate.close();
        }
    }
}
