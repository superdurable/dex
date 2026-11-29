// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! In-memory RPC locks and the lock checks for pending invocations (plan 8.3).

use std::collections::{BTreeMap, VecDeque};

use crate::flow_coordination::client_operations::rpc_requests::RpcRequestGuard;
use crate::flow_coordination::read_operations::state_rows::decode_row;
use crate::flow_coordination::registry::{FlowCoordinatorLease, ProposalScope};
use crate::flow_coordination::{FlowCoordinatorRegistry, grpc_code};
use dexzd_keyspace::row_keys::run_singleton_key;
use dexzd_protocol::dex::{ErrorSubStatus, FlowStatus};
use dexzd_protocol::dexzd::v1::RunRecord;
use tokio::sync::watch;
use tokio::time::Instant;

use dexzd_apply::FlowStateReader;
use dexzd_keyspace::{ColumnFamily, FlowHash, RunId, RunTable, run_key};
use dexzd_protocol::dexzd::v1::{LockRecord, StepInvocationKey};
use prost::Message;

use crate::flow_coordination::FlowCoordinationError;

/// Locks held by RPCs of the current epoch; never logged (plan 8.3).
#[derive(Debug, Default)]
pub(crate) struct RpcLockTable {
    runs: BTreeMap<RunId, RunRpcLocks>,
    next_ticket: u64,
    changed: watch::Sender<()>,
}

#[derive(Debug, Default)]
struct RunRpcLocks {
    keys: BTreeMap<String, RpcKeyQueue>,
    waiting_calls: usize,
}

#[derive(Debug, Default)]
struct RpcKeyQueue {
    is_held: bool,
    waiters: VecDeque<u64>,
}

impl RpcLockTable {
    pub(crate) fn is_empty(&self) -> bool {
        self.runs.is_empty()
    }

    fn key_queue(&self, run_id: RunId, key: &str) -> Option<&RpcKeyQueue> {
        self.runs.get(&run_id)?.keys.get(key)
    }

    pub(super) fn has_rpc_holder_or_waiter(&self, run_id: RunId, key: &str) -> bool {
        self.key_queue(run_id, key).is_some()
    }

    fn is_held(&self, run_id: RunId, key: &str) -> bool {
        self.key_queue(run_id, key)
            .is_some_and(|queue| queue.is_held)
    }

    fn first_waiter(&self, run_id: RunId, key: &str) -> Option<u64> {
        self.key_queue(run_id, key)?.waiters.front().copied()
    }

    fn enqueue(&mut self, run_id: RunId, keys: &[String]) -> Option<u64> {
        const MAX_WAITERS_PER_RUN: usize = 256;
        const MAX_WAITERS_PER_KEY: usize = 64;
        let run = self.runs.entry(run_id).or_default();
        if run.waiting_calls >= MAX_WAITERS_PER_RUN
            || keys.iter().any(|key| {
                run.keys
                    .get(key)
                    .is_some_and(|queue| queue.waiters.len() >= MAX_WAITERS_PER_KEY)
            })
        {
            return None;
        }
        self.next_ticket += 1;
        run.waiting_calls += 1;
        for key in keys {
            run.keys
                .entry(key.clone())
                .or_default()
                .waiters
                .push_back(self.next_ticket);
        }
        Some(self.next_ticket)
    }

    fn acquire(&mut self, run_id: RunId, keys: &[String], ticket: Option<u64>) {
        let run = self.runs.entry(run_id).or_default();
        for key in keys {
            let queue = run.keys.entry(key.clone()).or_default();
            if let Some(ticket) = ticket {
                assert_eq!(
                    queue.waiters.pop_front(),
                    Some(ticket),
                    "RPC is first on every key"
                );
            }
            assert!(!queue.is_held, "RPC lock {key} was already held");
            queue.is_held = true;
        }
        if ticket.is_some() {
            run.waiting_calls -= 1;
        }
    }

    fn release(&mut self, run_id: RunId, keys: &[String], ticket: Option<u64>) {
        let run = self
            .runs
            .get_mut(&run_id)
            .expect("RPC lock guard owns its run entry");
        for key in keys {
            let queue = run
                .keys
                .get_mut(key)
                .expect("RPC lock guard owns its key entry");
            if let Some(ticket) = ticket {
                queue.waiters.retain(|waiting| *waiting != ticket);
            } else {
                queue.is_held = false;
            }
            if !queue.is_held && queue.waiters.is_empty() {
                run.keys.remove(key);
            }
        }
        if ticket.is_some() {
            run.waiting_calls -= 1;
        }
        if run.keys.is_empty() {
            self.runs.remove(&run_id);
        }
        self.wake_waiters();
    }

    pub(crate) fn wake_waiters(&self) {
        if self.changed.receiver_count() > 0 {
            self.changed.send_replace(());
        }
    }
}

/// RPC locks held for one RPC; released on drop.
///
/// A waiting guard holds queue places instead.
pub(crate) struct RpcLockGuard {
    lease: FlowCoordinatorLease,
    claim: RpcLockClaim,
}

struct RpcLockClaim {
    run_id: RunId,
    keys: Vec<String>,
    position: RpcLockPosition,
    has_waited: bool,
}

#[derive(Clone, Copy)]
enum RpcLockPosition {
    New,
    Waiting(u64),
    Holding,
}

impl FlowCoordinatorRegistry {
    /// Takes RPC locks, or fails with `ABORTED` when an RPC or a Step holds a key past `deadline`.
    ///
    /// `deadline` and `callers` bound only a contended wait; a free lock is taken at once.
    pub(crate) async fn acquire_rpc_locks(
        &self,
        lease: FlowCoordinatorLease,
        run_id: RunId,
        keys: Vec<String>,
        deadline: Instant,
        callers: Option<&RpcRequestGuard>,
    ) -> Result<RpcLockGuard, FlowCoordinationError> {
        let mut guard = RpcLockGuard {
            lease,
            claim: RpcLockClaim {
                run_id,
                keys,
                position: RpcLockPosition::New,
                has_waited: false,
            },
        };
        let draining = &self.inner.rpc_requests.draining;
        let flow_id = &guard.lease.coordinator().address.flow_id;
        let mut previous_conflict = None;
        loop {
            let attempt = self.inspect_flow(&guard.lease, |scope| {
                guard
                    .claim
                    .try_acquire(scope, flow_id, deadline, previous_conflict.take(), callers)
            })?;
            let Some((mut changed, conflict)) = attempt else {
                return Ok(guard);
            };
            let callers_left = async {
                match callers {
                    Some(callers) => callers.all_callers_left().await,
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                biased;
                () = draining.cancelled() => return Err(FlowCoordinationError::NodeStopping {
                    detail: "node stopped admitting waiting RPCs".to_owned(),
                }),
                // Frees the queue places of a call that no caller waits for; no Worker ran it.
                () = callers_left => return Err(conflict),
                () = tokio::time::sleep_until(deadline) => return Err(conflict),
                result = changed.changed() => result.expect("the lease owns the lock table"),
            }
            previous_conflict = Some(conflict);
        }
    }
}

impl RpcLockClaim {
    fn try_acquire(
        &mut self,
        scope: &mut ProposalScope<'_>,
        flow_id: &str,
        deadline: Instant,
        previous_conflict: Option<FlowCoordinationError>,
        callers: Option<&RpcRequestGuard>,
    ) -> Result<Option<(watch::Receiver<()>, FlowCoordinationError)>, FlowCoordinationError> {
        let ticket = match self.position {
            RpcLockPosition::Waiting(ticket) => Some(ticket),
            RpcLockPosition::New => None,
            RpcLockPosition::Holding => unreachable!("a granted call has already returned"),
        };
        let blocker = find_rpc_lock_blocker(
            scope.state,
            scope.rpc_locks,
            scope.context.flow_hash,
            self.run_id,
            &self.keys,
            ticket,
        )?;
        if let Some(conflict) = previous_conflict
            && Instant::now() >= deadline
        {
            return Err(conflict);
        }
        let Some((key, blocker)) = blocker else {
            // A waiter's grant rechecks callers, since the last one may leave after the wait's last poll.
            if self.has_waited && callers.is_some_and(|callers| !callers.has_callers()) {
                return Err(abandoned_rpc_conflict("every caller left"));
            }
            scope.rpc_locks.acquire(self.run_id, &self.keys, ticket);
            self.position = RpcLockPosition::Holding;
            return Ok(None);
        };
        require_open_run(scope, self.run_id, flow_id)?;
        let conflict = blocker.rpc_conflict(&key);
        if Instant::now() >= deadline {
            return Err(conflict);
        }
        if ticket.is_none() {
            let Some(ticket) = scope.rpc_locks.enqueue(self.run_id, &self.keys) else {
                return Err(lock_queue_full_conflict(&key));
            };
            self.position = RpcLockPosition::Waiting(ticket);
            self.has_waited = true;
        }
        Ok(Some((scope.rpc_locks.changed.subscribe(), conflict)))
    }
}

fn require_open_run(
    scope: &ProposalScope<'_>,
    run_id: RunId,
    flow_id: &str,
) -> Result<(), FlowCoordinationError> {
    let record: Option<RunRecord> = decode_row(
        scope.state,
        ColumnFamily::Flow,
        &run_singleton_key(scope.context.flow_hash, run_id, RunTable::RunRecord),
        "RunRecord",
    )?;
    let Some(record) = record.filter(|run| run.status == FlowStatus::Running as i32) else {
        return Err(FlowCoordinationError::flow_not_found(flow_id));
    };
    if record.pending_close.is_some() {
        return Err(FlowCoordinationError::terminal_cleanup_in_progress());
    }
    Ok(())
}

impl RpcLockGuard {
    /// Returns whether the RPC queued behind another holder before it got its locks.
    pub(crate) fn has_waited(&self) -> bool {
        self.claim.has_waited
    }
}

impl Drop for RpcLockGuard {
    fn drop(&mut self) {
        let ticket = match self.claim.position {
            RpcLockPosition::New => return,
            RpcLockPosition::Waiting(ticket) => Some(ticket),
            RpcLockPosition::Holding => None,
        };
        self.lease.coordinator().lock_state().rpc_locks.release(
            self.claim.run_id,
            &self.claim.keys,
            ticket,
        );
    }
}

/// Why a lock key is not available.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LockBlocker {
    /// An RPC holds the key.
    Rpc,
    /// A logical Step method holds the key (committed or speculative).
    Step,
    /// An earlier pending invocation waits for the key.
    EarlierWaiter,
    /// A waiting RPC is first in line for the key.
    QueuedRpc,
}

impl LockBlocker {
    fn rpc_conflict(&self, key: &str) -> FlowCoordinationError {
        let reason = match self {
            Self::Rpc => "is locked by another RPC",
            Self::QueuedRpc => "has an earlier waiting RPC",
            Self::Step | Self::EarlierWaiter => "is locked by a Step",
        };
        // The Go SDK maps ABORTED with WORKER_API_ERROR to RPCLockConflictError.
        FlowCoordinationError::rejected(
            grpc_code::ABORTED,
            ErrorSubStatus::WorkerApiError,
            format!("RPC lock conflict: attribute key {key} {reason}"),
        )
    }
}

/// Keeps the lock-conflict status so SDKs still return their lock conflict error.
fn lock_queue_full_conflict(key: &str) -> FlowCoordinationError {
    FlowCoordinationError::rejected(
        grpc_code::ABORTED,
        ErrorSubStatus::WorkerApiError,
        format!("RPC lock conflict: attribute key {key} is busy and the RPC lock queue is full"),
    )
}

/// Returns the lock conflict for a locked RPC stopped before any Worker ran it.
pub(crate) fn abandoned_rpc_conflict(reason: &str) -> FlowCoordinationError {
    FlowCoordinationError::rejected(
        grpc_code::ABORTED,
        ErrorSubStatus::WorkerApiError,
        format!("RPC lock conflict: {reason} before the RPC reached a Worker"),
    )
}

/// Returns a held key or an earlier RPC waiter; queued Step waiters never block RPCs (plan 8.3).
fn find_rpc_lock_blocker(
    state: &dyn FlowStateReader,
    rpc_locks: &RpcLockTable,
    flow_hash: FlowHash,
    run_id: RunId,
    lock_keys: &[String],
    ticket: Option<u64>,
) -> Result<Option<(String, LockBlocker)>, FlowCoordinationError> {
    for lock_key in lock_keys {
        if rpc_locks.is_held(run_id, lock_key) {
            return Ok(Some((lock_key.clone(), LockBlocker::Rpc)));
        }
        if rpc_locks
            .first_waiter(run_id, lock_key)
            .is_some_and(|first| Some(first) != ticket)
        {
            return Ok(Some((lock_key.clone(), LockBlocker::QueuedRpc)));
        }
        let record = read_lock_record(state, flow_hash, run_id, lock_key)?;
        if record.is_some_and(|record| has_holder(&record)) {
            return Ok(Some((lock_key.clone(), LockBlocker::Step)));
        }
    }
    Ok(None)
}

/// Returns a held key or an earlier waiter that blocks the invocation.
pub(crate) fn find_invocation_lock_blocker(
    state: &dyn FlowStateReader,
    rpc_locks: &RpcLockTable,
    flow_hash: FlowHash,
    run_id: RunId,
    invocation: &StepInvocationKey,
    lock_keys: &[String],
    pending_since_seq: u64,
) -> Result<Option<(String, LockBlocker)>, FlowCoordinationError> {
    for lock_key in lock_keys {
        if rpc_locks.is_held(run_id, lock_key) {
            return Ok(Some((lock_key.clone(), LockBlocker::Rpc)));
        }
        let record = read_lock_record(state, flow_hash, run_id, lock_key)?;
        // A retry already owns the lock and must be able to finish before a waiting RPC.
        if record.as_ref().and_then(|record| record.holder.as_ref()) == Some(invocation) {
            continue;
        }
        if rpc_locks.first_waiter(run_id, lock_key).is_some() {
            return Ok(Some((lock_key.clone(), LockBlocker::QueuedRpc)));
        }
        let Some(record) = record else {
            continue;
        };
        if has_holder(&record) {
            return Ok(Some((lock_key.clone(), LockBlocker::Step)));
        }
        // Apply starts only the first queued waiter, so queue position breaks sequence ties.
        let own_position = record
            .waiters
            .iter()
            .position(|waiter| waiter.invocation.as_ref() == Some(invocation));
        let has_earlier_waiter = match own_position {
            Some(position) => position > 0,
            None => record
                .waiters
                .iter()
                .any(|waiter| waiter.pending_since_seq < pending_since_seq),
        };
        if has_earlier_waiter {
            return Ok(Some((lock_key.clone(), LockBlocker::EarlierWaiter)));
        }
    }
    Ok(None)
}

pub(super) fn read_lock_record(
    state: &dyn FlowStateReader,
    flow_hash: FlowHash,
    run_id: RunId,
    lock_key: &str,
) -> Result<Option<LockRecord>, FlowCoordinationError> {
    let key = run_key(flow_hash, run_id, RunTable::LockTable, lock_key.as_bytes());
    let Some(bytes) = state.get(ColumnFamily::Flow, &key)? else {
        return Ok(None);
    };
    LockRecord::decode(bytes.as_slice())
        .map(Some)
        .map_err(|error| FlowCoordinationError::corrupt_row("lock", error))
}

fn has_holder(record: &LockRecord) -> bool {
    record
        .holder
        .as_ref()
        .is_some_and(|holder| !holder.step_execution_id.is_empty())
}
