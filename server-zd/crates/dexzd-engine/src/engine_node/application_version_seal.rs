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
    LeaseReleaseError, ManifestChange, MetadataError, read_manifest, recorded_application_version,
};
use dexzd_keyspace::PartitionId;
use dexzd_protocol::dexzd::v1::{Manifest, SnapshotReference};

use crate::EngineNode;
use crate::commit::{CommitProgress, CommitState};
use crate::snapshots::{
    ApplicationVersionSealEdit, AttemptedBarrierWrite, SnapshotError, SnapshotService,
};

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

/// Why [`EngineNode::seal_for_application_version`] did not complete, and what became of the node.
#[derive(Debug, thiserror::Error)]
#[error("{failure}")]
#[non_exhaustive]
pub struct ApplicationVersionSealError {
    /// Why the seal stopped.
    pub failure: ApplicationVersionSealFailure,
    /// The node, still serving, or the outcome of the shutdown that the seal ran.
    pub node: NodeAfterFailedSeal,
}

/// What became of the node after [`EngineNode::seal_for_application_version`] failed.
#[non_exhaustive]
pub enum NodeAfterFailedSeal {
    /// The seal failed before it refused records, so the node still serves and accepts them.
    Serving(EngineNode),
    /// The seal shut the node down and released the lease, with this outcome.
    ShutDown {
        /// The outcome of releasing the node lease.
        lease_release: Result<(), LeaseReleaseError>,
    },
}

impl std::fmt::Debug for NodeAfterFailedSeal {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Serving(_) => formatter.write_str("Serving"),
            Self::ShutDown { lease_release } => formatter
                .debug_struct("ShutDown")
                .field("lease_release", lease_release)
                .finish(),
        }
    }
}

/// Why an application version seal failed.
///
/// Every failure except [`Self::BarrierWriteOutcomeUnknown`] means this call did not write the
/// barrier. Another node may still have sealed the cluster, so a caller whose node shut down
/// reads the barrier and starts the binary that writes the version it records.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum ApplicationVersionSealFailure {
    /// The node applies Flow commands of server-zd, which records no application version.
    #[error("only a node of an embedding application seals an application version")]
    NotAnEmbeddingApplication,
    /// `next_version` does not exceed `expected_version`; an application version never goes
    /// down.
    #[error(
        "cannot seal from application version {expected_version} to {next_version}: the next \
         version must exceed the expected one"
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
    /// A manifest write carried the barrier, and the seal cannot prove that it landed while
    /// this node held its lease.
    ///
    /// The write may not have landed, may still land, or may have landed after another
    /// process took the lease or the lease validity passed. Read the manifest's version
    /// barrier and start the binary that writes the version it records.
    #[error(
        "the seal cannot prove that its barrier write landed under the lease: {detail}; read \
         the manifest's version barrier to learn which version the cluster records"
    )]
    BarrierWriteOutcomeUnknown {
        /// What happened to the write.
        detail: String,
    },
}

/// What a read of the manifest shows about a barrier write.
enum BarrierWriteVerification {
    /// The manifest records the write's seal snapshot and next version.
    Landed,
    /// The barrier records the expected version, and the manifest moved past the version the
    /// write conditionally replaced, so the write never lands.
    NeverLands,
    /// The read cannot tell.
    Unknown(String),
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
    // Monotonic versions keep every record a hot standby follows inside its supported range.
    if next_version <= expected_version {
        return Err(ApplicationVersionSealFailure::InvalidNextVersion {
            expected_version,
            next_version,
        });
    }
    Ok(())
}

/// Checks, without changing anything, that the node can seal the cluster at `expected_version`.
///
/// The manifest read runs under the ownership fence, so another owner fails it with `Fenced`.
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
/// Returns the snapshot reference when the barrier is known to record it, the local lease is
/// still valid afterwards, and a later read of the lease object shows this process, node, and
/// epoch, so the write landed under the lease. A failure after a write attempt is a definite
/// failure only when a manifest read proves the write never lands.
pub(crate) async fn write_sealed_barrier(
    snapshots: &SnapshotService,
    state: &CommitState,
    sealed_seq: u64,
    expected_version: u32,
    next_version: u32,
) -> Result<SnapshotReference, ApplicationVersionSealFailure> {
    let mut seal = ApplicationVersionSealEdit {
        sealed_seq,
        expected_version,
        next_version,
        attempted_write: None,
    };
    let result = snapshots
        .take_application_version_seal_snapshot(&mut seal)
        .await;
    let Some(attempted) = seal.attempted_write else {
        return result.map_err(|error| failure_of_snapshot_error(state, error));
    };
    if let Err(error) = result {
        match verify_barrier_write(snapshots, &attempted, expected_version, next_version).await {
            BarrierWriteVerification::Landed => {}
            BarrierWriteVerification::NeverLands => {
                return Err(failure_of_snapshot_error(state, error));
            }
            BarrierWriteVerification::Unknown(detail) => {
                return Err(ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown {
                    detail: format!("{error}; {detail}"),
                });
            }
        }
    }
    if state.stop_reason().is_some() || !state.is_lease_valid_now() {
        return Err(ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown {
            detail: "the write landed, but the node lease may have lapsed before it did".to_owned(),
        });
    }
    // Only a lease still held by this process proves that no successor owned it at the write.
    if let Err(error) = snapshots.fence.ensure_current_lease().await {
        return Err(ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown {
            detail: format!(
                "the write landed, but the node lease object does not show that this process \
                 still holds it: {error}"
            ),
        });
    }
    Ok(attempted.snapshot)
}

/// Reads the manifest to learn whether `attempted` landed, may still land, or never lands.
async fn verify_barrier_write(
    snapshots: &SnapshotService,
    attempted: &AttemptedBarrierWrite,
    expected_version: u32,
    next_version: u32,
) -> BarrierWriteVerification {
    match read_manifest(snapshots.fence.object_store.as_ref()).await {
        Ok(Some(manifest)) if records_barrier_write(&manifest, attempted, next_version) => {
            BarrierWriteVerification::Landed
        }
        // The write was conditional on that version, so a newer manifest rules it out.
        Ok(Some(manifest))
            if recorded_application_version(&manifest) == expected_version
                && manifest.version > attempted.replaced_manifest_version =>
        {
            BarrierWriteVerification::NeverLands
        }
        Ok(Some(_)) => BarrierWriteVerification::Unknown(
            "the manifest neither records the seal nor rules out a late write".to_owned(),
        ),
        Ok(None) => BarrierWriteVerification::Unknown("the manifest is missing".to_owned()),
        Err(error) => {
            BarrierWriteVerification::Unknown(format!("reading the manifest failed: {error}"))
        }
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

fn records_barrier_write(
    manifest: &Manifest,
    attempted: &AttemptedBarrierWrite,
    next_version: u32,
) -> bool {
    manifest.version_barrier.as_ref().is_some_and(|barrier| {
        barrier.application_version == next_version
            && barrier
                .application_version_seal_snapshot
                .as_ref()
                .and_then(|seal_snapshot| seal_snapshot.snapshot.as_ref())
                == Some(&attempted.snapshot)
    })
}

fn failure_of_snapshot_error(
    state: &CommitState,
    error: SnapshotError,
) -> ApplicationVersionSealFailure {
    match error {
        SnapshotError::Fenced { detail } => ApplicationVersionSealFailure::Fenced { detail },
        SnapshotError::Metadata(MetadataError::UnexpectedApplicationVersion {
            expected,
            recorded,
        }) => ApplicationVersionSealFailure::UnexpectedApplicationVersion { expected, recorded },
        SnapshotError::LeaseValidityExpired => ApplicationVersionSealFailure::LeaseValidityExpired,
        SnapshotError::NodeStopped => ApplicationVersionSealFailure::NodeStopped {
            detail: state.stop_reason().map_or_else(
                || "the applier lanes closed".to_owned(),
                |reason| reason.to_string(),
            ),
        },
        other => ApplicationVersionSealFailure::Snapshot(other),
    }
}
