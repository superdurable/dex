// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Node startup: cluster metadata, local store, log replay, and runtime rebuild hooks.

mod cluster_metadata;
mod engine_command_and_effect_hooks;
mod local_store_opening;
mod log_replay;
mod node_streams;
mod search_order_rebuild;
mod startup_read_retry;

pub use engine_command_and_effect_hooks::{
    CommittedCommandSink, EngineCommandAndEffectHooks, EngineServices, PartitionEffectRebuildError,
    PartitionEffectRebuilder,
};
pub use local_store_opening::LocalStoreConfig;
pub use log_replay::RecoveryConfig;

pub(crate) use cluster_metadata::ClusterMetadata;
pub(crate) use local_store_opening::{
    LocalStoreRequirements, OpenedLocalStore, delete_leftover_snapshot_checkpoints,
    delete_older_set_aside_stores, find_unreplayable_gap, lowest_applied_position,
    open_local_store, reusable_open_store,
};
pub(crate) use log_replay::LogReplay;
pub(crate) use node_streams::{NodeStreams, describe_lost_ownership};
pub(crate) use search_order_rebuild::rebuild_search_order_indexes;
pub(crate) use startup_read_retry::StartupReadRetryStore;

use dexzd_cluster_metadata::MetadataError;

use crate::commit::NodeStopReason;

/// Why an engine node could not start.
#[derive(Debug, thiserror::Error)]
pub enum EngineStartError {
    /// Cluster metadata could not be read, created, or validated.
    #[error("cluster metadata: {0}")]
    Metadata(#[from] dexzd_cluster_metadata::MetadataError),
    /// The configured node ID differs from the node that owns the cluster's partitions.
    #[error(
        "configured node ID {configured:?} differs from node {recorded:?}, which owns partition \
         {partition}; a cluster runs one node, so start it with node ID {recorded:?}"
    )]
    NodeIdentityMismatch {
        /// Node ID in the node configuration.
        configured: String,
        /// Node ID that the manifest records as the partition owner.
        recorded: String,
        /// First partition owned by the recorded node.
        partition: u32,
    },
    /// The configured incarnation precedes the newest incarnation recorded for this node.
    #[error(
        "configured incarnation {configured} of node {node_id:?} precedes its recorded \
         incarnation {newest_recorded}; configure {newest_recorded} to continue that log stream \
         or a larger value to start a new one"
    )]
    IncarnationRegressed {
        /// This node's ID.
        node_id: String,
        /// Incarnation in the node configuration.
        configured: u32,
        /// Newest incarnation of this node that the manifest records.
        newest_recorded: u32,
    },
    /// Cluster metadata contradicts this node's configuration.
    #[error("invalid cluster metadata: {detail}")]
    InvalidMetadata {
        /// What is inconsistent.
        detail: String,
    },
    /// The version barrier requires a newer binary.
    #[error("version barrier {barrier} is newer than supported version {newest_supported}")]
    UnsupportedBehaviorVersion {
        /// Behavior version in the manifest barrier.
        barrier: u32,
        /// Newest version this binary applies.
        newest_supported: u32,
    },
    /// The local store could not be opened, restored, or read.
    #[error("local store: {0}")]
    Storage(#[from] dexzd_storage::StorageError),
    /// Local file handling failed.
    #[error("local store directory: {0}")]
    Io(#[from] std::io::Error),
    /// The local store failed to open for a reason other than its contents; it stays in place.
    #[error(
        "local store {directory} cannot be opened and was left in place: {source}; if no other \
         process uses it, stop the node, move or delete {directory}, and restart to rebuild it \
         from object storage",
        directory = .directory.display()
    )]
    LocalStoreUnavailable {
        /// The configured store directory.
        directory: std::path::PathBuf,
        /// Why opening it failed.
        source: dexzd_storage::StorageError,
    },
    /// The log stream could not be recovered.
    #[error("log stream recovery: {0}")]
    Log(#[from] dexzd_log::LogError),
    /// The local store and snapshot are older than the oldest retained log batch.
    #[error(
        "log batches of incarnation {incarnation} before {first_retained_seq} were deleted; local \
         state resumes at {resumes_at}"
    )]
    LogUnavailable {
        /// Incarnation of the log stream that lacks the batches.
        incarnation: u32,
        /// Oldest retained batch seq.
        first_retained_seq: u64,
        /// First batch seq the local state needs.
        resumes_at: u64,
    },
    /// The local store needs batches of a log stream that log cleanup already deleted.
    #[error(
        "the log stream of incarnation {incarnation} was deleted; local state resumes at seq \
         {resumes_at} of it, and the oldest retained incarnation is {oldest_retained_incarnation}"
    )]
    LogStreamDeleted {
        /// Incarnation of the deleted log stream.
        incarnation: u32,
        /// First batch seq of that stream the local state needs.
        resumes_at: u64,
        /// Oldest incarnation of this node that the manifest still records.
        oldest_retained_incarnation: u32,
    },
    /// A partition runtime could not be rebuilt.
    #[error(transparent)]
    PartitionEffectRebuild(#[from] PartitionEffectRebuildError),
    /// The node stopped during startup.
    #[error("the node stopped during startup: {reason}")]
    Stopped {
        /// Why it stopped.
        reason: NodeStopReason,
    },
    /// Startup failed and its lease release also failed.
    #[error("startup failed: {start}; releasing its lease also failed: {detail}")]
    FailedStartLeaseRelease {
        /// Original startup error.
        start: Box<EngineStartError>,
        /// Lease release failure.
        detail: String,
    },
    /// The configuration is invalid.
    #[error("invalid engine configuration: {detail}")]
    InvalidConfig {
        /// What is invalid.
        detail: String,
    },
}

impl EngineStartError {
    /// Returns whether this is a configuration error the current standby cannot resolve by retrying.
    ///
    /// Returns `true` when the node configuration contradicts the cluster object or manifest,
    /// such as a partition count or node ID mismatch, or is invalid on its own. Also returns `true`
    /// when a hot standby follows another cluster's log; a process restart rereads that cluster.
    /// Returns `false` for object storage, lease, local store, and other errors that a retry may
    /// clear.
    pub fn is_configuration_error(&self) -> bool {
        match self {
            Self::NodeIdentityMismatch { .. }
            | Self::IncarnationRegressed { .. }
            | Self::UnsupportedBehaviorVersion { .. }
            | Self::InvalidConfig { .. } => true,
            Self::Metadata(error) => matches!(
                error,
                MetadataError::ClusterMismatch { .. }
                    | MetadataError::PartitionCountMismatch { .. }
                    | MetadataError::InvalidNodeIdentifier(_)
                    | MetadataError::InvalidConfig { .. }
            ),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use dexzd_object_store::{ObjectStoreError, ObjectStoreErrorKind, ObjectStoreOperation};

    use super::*;

    #[test]
    fn a_partition_count_mismatch_is_a_configuration_error() {
        let mismatch = EngineStartError::Metadata(MetadataError::PartitionCountMismatch {
            configured: 32,
            stored: 1024,
        });
        assert!(mismatch.is_configuration_error());
        let missing_manifest =
            EngineStartError::Metadata(MetadataError::Missing { key: "manifest" });
        assert!(!missing_manifest.is_configuration_error());
    }

    #[test]
    fn object_storage_and_lease_errors_are_not_configuration_errors() {
        let storage = EngineStartError::Metadata(MetadataError::Store(ObjectStoreError::new(
            ObjectStoreOperation::Get,
            "cluster",
            ObjectStoreErrorKind::Transient,
            "service unavailable",
        )));
        assert!(!storage.is_configuration_error());
        let lease_release = EngineStartError::Metadata(MetadataError::LeaseRelease {
            detail: "the object store timed out".to_owned(),
        });
        assert!(!lease_release.is_configuration_error());
        let stopped = EngineStartError::Stopped {
            reason: NodeStopReason::Shutdown,
        };
        assert!(!stopped.is_configuration_error());
    }
}
