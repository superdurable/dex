// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! The engine node: startup and recovery, serving, and shutdown.

mod application_version_seal;
mod local_store_close_waiter;
mod node_start;

pub use application_version_seal::{
    ApplicationVersionSeal, ApplicationVersionSealError, ApplicationVersionSealFailure,
    NodeAfterFailedSeal,
};
pub use local_store_close_waiter::LocalStoreCloseWaiter;

use application_version_seal::{
    check_sealable_cluster, drain_accepted_records, validate_seal_request, write_sealed_barrier,
};

use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use dexzd_clock::WallClock;
use dexzd_cluster_metadata::{
    ClusterConfig, LeaseConfig, LeaseHandle, LeaseReleaseError, LeaseStatus, LeaseValidityDeadline,
    NodeConfig,
};
use dexzd_keyspace::PartitionId;
use dexzd_object_store::ObjectStore;
use dexzd_protocol::dexzd::v1::SnapshotReference;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::blocking_work::BlockingWorkPlacement;
use crate::commit::{
    AppliedPositionAdvancer, CommandCommitter, CommitConfig, CommitState, CommittedRecordHandling,
    CommittedRecordKind, NodeStopReason, PartitionApplierPool,
};
use crate::engine_id_source::EngineIdSource;
use crate::engine_node::node_start::{LocalStoreSource, StartOutcome, start_engine_node};
use crate::hot_standby::HotStandby;
use crate::recovery::{
    EngineCommandAndEffectHooks, EngineServices, EngineStartError, LocalStoreConfig,
};
use crate::snapshots::{SnapshotConfig, SnapshotError, SnapshotService};

/// Longest wait for engine tasks and applier lanes to stop before the lease is released anyway.
/// It includes [`FINAL_ADVANCE_BUDGET`].
const TASK_STOP_BUDGET: Duration = Duration::from_secs(3);

/// Longest wait at shutdown for advancing applied positions, so the next start replays little.
const FINAL_ADVANCE_BUDGET: Duration = Duration::from_secs(1);

/// Configuration sections of an engine node.
#[derive(Debug, Clone)]
pub struct EngineNodeConfig {
    /// This node's identity in the manifest and its log stream.
    /// No default; the caller supplies this section.
    pub node: NodeConfig,
    /// Immutable cluster settings, checked against the cluster object.
    /// No default; the caller supplies this section.
    pub cluster: ClusterConfig,
    /// Node lease timing.
    /// No default; the caller supplies this section.
    pub lease: LeaseConfig,
    /// Local state store.
    /// No default; the caller supplies this section.
    pub local_store: LocalStoreConfig,
    /// Commit path.
    /// No default; the caller supplies this section.
    pub commit: CommitConfig,
    /// Snapshots and log cleanup.
    /// No default; the caller supplies this section.
    pub snapshots: SnapshotConfig,
    /// Log replay read-ahead and compaction after a bulk replay.
    /// No default; the caller supplies this section.
    pub recovery: crate::recovery::RecoveryConfig,
    /// Where frame applies, applied-position writes, and snapshot uploads run.
    /// [`BlockingWorkPlacement::BlockingThreadPool`] in production.
    /// No default; the caller chooses the execution placement.
    pub blocking_work: BlockingWorkPlacement,
}

/// Shared services the node runs on.
pub struct EngineNodeDependencies {
    /// Process-local metric handles for this node.
    pub metrics: Arc<dexzd_metrics::NodeMetrics>,
    /// Object storage that holds the cluster metadata, logs, and snapshots.
    pub object_store: Arc<dyn ObjectStore>,
    /// Wall clock for command timestamps and lease expiry.
    pub clock: Arc<dyn WallClock>,
    /// Applies committed Flow commands or an embedding application's extension records.
    pub applier: CommittedRecordHandling,
    /// Creates the command, lineage, and EpochStart writer IDs.
    pub id_source: Arc<dyn EngineIdSource>,
    /// Armed with the lease's local validity; commits are refused and unacknowledged after it passes.
    pub lease_validity_deadline: LeaseValidityDeadline,
}

/// How a takeover from a hot standby ended without an error.
#[non_exhaustive]
pub enum HotStandbyTakeover {
    /// This process holds the node lease and serves.
    Serving(EngineNode),
    /// Cancellation arrived before the lease; the standby still follows the log.
    Cancelled(HotStandby),
}

/// Why a takeover from a hot standby failed, with the standby when it still follows the log.
#[derive(thiserror::Error)]
#[error("{error}")]
#[non_exhaustive]
pub struct HotStandbyTakeoverError {
    /// Why the start failed.
    pub error: EngineStartError,
    /// The standby, still following, when the start failed before the lease; `None` after it.
    pub standby: Option<HotStandby>,
}

impl std::fmt::Debug for HotStandbyTakeoverError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("HotStandbyTakeoverError")
            .field("error", &self.error)
            .field("has_standby", &self.standby.is_some())
            .finish()
    }
}

/// A node serving its log stream. After a fatal failure it stops serving; then exit non-zero.
pub struct EngineNode {
    metrics: Arc<dexzd_metrics::NodeMetrics>,
    committer: CommandCommitter,
    state: Arc<CommitState>,
    appliers: Arc<PartitionApplierPool>,
    applied_positions: Arc<AppliedPositionAdvancer>,
    snapshots: Arc<SnapshotService>,
    lease: LeaseHandle,
    tasks: RunningTasks,
    cluster_id: [u8; 16],
    /// Whether the node serves from the store a hot standby handed over.
    is_serving_hot_standby_store: bool,
    local_store_close_waiter: LocalStoreCloseWaiter,
}

impl EngineNode {
    /// Longest [`EngineNode::shutdown`] runs: the task stop budget plus the lease release budget.
    pub const SHUTDOWN_BUDGET: Duration =
        TASK_STOP_BUDGET.saturating_add(LeaseHandle::RELEASE_BUDGET);

    /// Longest a takeover that failed or was cancelled after it took the lease holds it: the
    /// task stop and the standby stop, run side by side, plus the lease release.
    pub const TAKEOVER_RELEASE_BUDGET: Duration =
        TASK_STOP_BUDGET.saturating_add(LeaseHandle::RELEASE_BUDGET);

    /// Restores state, replays the log, starts serving, and rebuilds every running partition's runtime.
    pub async fn start<F>(
        config: &EngineNodeConfig,
        dependencies: EngineNodeDependencies,
        command_and_effect_hooks_factory: F,
    ) -> Result<Self, EngineStartError>
    where
        F: FnOnce(EngineServices) -> EngineCommandAndEffectHooks,
    {
        let (_cancellation_sender, mut cancellation) = watch::channel(false);
        let started = Self::start_until_cancelled(
            config,
            dependencies,
            command_and_effect_hooks_factory,
            &mut cancellation,
        )
        .await?;
        Ok(started.expect("startup without cancellation must return an engine node"))
    }

    /// Starts the node like [`EngineNode::start`], and stops early when cancellation arrives.
    ///
    /// Returns the serving node, or `None` when cancellation arrives before the node holds its
    /// lease, including while it waits for the lease. Returns [`EngineStartError::Stopped`] with
    /// [`NodeStopReason::Shutdown`] when cancellation arrives after acquisition, once the lease is
    /// released. Returns the start error when startup fails for another reason. Returns
    /// [`EngineStartError::FailedStartLeaseRelease`] when the lease release after a cancelled or
    /// failed start fails.
    pub async fn start_until_cancelled<F>(
        config: &EngineNodeConfig,
        dependencies: EngineNodeDependencies,
        command_and_effect_hooks_factory: F,
        cancellation: &mut watch::Receiver<bool>,
    ) -> Result<Option<Self>, EngineStartError>
    where
        F: FnOnce(EngineServices) -> EngineCommandAndEffectHooks,
    {
        let started = start_engine_node(
            config,
            dependencies,
            command_and_effect_hooks_factory,
            cancellation,
            LocalStoreSource::Configured,
        )
        .await?;
        Ok(match started {
            StartOutcome::Serving(node) => Some(node),
            StartOutcome::Cancelled(_) => None,
            StartOutcome::FailedBeforeLease { error, .. } => return Err(error),
        })
    }

    /// Takes the lease and serves from a hot standby's store when the log, rechecked under the
    /// lease, updates it.
    ///
    /// Returns [`HotStandbyTakeover::Cancelled`] with the standby, still following, when
    /// cancellation arrives before the lease, and the serving node otherwise. A stale or missing
    /// standby store makes the start open or restore the configured store instead.
    ///
    /// Returns [`HotStandbyTakeoverError`] with the errors that
    /// [`EngineNode::start_until_cancelled`] documents. It carries the standby, still following,
    /// when the start failed before the lease, such as for a standby of another node. A failure
    /// after the lease stops the standby and releases the lease within
    /// [`EngineNode::TAKEOVER_RELEASE_BUDGET`]. Take the standby's [`LocalStoreCloseWaiter`]
    /// beforehand to reopen its directory afterwards.
    pub async fn take_over_from_hot_standby_until_cancelled<F>(
        config: &EngineNodeConfig,
        dependencies: EngineNodeDependencies,
        command_and_effect_hooks_factory: F,
        standby: HotStandby,
        cancellation: &mut watch::Receiver<bool>,
    ) -> Result<HotStandbyTakeover, HotStandbyTakeoverError>
    where
        F: FnOnce(EngineServices) -> EngineCommandAndEffectHooks,
    {
        let started = start_engine_node(
            config,
            dependencies,
            command_and_effect_hooks_factory,
            cancellation,
            LocalStoreSource::HotStandby(standby),
        )
        .await
        .map_err(|error| HotStandbyTakeoverError {
            error,
            standby: None,
        })?;
        match started {
            StartOutcome::Serving(node) => Ok(HotStandbyTakeover::Serving(node)),
            StartOutcome::Cancelled(source) => Ok(HotStandbyTakeover::Cancelled(
                source
                    .into_hot_standby()
                    .expect("a cancelled takeover returns the hot standby it was given"),
            )),
            StartOutcome::FailedBeforeLease { error, source } => Err(HotStandbyTakeoverError {
                error,
                standby: Some(
                    source
                        .into_hot_standby()
                        .expect("a takeover that failed before the lease returns its standby"),
                ),
            }),
        }
    }

    /// Returns the committer that Flow runtimes submit commands through.
    pub fn committer(&self) -> &CommandCommitter {
        &self.committer
    }

    /// Returns the ID of the cluster object, which never changes after the cluster is created.
    pub fn cluster_id(&self) -> [u8; 16] {
        self.cluster_id
    }

    /// Returns whether this node serves from the local store that its hot standby handed over.
    ///
    /// A takeover from a [`HotStandby`] serves the standby's warm store when the standby followed
    /// this node into the configured store and the retained log can update it; it then replays
    /// only the few batches the standby had not applied. Otherwise the takeover opens or restores
    /// the configured store as an ordinary start does, which replays more of the log. Use it to
    /// label takeover metrics and logs with how the store was obtained:
    ///
    /// ```ignore
    /// let outcome = if node.is_serving_hot_standby_store() { "warm" } else { "cold" };
    /// metrics.takeovers_total.with_label_values(&[outcome]).inc();
    /// ```
    ///
    /// Returns `true` only for a node that [`EngineNode::take_over_from_hot_standby_until_cancelled`]
    /// started from its standby's store, and `false` for every other start.
    pub fn is_serving_hot_standby_store(&self) -> bool {
        self.is_serving_hot_standby_store
    }

    /// Returns a waiter of the node's local store, which stays valid after a shutdown; see
    /// [`LocalStoreCloseWaiter`].
    pub fn local_store_close_waiter(&self) -> LocalStoreCloseWaiter {
        self.local_store_close_waiter.clone()
    }

    /// Returns the node epoch this process raised when it took the lease.
    pub fn node_epoch(&self) -> u64 {
        self.lease.epoch()
    }

    /// Returns the validity of this node's lease, for work that must end before the lease does.
    pub fn lease_status(&self) -> watch::Receiver<LeaseStatus> {
        self.lease.subscribe()
    }

    /// Waits until the node stops serving and returns why.
    pub fn wait_for_stop(&self) -> impl Future<Output = NodeStopReason> + Send + 'static {
        let state = self.state.clone();
        async move { state.wait_stopped().await }
    }

    /// Returns why the node stopped, or `None` while it serves.
    pub fn stop_reason(&self) -> Option<NodeStopReason> {
        self.state.stop_reason()
    }

    /// Returns partitions that stopped applying commands after an apply failure.
    pub fn halted_partitions(&self) -> Vec<PartitionId> {
        self.state.halted_partitions()
    }

    /// Returns verified and snapshot-only time-travel target counts, in that order.
    pub fn time_travel_verification_counts(&self) -> (u64, u64) {
        self.appliers.time_travel_verification_counts()
    }

    /// Takes a snapshot now, records it in the manifest, and deletes covered objects.
    pub async fn take_snapshot(&self) -> Result<SnapshotReference, SnapshotError> {
        self.snapshots.take_snapshot().await
    }

    /// Moves an embedding application's version barrier from `expected_version` to
    /// `next_version` behind a snapshot that covers the whole log, then releases the lease.
    ///
    /// Use it to upgrade an embedding application, which applies one application version per
    /// cluster. Call it on the node that holds the lease and runs the binary of
    /// `expected_version`. `next_version` must exceed `expected_version`: an application
    /// version never goes down, so a rollback ships as a newer version. When it returns `Ok`,
    /// start the binary of `next_version`: it restores the snapshot and replays no record of
    /// the previous version. A binary that does not write `next_version` then fails before it
    /// takes the lease. The seal is the only way to change the application version of an
    /// existing cluster.
    ///
    /// A hot standby of a binary that writes `next_version` and also applies `expected_version`
    /// can follow the cluster before the seal. Start its takeover after the seal returns `Ok`:
    /// before, the takeover fails before the lease with
    /// `MetadataError::ApplicationVersionNotCurrent` and returns the standby, still following.
    /// A hot standby whose binary does not apply `next_version` stops following once it reads
    /// the sealed manifest, before it applies any record of `next_version`.
    ///
    /// The manifest records the seal snapshot's partition positions, one per partition. A
    /// local store behind any of them, such as a stopped node's directory or a lagging hot
    /// standby's store, restores the newest snapshot on its next start or takeover, even while
    /// the log still holds the records it lacks.
    ///
    /// The seal also raises the barrier's format version. A binary built on an engine without
    /// this seal then refuses every manifest write, so it cannot drop the recorded positions.
    /// Such a binary still reads the log and holds back no record of a newer writer epoch, so
    /// stop or replace each of its hot standbys before the first seal of a cluster. Build every
    /// binary that supports a sealed version on this engine release or a newer one.
    ///
    /// The seal runs these steps:
    ///
    /// 1. It checks the arguments, then reads the manifest under the ownership fence.
    ///    `expected_version` must be the version this node writes, the barrier must record it,
    ///    this node must own the cluster, and no partition may be halted.
    /// 2. It refuses every later record with the retryable [`CommitError::Unavailable`]. Records
    ///    accepted before still commit and resolve their tickets; none is dropped.
    /// 3. It waits, for at most 30 seconds, until those records applied and their last batch
    ///    finished routing.
    /// 4. It takes a snapshot that covers that last routed batch, and reads the node lease
    ///    object, which must name this process, node, and epoch.
    /// 5. In the manifest write that points every partition at the snapshot, it sets
    ///    `next_version` and records the snapshot's partition positions, only when the barrier
    ///    still records `expected_version`. The write fails when another epoch owns the
    ///    cluster or the local lease validity passed.
    /// 6. It reads the node lease object again, then shuts the node down and releases the
    ///    lease, as [`EngineNode::shutdown`] does.
    ///
    /// The manifest write is conditional on the manifest it replaces, not on the lease object.
    /// A write sent while the lease was valid may still land after the lease lapsed, or after a
    /// successor whose clock ran ahead took the lease. So `Ok` means that the barrier records
    /// the seal, that the local lease was still valid after the write landed, and that the
    /// lease object read after it still names this process. After a manifest write was sent,
    /// the seal reports a definite failure only when a manifest read proves that the write
    /// never lands; otherwise it reports
    /// [`ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown`]. Every other failure means
    /// that this call did not write the barrier. Another node may still have sealed the cluster,
    /// so after a shutdown read the barrier and start the binary of the version it records.
    ///
    /// ```ignore
    /// match node.seal_for_application_version(1, 2).await {
    ///     Ok(sealed) => start_binary_of_version(sealed.application_version),
    ///     Err(error) => match error.node {
    ///         NodeAfterFailedSeal::Serving(node) => keep_serving(node, error.failure),
    ///         _ => start_binary_of_version(read_recorded_application_version().await?),
    ///     },
    /// }
    /// ```
    ///
    /// The future is not cancel safe. Dropping it drops the node without releasing the lease,
    /// leaves records refused, and may leave a manifest write in flight; read the manifest then.
    ///
    /// Returns [`ApplicationVersionSeal`] with the snapshot, the sealed batch seq, and the lease
    /// release outcome once the barrier records `next_version`.
    ///
    /// Returns [`ApplicationVersionSealError`] otherwise. A failure in step 1 refuses nothing
    /// and returns the node, still serving, as [`NodeAfterFailedSeal::Serving`], unless the
    /// node stopped or its lease validity passed meanwhile. Any other failure shuts the node
    /// down, releases the lease, and reports the release as [`NodeAfterFailedSeal::ShutDown`].
    /// [`ApplicationVersionSealFailure`] names the cause: `NotAnEmbeddingApplication`,
    /// `InvalidNextVersion` when `next_version` does not exceed `expected_version`,
    /// `UnexpectedApplicationVersion` when the barrier or this node's written version is
    /// another version, `PartitionHalted`, `DrainTimedOut`,
    /// `NodeStopped`, `Fenced`, `LeaseValidityExpired`, `Snapshot` for storage failures before
    /// the barrier write, and `BarrierWriteOutcomeUnknown`.
    ///
    /// [`CommitError::Unavailable`]: crate::CommitError::Unavailable
    pub async fn seal_for_application_version(
        self,
        expected_version: u32,
        next_version: u32,
    ) -> Result<ApplicationVersionSeal, ApplicationVersionSealError> {
        let checked = async {
            validate_seal_request(
                self.committer.application_version(),
                expected_version,
                next_version,
            )?;
            check_sealable_cluster(&self.snapshots, &self.state, expected_version).await
        }
        .await;
        if let Err(failure) = checked {
            if self.state.stop_reason().is_none() && self.state.is_lease_valid_now() {
                return Err(ApplicationVersionSealError {
                    failure,
                    node: NodeAfterFailedSeal::Serving(self),
                });
            }
            let lease_release = self.shutdown().await;
            return Err(ApplicationVersionSealError {
                failure,
                node: NodeAfterFailedSeal::ShutDown { lease_release },
            });
        }
        tracing::info!(
            expected_version,
            next_version,
            "sealing the cluster for the next application version"
        );
        let sealed = async {
            self.state
                .refuse_records_for_application_version_seal(next_version)
                .map_err(|reason| ApplicationVersionSealFailure::NodeStopped {
                    detail: reason.to_string(),
                })?;
            let sealed_seq = drain_accepted_records(&self.state, &self.snapshots.progress).await?;
            let snapshot = write_sealed_barrier(
                &self.snapshots,
                &self.state,
                sealed_seq,
                expected_version,
                next_version,
            )
            .await?;
            Ok::<_, ApplicationVersionSealFailure>((sealed_seq, snapshot))
        }
        .await;
        let lease_release = self.shutdown().await;
        match sealed {
            Ok((sealed_seq, snapshot)) => {
                tracing::info!(
                    expected_version,
                    next_version,
                    sealed_seq,
                    "sealed the cluster for the next application version"
                );
                Ok(ApplicationVersionSeal {
                    previous_version: expected_version,
                    application_version: next_version,
                    snapshot,
                    sealed_seq,
                    lease_release,
                })
            }
            Err(failure) => {
                tracing::error!(%failure, "the application version seal failed");
                Err(ApplicationVersionSealError {
                    failure,
                    node: NodeAfterFailedSeal::ShutDown { lease_release },
                })
            }
        }
    }

    /// Stops serving, fails waiting tickets, stops every task, and releases the lease.
    ///
    /// It first records the last routed batch as every running partition's position, for at most
    /// 1 second.
    ///
    /// Tasks and applier lanes that do not stop within 3 seconds are abandoned, so the lease
    /// release is always attempted. The 3 seconds include that first second. Finishes within
    /// [`EngineNode::SHUTDOWN_BUDGET`].
    ///
    /// Returns `Ok` once this process no longer holds the lease, and [`LeaseReleaseError`] when the
    /// release was rejected or timed out; the lease then stays held until it expires.
    pub async fn shutdown(self) -> Result<(), LeaseReleaseError> {
        self.metrics.set_role(dexzd_metrics::NodeRole::Draining);
        let metrics = self.metrics.clone();
        let Self {
            state,
            appliers,
            applied_positions,
            lease,
            tasks,
            ..
        } = self;
        let released = LeasedParts {
            state,
            tasks,
            appliers: Some(appliers),
            standby: None,
            lease,
        }
        .stop_and_release_lease(Some(&applied_positions))
        .await;
        if released.is_ok() {
            metrics.lease_epoch.set(0);
        }
        tracing::info!("engine node stopped");
        released
    }
}

/// Everything that runs under the node lease, stopped before the lease is released.
struct LeasedParts {
    state: Arc<CommitState>,
    tasks: RunningTasks,
    appliers: Option<Arc<PartitionApplierPool>>,
    /// A takeover's standby until its store is handed over; it stops before the lease release.
    standby: Option<HotStandby>,
    lease: LeaseHandle,
}

impl LeasedParts {
    /// Stops serving, gives tasks and applier lanes [`TASK_STOP_BUDGET`] to stop, then releases the
    /// lease.
    ///
    /// A serving node passes `final_advance` to advance applied positions before it stops.
    ///
    /// Returns the outcome of the lease release.
    async fn stop_and_release_lease(
        self,
        final_advance: Option<&AppliedPositionAdvancer>,
    ) -> Result<(), LeaseReleaseError> {
        let Self {
            state,
            tasks,
            appliers,
            standby,
            lease,
        } = self;
        let stop_deadline = tokio::time::Instant::now() + TASK_STOP_BUDGET;
        if let Some(advancer) = final_advance
            && state.stop_reason().is_none()
        {
            // The stop blocks every later store write, so the advance must finish first.
            match tokio::time::timeout(
                FINAL_ADVANCE_BUDGET,
                advancer.advance_to_last_queued_batch(),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(%error, "applied positions were not advanced before shutdown");
                }
                Err(_) => tracing::warn!(
                    budget_seconds = FINAL_ADVANCE_BUDGET.as_secs(),
                    "applied positions were not advanced in time; the next start replays more of \
                     the log"
                ),
            }
        }
        // Written frames still reach their sinks and submitters, within the task budget.
        state.close_store_writes();
        if !state.wait_for_publications_until(stop_deadline).await {
            tracing::error!(
                budget_seconds = TASK_STOP_BUDGET.as_secs(),
                "written frames did not finish publishing in time; stopping anyway"
            );
        }
        state.stop(NodeStopReason::Shutdown);
        let stopping = async {
            tasks.shutdown().await;
            if let Some(appliers) = &appliers {
                appliers.shutdown().await;
            }
        };
        // A successor may reopen the store's directory once the standby's store closes.
        let stopping_standby = async {
            match standby {
                Some(standby) => standby.stop_until(stop_deadline).await,
                None => true,
            }
        };
        let (stopped, is_standby_store_closed) = tokio::join!(
            tokio::time::timeout_at(stop_deadline, stopping),
            stopping_standby
        );
        if stopped.is_err() {
            // Dropping the tasks aborts them; a lane blocked in apply ends with the process.
            tracing::error!(
                budget_seconds = TASK_STOP_BUDGET.as_secs(),
                "engine tasks did not stop in time; releasing the lease anyway"
            );
        }
        if !is_standby_store_closed {
            tracing::error!(
                "the hot standby's local store is still open; releasing the lease anyway"
            );
        }
        lease.shutdown().await
    }
}

pub(crate) fn validate_config(config: &EngineNodeConfig) -> Result<(), EngineStartError> {
    let commit = &config.commit;
    let snapshots = &config.snapshots;
    let problem = if commit.applier_lanes == 0 {
        Some("commit.applier_lanes must be positive")
    } else if commit.applier_queue_frames == 0 {
        Some("commit.applier_queue_frames must be positive")
    } else if commit.max_unapplied_bytes == 0 {
        Some("commit.max_unapplied_bytes must be positive")
    } else if snapshots.retained_count == 0 {
        Some("snapshots.retained_count must be positive")
    } else if snapshots.check_interval.is_zero() {
        Some("snapshots.check_interval must be positive")
    } else if config.recovery.log_read_ahead.max_read_ahead_batches == 0 {
        Some("recovery.log_read_ahead.max_read_ahead_batches must be positive")
    } else if config.recovery.log_read_ahead.max_buffered_bytes == 0 {
        Some("recovery.log_read_ahead.max_buffered_bytes must be positive")
    } else if config.recovery.startup_read_retry_budget.is_zero() {
        Some("recovery.startup_read_retry_budget must be positive")
    } else {
        None
    };
    match problem {
        Some(detail) => Err(EngineStartError::InvalidConfig {
            detail: detail.to_owned(),
        }),
        None => Ok(()),
    }
}

/// Checks that only a node of an embedding application applies extension records.
pub(crate) fn validate_record_kind(
    config: &EngineNodeConfig,
    record_kind: CommittedRecordKind,
) -> Result<(), EngineStartError> {
    let is_embedding_application = config.cluster.embedding_application.is_some();
    let detail = match record_kind {
        CommittedRecordKind::FlowCommand if is_embedding_application => {
            "cluster.embedding_application names an embedding application, but the node applies Flow commands"
        }
        CommittedRecordKind::ExtensionRecord if !is_embedding_application => {
            "the node applies extension records, but cluster.embedding_application names no embedding application"
        }
        CommittedRecordKind::FlowCommand | CommittedRecordKind::ExtensionRecord => return Ok(()),
    };
    Err(EngineStartError::InvalidConfig {
        detail: detail.to_owned(),
    })
}

/// Background tasks of a node; dropping it cancels and aborts every task.
#[derive(Default)]
struct RunningTasks {
    cancellation: CancellationToken,
    handles: Vec<JoinHandle<()>>,
}

impl RunningTasks {
    fn spawn(&mut self, task: impl Future<Output = ()> + Send + 'static) {
        let handle = tokio::spawn(task);
        self.handles.push(handle);
    }

    async fn shutdown(mut self) {
        self.cancellation.cancel();
        for handle in std::mem::take(&mut self.handles) {
            if let Err(error) = handle.await
                && !error.is_cancelled()
            {
                tracing::error!(error = %error, "engine task failed during shutdown");
            }
        }
    }
}

impl Drop for RunningTasks {
    fn drop(&mut self) {
        self.cancellation.cancel();
        for handle in &self.handles {
            handle.abort();
        }
    }
}
