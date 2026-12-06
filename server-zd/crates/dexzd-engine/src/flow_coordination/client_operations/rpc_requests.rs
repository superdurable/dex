// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Node-owned RPC calls shared by concurrent request IDs.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use dexzd_keyspace::RunId;
use dexzd_protocol::dex::{ErrorSubStatus, InvokeRpcResponse};
use dexzd_worker_dispatch::{DispatchCallerPresence, DispatchCallers};
use futures::future::BoxFuture;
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
    // A sender, not a receiver, so the receiver count is the number of waiting callers.
    result: watch::Sender<Option<RpcResult>>,
}

pub(crate) struct RpcRequestGuard {
    table: Arc<RpcRequestTable>,
    key: RpcRequestKey,
    sender: Option<watch::Sender<Option<RpcResult>>>,
    _task: TaskTrackerToken,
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
    ) -> Result<(RpcResultReceiver, Option<RpcRequestGuard>), FlowCoordinationError> {
        let mut requests = self
            .requests
            .lock()
            .expect("RPC request table lock is not poisoned");
        let key = (flow.clone(), run_id, request_id.to_owned());
        // A repeated request ID joins the in-flight call whatever its content.
        if let Some(pending) = requests.get(&key) {
            return Ok((pending.result.subscribe(), None));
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
        requests.insert(
            key.clone(),
            PendingRpcRequest {
                result: sender.clone(),
            },
        );
        // Reserve task ownership under the admission lock so shutdown cannot miss a not-yet-spawned task.
        let guard = RpcRequestGuard {
            table: Arc::clone(self),
            key,
            sender: Some(sender),
            _task: self.tasks.token(),
        };
        Ok((receiver, Some(guard)))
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
}

impl RpcRequestGuard {
    pub(crate) fn finish(mut self, result: RpcResult) {
        self.resolve(result);
    }

    /// Completes once no caller waits for the result.
    ///
    /// The call stays in the table until it finishes, so a same-ID caller joins it meanwhile.
    pub(crate) async fn all_callers_left(&self) {
        self.caller_presence().wait_until_all_callers_left().await;
    }

    /// Returns whether a caller waits for the result; ordered against joins by the table lock.
    pub(crate) fn has_callers(&self) -> bool {
        self.caller_presence().has_callers()
    }

    /// Returns the callers of this call, for Worker dispatch to check right before a hand-out.
    pub(crate) fn dispatch_callers(&self) -> DispatchCallers {
        DispatchCallers::new(Arc::new(self.caller_presence()))
    }

    fn caller_presence(&self) -> RpcCallerPresence {
        RpcCallerPresence {
            table: Arc::clone(&self.table),
            result: self
                .sender
                .clone()
                .expect("an unfinished call owns its result sender"),
        }
    }

    fn resolve(&mut self, result: RpcResult) {
        if let Some(sender) = self.sender.take() {
            let mut requests = self
                .table
                .requests
                .lock()
                .expect("RPC request table lock is not poisoned");
            sender.send_replace(Some(result));
            requests.remove(&self.key);
        }
    }
}

/// Whether a caller still waits for one shared call.
struct RpcCallerPresence {
    table: Arc<RpcRequestTable>,
    // Only counts the callers' receivers; the guard alone publishes the result.
    result: watch::Sender<Option<RpcResult>>,
}

impl RpcCallerPresence {
    async fn wait_until_all_callers_left(&self) {
        loop {
            self.result.closed().await;
            // A joiner may subscribe between the wake-up and this check.
            if !self.has_callers() {
                return;
            }
        }
    }

    fn has_callers(&self) -> bool {
        let _requests = self
            .table
            .requests
            .lock()
            .expect("RPC request table lock is not poisoned");
        self.result.receiver_count() > 0
    }
}

impl DispatchCallerPresence for RpcCallerPresence {
    fn has_waiting_caller(&self) -> bool {
        self.has_callers()
    }

    fn all_callers_left(&self) -> BoxFuture<'_, ()> {
        Box::pin(self.wait_until_all_callers_left())
    }
}

impl Drop for RpcRequestGuard {
    fn drop(&mut self) {
        self.resolve(Err(FlowCoordinationError::Internal {
            detail: "RPC task ended without a result".to_owned(),
        }));
    }
}
