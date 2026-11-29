// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::BTreeMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Mutex, RwLock, RwLockReadGuard};

use dexzd_cluster_metadata::{LeaseAuthorization, LeaseValidity};
use dexzd_keyspace::PartitionId;
use tokio::sync::{Notify, OwnedSemaphorePermit, watch};

use crate::commit::extension_record::{ExtensionCommitTicketSender, ExtensionCommitted};
use crate::flow_coordination::{CommitError, CommitTicketSender, CommittedCommand};

/// Why a node stopped serving.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NodeStopReason {
    /// Orderly shutdown was requested.
    Shutdown,
    /// The node lease was lost or expired; another process may own the log stream.
    LeaseLost {
        /// Lease status detail.
        detail: String,
    },
    /// A newer epoch wrote to this node's log stream.
    Fenced,
    /// The commit pipeline failed; uncommitted commands are lost and the node must recover.
    CommitPipelineFailed {
        /// Failure detail.
        detail: String,
    },
    /// The local store rejected a write; its state is no longer trusted.
    LocalStoreFailed {
        /// Store error.
        detail: String,
    },
}

impl fmt::Display for NodeStopReason {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Shutdown => formatter.write_str("shutdown requested"),
            Self::LeaseLost { detail } => write!(formatter, "node lease lost: {detail}"),
            Self::Fenced => formatter.write_str("log stream fenced by a newer epoch"),
            Self::CommitPipelineFailed { detail } => {
                write!(formatter, "commit pipeline failed: {detail}")
            }
            Self::LocalStoreFailed { detail } => write!(formatter, "local store failed: {detail}"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NodeState {
    Recovering,
    Serving,
    Stopped(NodeStopReason),
}

pub(crate) struct PendingCommand<Responder = CommitTicketSender> {
    pub(crate) responder: Responder,
    /// Releases the command's bytes from the unapplied budget when dropped.
    pub(crate) _admission: OwnedSemaphorePermit,
}

/// A submitted log record that waits for apply, by the kind of record.
pub(crate) enum PendingCommit {
    FlowCommand(PendingCommand),
    ExtensionRecord(PendingCommand<ExtensionCommitTicketSender>),
}

impl PendingCommit {
    /// Fails the submitter's ticket with `error`.
    pub(crate) fn fail(self, error: CommitError) {
        match self {
            Self::FlowCommand(command) => command.responder.resolve(Err(error)),
            Self::ExtensionRecord(record) => record.responder.resolve(Err(error)),
        }
    }
}

#[derive(Default)]
struct PendingCommands {
    by_command_id: BTreeMap<Vec<u8>, PendingCommit>,
    stop_reason: Option<NodeStopReason>,
}

/// Node serving state, halted partitions, and submitted commands that wait for apply.
pub(crate) struct CommitState {
    lifecycle: watch::Sender<NodeState>,
    pending: Mutex<PendingCommands>,
    /// Appliers hold it for reading while they write; `stop` holds it for writing.
    store_writes: RwLock<()>,
    /// Set before `stop` waits for the lock, or by a shutdown that drains publications.
    are_store_writes_closed: AtomicBool,
    /// Set first by `stop`; every later delivery to a sink or submitter is refused.
    is_publication_closed: AtomicBool,
    /// Written frames whose sinks and tickets are still being delivered.
    publications_in_flight: AtomicUsize,
    publications_drained: Notify,
    halted_partitions: Vec<AtomicBool>,
    /// The serving epoch's own lease acquisition; a later acquisition never revives it.
    lease_authorization: LeaseAuthorization,
    /// The application version a seal moves to, or 0; set once, it refuses every later record.
    ///
    /// Stored and read by `register` under the pending lock, so a record either registers first
    /// or is refused.
    sealing_application_version: AtomicU32,
    /// Store writes that `begin_store_write` refused after the stop.
    #[cfg(feature = "test-util")]
    refused_store_writes: std::sync::atomic::AtomicU64,
}

impl CommitState {
    pub(crate) fn new(partition_count: u32, lease_authorization: LeaseAuthorization) -> Self {
        let (lifecycle, _) = watch::channel(NodeState::Recovering);
        Self {
            lifecycle,
            pending: Mutex::new(PendingCommands::default()),
            store_writes: RwLock::new(()),
            are_store_writes_closed: AtomicBool::new(false),
            is_publication_closed: AtomicBool::new(false),
            publications_in_flight: AtomicUsize::new(0),
            publications_drained: Notify::new(),
            halted_partitions: (0..partition_count)
                .map(|_| AtomicBool::new(false))
                .collect(),
            lease_authorization,
            sealing_application_version: AtomicU32::new(0),
            #[cfg(feature = "test-util")]
            refused_store_writes: std::sync::atomic::AtomicU64::new(0),
        }
    }

    pub(crate) fn partition_count(&self) -> u32 {
        u32::try_from(self.halted_partitions.len()).expect("partition count fits u32")
    }

    pub(crate) fn start_serving(&self) -> bool {
        self.lifecycle.send_if_modified(|state| {
            if *state != NodeState::Recovering {
                return false;
            }
            *state = NodeState::Serving;
            true
        })
    }

    /// Stops the node once; later reasons are ignored. Fails every pending command.
    ///
    /// A lost lease or log first revokes this epoch's authorization. Then publication closes.
    ///
    /// It waits for in-progress store writes, so never call it while holding
    /// [`Self::begin_store_write`].
    ///
    /// It never waits for a sink or a ticket's waker.
    pub(crate) fn stop(&self, reason: NodeStopReason) {
        if matches!(
            reason,
            NodeStopReason::LeaseLost { .. } | NodeStopReason::Fenced
        ) {
            self.lease_authorization.revoke();
        }
        self.is_publication_closed.store(true, Ordering::SeqCst);
        self.are_store_writes_closed.store(true, Ordering::SeqCst);
        let is_first_stop = {
            let _store_writes = self
                .store_writes
                .write()
                .expect("store write lock is not poisoned");
            self.lifecycle.send_if_modified(|state| {
                if matches!(state, NodeState::Stopped(_)) {
                    return false;
                }
                *state = NodeState::Stopped(reason.clone());
                true
            })
        };
        if !is_first_stop {
            return;
        }
        if reason == NodeStopReason::Shutdown {
            tracing::info!("engine node stopping");
        } else {
            tracing::error!(reason = %reason, "engine node stopping after a fatal failure");
        }
        let drained = {
            let mut pending = self.lock_pending();
            pending.stop_reason = Some(reason.clone());
            std::mem::take(&mut pending.by_command_id)
        };
        for (_, pending) in drained {
            pending.fail(CommitError::NodeStopping {
                detail: reason.to_string(),
            });
        }
    }

    /// Admits one applier write to the local store, or returns `None` once the node stopped.
    ///
    /// A failed ticket must never be followed by a write, so `stop` waits for admitted writes.
    pub(crate) fn begin_store_write(&self) -> Option<StoreWriteAdmission<'_>> {
        let store_write = self
            .store_writes
            .read()
            .expect("store write lock is not poisoned");
        let is_admitted = !self.are_store_writes_closed.load(Ordering::SeqCst);
        #[cfg(feature = "test-util")]
        if !is_admitted {
            self.refused_store_writes.fetch_add(1, Ordering::SeqCst);
        }
        is_admitted.then_some(StoreWriteAdmission {
            state: self,
            _store_write: store_write,
        })
    }

    /// Refuses later store writes and waits for admitted ones, so no frame starts publishing.
    ///
    /// Publications already started go on; [`Self::wait_for_publications_until`] waits for them.
    pub(crate) fn close_store_writes(&self) {
        self.are_store_writes_closed.store(true, Ordering::SeqCst);
        drop(
            self.store_writes
                .write()
                .expect("store write lock is not poisoned"),
        );
    }

    /// Waits until every written frame finished publishing, or until `deadline`.
    ///
    /// Returns whether every publication finished.
    pub(crate) async fn wait_for_publications_until(&self, deadline: tokio::time::Instant) -> bool {
        loop {
            let drained = self.publications_drained.notified();
            let mut drained = std::pin::pin!(drained);
            drained.as_mut().enable();
            if self.publications_in_flight.load(Ordering::SeqCst) == 0 {
                return true;
            }
            if tokio::time::timeout_at(deadline, drained).await.is_err() {
                return self.publications_in_flight.load(Ordering::SeqCst) == 0;
            }
        }
    }

    /// Returns how many store writes [`Self::begin_store_write`] refused after the stop.
    #[cfg(feature = "test-util")]
    pub(crate) fn refused_store_writes_for_test(&self) -> u64 {
        self.refused_store_writes.load(Ordering::SeqCst)
    }

    pub(crate) fn check_serving(&self) -> Result<(), CommitError> {
        match &*self.lifecycle.borrow() {
            NodeState::Recovering => Err(CommitError::Unavailable {
                detail: "the node is recovering".to_owned(),
            }),
            NodeState::Serving if self.sealing_application_version() != 0 => {
                Err(sealing_error(self.sealing_application_version()))
            }
            NodeState::Serving => match self.lease_validity_now() {
                LeaseValidity::Valid => Ok(()),
                validity => Err(lease_not_valid_error(validity)),
            },
            NodeState::Stopped(reason) => Err(CommitError::NodeStopping {
                detail: reason.to_string(),
            }),
        }
    }

    /// Returns whether this epoch's lease acquisition authorizes serving now, and why not.
    ///
    /// Reads an atomic, so it never waits for the lease renewal or the watchdog timer.
    pub(crate) fn lease_validity_now(&self) -> LeaseValidity {
        self.lease_authorization
            .validity_at(tokio::time::Instant::now().into_std())
    }

    /// Returns whether this epoch's lease acquisition authorizes serving now.
    pub(crate) fn is_lease_valid_now(&self) -> bool {
        self.lease_validity_now() == LeaseValidity::Valid
    }

    pub(crate) fn stop_reason(&self) -> Option<NodeStopReason> {
        match &*self.lifecycle.borrow() {
            NodeState::Stopped(reason) => Some(reason.clone()),
            NodeState::Recovering | NodeState::Serving => None,
        }
    }

    pub(crate) async fn wait_stopped(&self) -> NodeStopReason {
        let mut receiver = self.lifecycle.subscribe();
        let state = receiver
            .wait_for(|state| matches!(state, NodeState::Stopped(_)))
            .await
            .expect("the sender lives as long as self");
        match &*state {
            NodeState::Stopped(reason) => reason.clone(),
            NodeState::Recovering | NodeState::Serving => {
                unreachable!("wait_for returned a stopped state")
            }
        }
    }

    pub(crate) fn register(
        &self,
        command_id: Vec<u8>,
        commit: PendingCommit,
    ) -> Result<(), CommitError> {
        let mut pending = self.lock_pending();
        let refusal = match (&pending.stop_reason, self.sealing_application_version()) {
            (Some(reason), _) => Some(CommitError::NodeStopping {
                detail: reason.to_string(),
            }),
            (None, 0) => None,
            (None, next_version) => Some(sealing_error(next_version)),
        };
        if let Some(error) = refusal {
            commit.fail(error.clone());
            return Err(error);
        }
        pending.by_command_id.insert(command_id, commit);
        Ok(())
    }

    /// Refuses every later record with a retryable error while a seal moves to `next_version`.
    ///
    /// Records registered before it stay pending and commit. Returns the stop reason, without
    /// refusing anything, when the node already stopped.
    pub(crate) fn refuse_records_for_application_version_seal(
        &self,
        next_version: u32,
    ) -> Result<(), NodeStopReason> {
        let pending = self.lock_pending();
        if let Some(reason) = &pending.stop_reason {
            return Err(reason.clone());
        }
        self.sealing_application_version
            .store(next_version, Ordering::Release);
        Ok(())
    }

    /// Returns the application version a seal moves to, or 0 while no seal refuses records.
    fn sealing_application_version(&self) -> u32 {
        self.sealing_application_version.load(Ordering::Acquire)
    }

    /// Returns how many submitted records still wait for apply.
    pub(crate) fn pending_record_count(&self) -> usize {
        self.lock_pending().by_command_id.len()
    }

    pub(crate) fn take(&self, command_id: &[u8]) -> Option<PendingCommit> {
        self.lock_pending().by_command_id.remove(command_id)
    }

    /// Takes the pending Flow command with `command_id`; a Flow record never acknowledges another kind.
    pub(crate) fn take_flow_command(&self, command_id: &[u8]) -> Option<PendingCommand> {
        let mut pending = self.lock_pending();
        match pending.by_command_id.remove(command_id)? {
            PendingCommit::FlowCommand(command) => Some(command),
            other @ PendingCommit::ExtensionRecord(_) => {
                pending.by_command_id.insert(command_id.to_vec(), other);
                None
            }
        }
    }

    /// Takes the pending extension record with `command_id`; an extension record never acknowledges another kind.
    pub(crate) fn take_extension_record(
        &self,
        command_id: &[u8],
    ) -> Option<PendingCommand<ExtensionCommitTicketSender>> {
        let mut pending = self.lock_pending();
        match pending.by_command_id.remove(command_id)? {
            PendingCommit::ExtensionRecord(record) => Some(record),
            other @ PendingCommit::FlowCommand(_) => {
                pending.by_command_id.insert(command_id.to_vec(), other);
                None
            }
        }
    }

    pub(crate) fn halt_partition(&self, partition: PartitionId) {
        self.halted_partitions[usize::from(partition.0)].store(true, Ordering::Release);
    }

    pub(crate) fn is_partition_halted(&self, partition: PartitionId) -> bool {
        self.halted_partitions[usize::from(partition.0)].load(Ordering::Acquire)
    }

    pub(crate) fn halted_partitions(&self) -> Vec<PartitionId> {
        self.halted_partitions
            .iter()
            .enumerate()
            .filter(|(_, is_halted)| is_halted.load(Ordering::Acquire))
            .map(|(index, _)| PartitionId(u16::try_from(index).expect("partition fits u16")))
            .collect()
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, PendingCommands> {
        self.pending
            .lock()
            .expect("pending command lock is not poisoned")
    }
}

/// An applier's admitted store write; [`CommitState::stop`] waits until every admission ends.
///
/// It covers only engine work: the store write and taking the frame's tickets.
pub(crate) struct StoreWriteAdmission<'a> {
    state: &'a CommitState,
    _store_write: RwLockReadGuard<'a, ()>,
}

impl<'a> StoreWriteAdmission<'a> {
    /// Ends the admission and starts publishing the written frame.
    pub(crate) fn into_publication(self) -> FramePublication<'a> {
        // Counted under the admission, so a shutdown drain that waited for writes sees it.
        self.state
            .publications_in_flight
            .fetch_add(1, Ordering::SeqCst);
        FramePublication { state: self.state }
    }
}

/// Delivers one written frame to its sink and its submitters, outside the store write lock.
///
/// Each delivery is checked right before it runs.
///
/// After a stop or a lease loss, a running delivery finishes and no later one starts.
pub(crate) struct FramePublication<'a> {
    state: &'a CommitState,
}

impl FramePublication<'_> {
    /// Allows one delivery now, or returns why it is refused.
    ///
    /// A replayed frame reaches the sink without a valid lease, as recovery and a standby need.
    pub(crate) fn check_delivery(&self, is_replayed: bool) -> Result<(), PublicationRefusal> {
        if self.state.is_publication_closed.load(Ordering::SeqCst) {
            return Err(PublicationRefusal::NodeStopping);
        }
        if is_replayed {
            return Ok(());
        }
        match self.state.lease_validity_now() {
            LeaseValidity::Valid => Ok(()),
            validity => Err(PublicationRefusal::LeaseNotValid(validity)),
        }
    }

    /// Resolves the taken tickets of a written frame, checking the lease before each one.
    ///
    /// Returns `Ok` after every ticket resolved with its committed record. Returns the refusal
    /// that failed the first refused ticket and every later one.
    pub(crate) fn acknowledge<Responder: CommitTicketResponder>(
        &self,
        acknowledgements: Vec<(PendingCommand<Responder>, Responder::Committed)>,
    ) -> Result<(), PublicationRefusal> {
        let mut acknowledgements = acknowledgements.into_iter();
        while let Some((pending, committed)) = acknowledgements.next() {
            // Durable either way, but an acknowledgement must not outlive the lease.
            if let Err(refusal) = self.check_delivery(false) {
                pending
                    .responder
                    .resolve(Err(refusal.ticket_error(self.state)));
                self.fail(acknowledgements.collect(), &refusal);
                return Err(refusal);
            }
            pending.responder.resolve(Ok(committed));
        }
        Ok(())
    }

    /// Fails every ticket of `acknowledgements` with `refusal`.
    pub(crate) fn fail<Responder: CommitTicketResponder>(
        &self,
        acknowledgements: Vec<(PendingCommand<Responder>, Responder::Committed)>,
        refusal: &PublicationRefusal,
    ) {
        for (pending, _) in acknowledgements {
            pending
                .responder
                .resolve(Err(refusal.ticket_error(self.state)));
        }
    }
}

impl Drop for FramePublication<'_> {
    fn drop(&mut self) {
        if self
            .state
            .publications_in_flight
            .fetch_sub(1, Ordering::SeqCst)
            == 1
        {
            self.state.publications_drained.notify_waiters();
        }
    }
}

/// Why a written frame's delivery was refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PublicationRefusal {
    /// The node is stopping.
    NodeStopping,
    /// This epoch's lease no longer authorizes serving.
    LeaseNotValid(LeaseValidity),
}

impl PublicationRefusal {
    /// Returns the error of a refused ticket.
    fn ticket_error(self, state: &CommitState) -> CommitError {
        match self {
            Self::NodeStopping => CommitError::NodeStopping {
                detail: state.stop_reason().map_or_else(
                    || "the node is stopping".to_owned(),
                    |reason| reason.to_string(),
                ),
            },
            Self::LeaseNotValid(validity) => lease_not_valid_error(validity),
        }
    }

    /// Returns the reason to stop the node with, or `None` when it is already stopping.
    pub(crate) fn stop_reason(self) -> Option<NodeStopReason> {
        match self {
            Self::NodeStopping => None,
            Self::LeaseNotValid(validity) => Some(NodeStopReason::LeaseLost {
                detail: lease_not_valid_detail(validity).to_owned(),
            }),
        }
    }
}

/// The commit pipeline's side of a submitter's ticket.
pub(crate) trait CommitTicketResponder {
    /// What the ticket resolves with once its record is committed and applied.
    type Committed;

    /// Resolves the ticket; a ticket whose waiter is gone is resolved silently.
    fn resolve(self, result: Result<Self::Committed, CommitError>);
}

impl CommitTicketResponder for CommitTicketSender {
    type Committed = CommittedCommand;

    fn resolve(self, result: Result<CommittedCommand, CommitError>) {
        CommitTicketSender::resolve(self, result);
    }
}

impl CommitTicketResponder for ExtensionCommitTicketSender {
    type Committed = ExtensionCommitted;

    fn resolve(self, result: Result<ExtensionCommitted, CommitError>) {
        ExtensionCommitTicketSender::resolve(self, result);
    }
}

/// The error for commands submitted or committed while the lease does not authorize serving.
fn lease_not_valid_error(validity: LeaseValidity) -> CommitError {
    CommitError::NodeStopping {
        detail: format!("node lease lost: {}", lease_not_valid_detail(validity)),
    }
}

/// Returns the lease-lost detail of `validity`, which is not [`LeaseValidity::Valid`].
fn lease_not_valid_detail(validity: LeaseValidity) -> &'static str {
    match validity {
        LeaseValidity::Expired | LeaseValidity::Valid => LEASE_VALIDITY_EXPIRED_DETAIL,
        LeaseValidity::Revoked => "the lease was lost before its validity deadline",
        LeaseValidity::NotHeld => "the lease was released",
        LeaseValidity::Superseded => "a later lease acquisition of this process replaced it",
    }
}

/// Lease-lost detail when the local validity deadline passes before a renewal succeeds.
pub(crate) const LEASE_VALIDITY_EXPIRED_DETAIL: &str = "lease validity expired before renewal";

/// The retryable error for records submitted while a seal moves the application version.
fn sealing_error(next_version: u32) -> CommitError {
    CommitError::Unavailable {
        detail: format!(
            "the node is sealing the cluster for application version {next_version}; retry on \
             the node that serves next"
        ),
    }
}

/// The error for commands of a partition that stopped applying after an apply failure.
pub(crate) fn partition_stopped_error(partition: PartitionId) -> CommitError {
    CommitError::Unavailable {
        detail: format!("partition {} stopped applying commands", partition.0),
    }
}
