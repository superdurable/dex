// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! The steps of [`EngineNode::seal_for_application_version`] and its results.

use std::sync::atomic::Ordering;
use std::time::Duration;

use dexzd_cluster_metadata::{
    LeaseReleaseError, ManifestChange, MetadataError, record_application_version_seal,
};
use dexzd_keyspace::PartitionId;
use dexzd_protocol::dexzd::v1::{ApplicationVersionSealSnapshot, Manifest, SnapshotReference};

use crate::EngineNode;
use crate::commit::{CommitProgress, CommitState};
use crate::snapshots::{ApplicationVersionSealEdit, SnapshotError, SnapshotService};

/// Longest wait for records accepted before the seal to commit and apply.
pub(crate) const APPLICATION_VERSION_SEAL_DRAIN_BUDGET: Duration = Duration::from_secs(30);

/// How often the drain checks for records that still wait for apply.
const DRAIN_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// A completed seal: the manifest records `application_version` and the snapshot covering the log.
#[derive(Debug)]
#[non_exhaustive]
pub struct ApplicationVersionSeal {
    /// The application version the barrier recorded before the seal.
    pub previous_version: u32,
    /// The application version the barrier records now.
    pub application_version: u32,
    /// The snapshot that every partition points at, written in the same manifest update.
    pub snapshot: SnapshotReference,
    /// The last log batch of the sealed node; the snapshot covers it, and no later batch exists.
    pub sealed_seq: u64,
    /// The outcome of releasing the node lease after the barrier write.
    ///
    /// The barrier is written either way. After an error the lease stays held until it expires,
    /// so the next binary takes over only then.
    pub lease_release: Result<(), LeaseReleaseError>,
}

/// Why [`EngineNode::seal_for_application_version`] did not move the barrier.
#[derive(thiserror::Error)]
#[error("{failure}")]
#[non_exhaustive]
pub struct ApplicationVersionSealError {
    /// Why the seal stopped.
    pub failure: ApplicationVersionSealFailure,
    /// The node, still serving and accepting records, when the seal failed before it refused
    /// records; `None` once the node stopped.
    pub node: Option<EngineNode>,
    /// The outcome of releasing the lease, when the seal stopped the node; `None` when it
    /// returns the node or never held a serving node.
    pub lease_release: Option<Result<(), LeaseReleaseError>>,
}

impl std::fmt::Debug for ApplicationVersionSealError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("ApplicationVersionSealError")
            .field("failure", &self.failure)
            .field("has_node", &self.node.is_some())
            .field("lease_release", &self.lease_release)
            .finish()
    }
}

/// Why an application version seal failed.
///
/// Every failure except [`Self::BarrierWriteOutcomeUnknown`] leaves the barrier unchanged, so
/// a binary of the previous version can still open the cluster.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ApplicationVersionSealFailure {
    /// The node applies Flow commands of server-zd, which records no application version.
    #[error("only a node of an embedding application seals an application version")]
    NotAnEmbeddingApplication,
    /// `next_version` is 0, which means no embedding application, or equals `expected_version`.
    #[error(
        "cannot seal from application version {expected_version} to {next_version}: the next \
         version must be positive and differ from the expected one"
    )]
    InvalidNextVersion {
        /// The version the caller expected the barrier to record.
        expected_version: u32,
        /// The rejected next version.
        next_version: u32,
    },
    /// The manifest records another application version than the caller expected.
    #[error(
        "the cluster records application version {recorded}, not the expected version \
         {expected}; nothing was changed"
    )]
    UnexpectedApplicationVersion {
        /// The version the caller expected.
        expected: u32,
        /// The version the manifest's barrier records.
        recorded: u32,
    },
    /// Another node owns a partition, so its log may hold records the snapshot cannot cover.
    #[error("partition {partition} is owned by node {owner_node_id:?}, not by the sealing node")]
    PartitionOwnedByAnotherNode {
        /// The partition.
        partition: u32,
        /// The node the manifest records as its owner.
        owner_node_id: String,
    },
    /// A partition stopped applying records, so no snapshot covers its log.
    #[error("partition {} stopped applying records, so no snapshot covers its log", .partition.0)]
    PartitionHalted {
        /// The halted partition.
        partition: PartitionId,
    },
    /// Records accepted before the seal did not all apply within the drain budget.
    #[error(
        "{pending_records} accepted records did not apply within {} seconds",
        APPLICATION_VERSION_SEAL_DRAIN_BUDGET.as_secs()
    )]
    DrainTimedOut {
        /// Records that still waited for apply.
        pending_records: usize,
    },
    /// The node stopped serving, for example after losing its lease.
    #[error("the node stopped serving: {detail}")]
    NodeStopped {
        /// Why the node stopped.
        detail: String,
    },
    /// Another epoch owns the cluster: a successor took over this node's log stream.
    #[error("another epoch owns the cluster: {detail}")]
    Fenced {
        /// Which epoch owns the cluster.
        detail: String,
    },
    /// The local validity of the node lease passed before the barrier write.
    #[error("the node lease's local validity passed before the barrier write")]
    LeaseValidityExpired,
    /// Reading the manifest or taking the snapshot failed before the barrier write.
    #[error("the seal snapshot failed before the barrier write: {0}")]
    Snapshot(SnapshotError),
    /// The manifest write that carries the barrier failed in a way that may have landed.
    #[error(
        "the barrier write may have landed: {error}; read the manifest's version barrier to \
         learn which version the cluster records"
    )]
    BarrierWriteOutcomeUnknown {
        /// The write failure.
        error: SnapshotError,
    },
}

/// Checks the arguments of a seal before it reads anything.
///
/// `written_version` is the application version this node writes, which the barrier recorded
/// when it took the lease; `None` on a server-zd node.
pub(crate) fn validate_seal_request(
    written_version: Option<u32>,
    expected_version: u32,
    next_version: u32,
) -> Result<(), ApplicationVersionSealFailure> {
    let Some(written_version) = written_version else {
        return Err(ApplicationVersionSealFailure::NotAnEmbeddingApplication);
    };
    if written_version != expected_version {
        return Err(
            ApplicationVersionSealFailure::UnexpectedApplicationVersion {
                expected: expected_version,
                recorded: written_version,
            },
        );
    }
    if next_version == 0 || next_version == expected_version {
        return Err(ApplicationVersionSealFailure::InvalidNextVersion {
            expected_version,
            next_version,
        });
    }
    Ok(())
}

/// Checks, without changing anything, that the node can seal the cluster at `expected_version`.
pub(crate) async fn check_sealable_cluster(
    snapshots: &SnapshotService,
    state: &CommitState,
    expected_version: u32,
) -> Result<(), ApplicationVersionSealFailure> {
    ensure_serving_with_valid_lease(state)?;
    let manifest = snapshots
        .fence
        .update_manifest(|_| ManifestChange::Unchanged)
        .await
        .map_err(|error| failure_of_snapshot_error(state, error))?;
    let recorded = recorded_application_version(&manifest);
    if recorded != expected_version {
        return Err(
            ApplicationVersionSealFailure::UnexpectedApplicationVersion {
                expected: expected_version,
                recorded,
            },
        );
    }
    if let Some(partition) = manifest
        .partitions
        .iter()
        .find(|partition| partition.owner_node_id != snapshots.fence.node_id)
    {
        return Err(ApplicationVersionSealFailure::PartitionOwnedByAnotherNode {
            partition: partition.partition,
            owner_node_id: partition.owner_node_id.clone(),
        });
    }
    ensure_no_halted_partition(state)
}

/// Waits until every record accepted before the refusal applied and its batch finished routing.
///
/// Returns the last routed seq, which then covers every accepted record.
pub(crate) async fn drain_accepted_records(
    state: &CommitState,
    progress: &CommitProgress,
) -> Result<u64, ApplicationVersionSealFailure> {
    let deadline = tokio::time::Instant::now() + APPLICATION_VERSION_SEAL_DRAIN_BUDGET;
    loop {
        if let Some(reason) = state.stop_reason() {
            return Err(ApplicationVersionSealFailure::NodeStopped {
                detail: reason.to_string(),
            });
        }
        let pending_records = state.pending_record_count();
        let last_routed_seq = progress.last_routed_seq.load(Ordering::Acquire);
        // An empty pending map alone can precede the router's store of the last routed seq.
        if pending_records == 0
            && progress.last_received_seq.load(Ordering::Acquire) == last_routed_seq
        {
            ensure_no_halted_partition(state)?;
            return Ok(last_routed_seq);
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(ApplicationVersionSealFailure::DrainTimedOut { pending_records });
        }
        tokio::time::sleep(DRAIN_POLL_INTERVAL).await;
    }
}

/// Takes the seal snapshot and, in its manifest write, compares and sets the application version.
///
/// Returns the snapshot reference once the write landed.
pub(crate) async fn write_sealed_barrier(
    snapshots: &SnapshotService,
    state: &CommitState,
    sealed_seq: u64,
    expected_version: u32,
    next_version: u32,
) -> Result<SnapshotReference, ApplicationVersionSealFailure> {
    let mut rejection = None;
    let mut has_attempted_barrier_write = false;
    let mut edit_barrier =
        |manifest: &mut Manifest, seal_snapshot: &ApplicationVersionSealSnapshot| {
            let edited = if state.is_lease_valid_now() {
                record_application_version_seal(
                    manifest,
                    expected_version,
                    next_version,
                    seal_snapshot,
                )
                .map_err(failure_of_barrier_edit)
            } else {
                Err(ApplicationVersionSealFailure::LeaseValidityExpired)
            };
            match edited {
                Ok(()) => {
                    has_attempted_barrier_write = true;
                    Ok(())
                }
                Err(failure) => {
                    rejection = Some(failure);
                    Err(SnapshotError::Invalid(
                        "the application version barrier edit was rejected".to_owned(),
                    ))
                }
            }
        };
    let result = snapshots
        .take_application_version_seal_snapshot(ApplicationVersionSealEdit {
            sealed_seq,
            edit_barrier: &mut edit_barrier,
        })
        .await;
    match (result, rejection) {
        (Ok(reference), _) => Ok(reference),
        (Err(_), Some(failure)) => Err(failure),
        (Err(error @ (SnapshotError::Fenced { .. } | SnapshotError::NodeStopped)), None) => {
            Err(failure_of_snapshot_error(state, error))
        }
        (Err(error), None) if has_attempted_barrier_write => {
            Err(ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown { error })
        }
        (Err(error), None) => Err(failure_of_snapshot_error(state, error)),
    }
}

fn ensure_serving_with_valid_lease(
    state: &CommitState,
) -> Result<(), ApplicationVersionSealFailure> {
    if let Some(reason) = state.stop_reason() {
        return Err(ApplicationVersionSealFailure::NodeStopped {
            detail: reason.to_string(),
        });
    }
    if !state.is_lease_valid_now() {
        return Err(ApplicationVersionSealFailure::LeaseValidityExpired);
    }
    Ok(())
}

fn ensure_no_halted_partition(state: &CommitState) -> Result<(), ApplicationVersionSealFailure> {
    match state.halted_partitions().first() {
        Some(partition) => Err(ApplicationVersionSealFailure::PartitionHalted {
            partition: *partition,
        }),
        None => Ok(()),
    }
}

fn failure_of_barrier_edit(error: MetadataError) -> ApplicationVersionSealFailure {
    match error {
        MetadataError::UnexpectedApplicationVersion { expected, recorded } => {
            ApplicationVersionSealFailure::UnexpectedApplicationVersion { expected, recorded }
        }
        other => ApplicationVersionSealFailure::Snapshot(SnapshotError::Metadata(other)),
    }
}

fn failure_of_snapshot_error(
    state: &CommitState,
    error: SnapshotError,
) -> ApplicationVersionSealFailure {
    match error {
        SnapshotError::Fenced { detail } => ApplicationVersionSealFailure::Fenced { detail },
        SnapshotError::NodeStopped => ApplicationVersionSealFailure::NodeStopped {
            detail: state.stop_reason().map_or_else(
                || "the applier lanes closed".to_owned(),
                |reason| reason.to_string(),
            ),
        },
        other => ApplicationVersionSealFailure::Snapshot(other),
    }
}

fn recorded_application_version(manifest: &Manifest) -> u32 {
    manifest
        .version_barrier
        .as_ref()
        .map_or(0, |barrier| barrier.application_version)
}
