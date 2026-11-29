// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use dexzd_apply::BehaviorVersion;
use dexzd_clock::WallClock;
use dexzd_cluster_metadata::{
    APPLICATION_VERSION_SEAL_FORMAT_VERSION, ClusterBootstrap, ClusterConfig, MetadataError,
    NodeConfig, bootstrap_or_validate, create_initial_manifest, read_cluster, read_manifest,
    validate_application_version_seal_snapshot,
};
use dexzd_object_store::{MANIFEST_OBJECT_KEY, ObjectStore};
use dexzd_protocol::dexzd::v1::{ApplicationVersionSealSnapshot, Manifest, SnapshotReference};

use crate::recovery::node_streams::NodeStreams;
use crate::recovery::{EngineStartError, describe_lost_ownership};

/// The validated cluster object and manifest that a starting node works with.
pub(crate) struct ClusterMetadata {
    pub(crate) cluster: ClusterBootstrap,
    pub(crate) manifest: Manifest,
    pub(crate) behavior_version: u32,
    /// The embedding application's recorded version; `None` for server-zd. An owner writes it.
    pub(crate) application_version: Option<u32>,
    /// This node's recorded log streams, checked against its configured identity.
    pub(crate) streams: NodeStreams,
}

/// How a node uses the cluster, which decides the application versions it accepts.
#[derive(Clone, Copy)]
enum ClusterAccess {
    /// Holds or takes the lease and writes records: the recorded version is its current one.
    Owner,
    /// Only applies the log, as a hot standby: any supported recorded version.
    Follower,
}

impl ClusterMetadata {
    /// Creates the cluster and manifest on first start; validates both on later starts.
    ///
    /// Rejects a node ID or incarnation that the manifest contradicts before the node takes a lease.
    pub(crate) async fn bootstrap_or_validate(
        object_store: &dyn ObjectStore,
        clock: &dyn WallClock,
        cluster_config: &ClusterConfig,
        node: &NodeConfig,
    ) -> Result<Self, EngineStartError> {
        let cluster = bootstrap_or_validate(object_store, clock, cluster_config).await?;
        let partition_count = cluster.cluster.partition_count;
        let manifest = match read_manifest(object_store).await? {
            Some(manifest) => manifest,
            None => {
                create_initial_manifest(
                    object_store,
                    clock,
                    partition_count,
                    node,
                    cluster.embedding_application.as_ref(),
                )
                .await?
            }
        };
        Self::validate(cluster, manifest, node, ClusterAccess::Owner)
    }

    /// Reads and validates the cluster object and manifest without creating either.
    ///
    /// Returns `None` while either is missing.
    pub(crate) async fn read_existing(
        object_store: &dyn ObjectStore,
        cluster_config: &ClusterConfig,
        node: &NodeConfig,
    ) -> Result<Option<Self>, EngineStartError> {
        let Some(cluster) = read_cluster(object_store, cluster_config).await? else {
            return Ok(None);
        };
        let Some(manifest) = read_manifest(object_store).await? else {
            return Ok(None);
        };
        Self::validate(cluster, manifest, node, ClusterAccess::Follower).map(Some)
    }

    /// Re-reads and validates the manifest, keeping the immutable cluster object.
    pub(crate) async fn read_current_manifest(
        &self,
        object_store: &dyn ObjectStore,
        node: &NodeConfig,
    ) -> Result<Self, EngineStartError> {
        let manifest = read_manifest(object_store)
            .await?
            .ok_or(MetadataError::Missing { key: "manifest" })?;
        Self::validate(
            self.cluster.clone(),
            manifest,
            node,
            ClusterAccess::Follower,
        )
    }

    /// Re-reads the manifest once `epoch` holds the lease, keeping the immutable cluster object.
    /// Fails if another epoch owns it.
    pub(crate) async fn read_under_lease(
        self,
        object_store: &dyn ObjectStore,
        node: &NodeConfig,
        epoch: u64,
    ) -> Result<Self, EngineStartError> {
        let manifest = read_manifest(object_store)
            .await?
            .ok_or(MetadataError::Missing { key: "manifest" })?;
        let metadata = Self::validate(self.cluster, manifest, node, ClusterAccess::Owner)?;
        if let Some(detail) = describe_lost_ownership(&metadata.manifest, &node.node_id, epoch) {
            return Err(MetadataError::LeaseLost {
                node_id: node.node_id.clone(),
                detail,
            }
            .into());
        }
        Ok(metadata)
    }

    fn validate(
        cluster: ClusterBootstrap,
        manifest: Manifest,
        node: &NodeConfig,
        access: ClusterAccess,
    ) -> Result<Self, EngineStartError> {
        let partition_count = cluster.cluster.partition_count;
        if manifest.partition_count != partition_count
            || manifest.partitions.len() != partition_count as usize
        {
            return Err(EngineStartError::InvalidMetadata {
                detail: format!(
                    "manifest records partition count {} and lists {} partitions, but the cluster \
                     object records {partition_count}",
                    manifest.partition_count,
                    manifest.partitions.len()
                ),
            });
        }
        if let Some(barrier) = &manifest.version_barrier {
            match &barrier.application_version_seal_snapshot {
                Some(seal_snapshot) => {
                    validate_application_version_seal_snapshot(seal_snapshot, partition_count)?;
                }
                // Only a seal raises the format, so a sealed manifest without its floor is damaged.
                None if cluster.embedding_application.is_some()
                    && barrier.format_version >= APPLICATION_VERSION_SEAL_FORMAT_VERSION =>
                {
                    return Err(MetadataError::InvalidMetadata {
                        key: MANIFEST_OBJECT_KEY,
                        detail: format!(
                            "the version barrier has format version {}, which only an \
                             application version seal writes, but records no seal snapshot",
                            barrier.format_version
                        ),
                    }
                    .into());
                }
                None => {}
            }
        }
        let behavior_version = manifest
            .version_barrier
            .as_ref()
            .map_or(BehaviorVersion::INITIAL.number(), |barrier| {
                barrier.behavior_version
            });
        let application_version = match &cluster.embedding_application {
            // The application's records carry no server-zd behavior version; its own barrier applies.
            Some(application) => Some(match access {
                ClusterAccess::Owner => application.check_written_version(&manifest)?,
                ClusterAccess::Follower => application.check_recorded_version(&manifest)?,
            }),
            None => {
                if behavior_version < BehaviorVersion::MINIMUM_SUPPORTED.number()
                    || behavior_version > BehaviorVersion::CURRENT.number()
                {
                    return Err(EngineStartError::UnsupportedBehaviorVersion {
                        barrier: behavior_version,
                        newest_supported: BehaviorVersion::CURRENT.number(),
                    });
                }
                None
            }
        };
        let streams = NodeStreams::from_manifest(&manifest, node)?;
        Ok(Self {
            cluster,
            manifest,
            behavior_version,
            application_version,
            streams,
        })
    }

    pub(crate) fn partition_count(&self) -> u32 {
        self.cluster.cluster.partition_count
    }

    pub(crate) fn cluster_id(&self) -> Result<[u8; 16], EngineStartError> {
        self.cluster
            .cluster
            .cluster_id
            .as_slice()
            .try_into()
            .map_err(|_| EngineStartError::InvalidMetadata {
                detail: "cluster ID must contain 16 bytes".to_owned(),
            })
    }

    /// Returns the newest snapshot of this node, when one covers every partition.
    pub(crate) fn node_snapshot(&self, node_id: &str) -> Option<&SnapshotReference> {
        let first = self.manifest.partitions.first()?.snapshot.as_ref()?;
        let is_complete = self.manifest.partitions.iter().all(|partition| {
            partition.snapshot.as_ref() == Some(first) && partition.owner_node_id == node_id
        });
        (is_complete && first.node_id == node_id).then_some(first)
    }

    /// Returns the snapshot of the last application version seal, absent before the first seal.
    pub(crate) fn application_version_seal_snapshot(
        &self,
    ) -> Option<&ApplicationVersionSealSnapshot> {
        self.manifest
            .version_barrier
            .as_ref()?
            .application_version_seal_snapshot
            .as_ref()
    }
}
