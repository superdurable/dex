// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::Arc;

use dexzd_clock::WallClock;
use dexzd_cluster_metadata::{ManifestChange, MetadataError};
use dexzd_object_store::{ObjectStore, node_lease_object_key};
use dexzd_protocol::dexzd::v1::{Manifest, NodeLease};
use prost::Message;

use crate::commit::{CommitState, NodeStopReason};
use crate::recovery::describe_lost_ownership;
use crate::snapshots::SnapshotError;

/// Lets snapshot publication and cleanup act only while this process serves and owns the cluster.
pub(crate) struct OwnershipFence {
    pub(crate) object_store: Arc<dyn ObjectStore>,
    pub(crate) clock: Arc<dyn WallClock>,
    pub(crate) state: Arc<CommitState>,
    pub(crate) node_id: String,
    /// Epoch of this process.
    pub(crate) epoch: u64,
    /// The holder process ID that this process's node lease records.
    pub(crate) lease_holder_process_id: String,
}

impl OwnershipFence {
    /// Fails once the node stopped serving.
    pub(crate) fn ensure_serving(&self) -> Result<(), SnapshotError> {
        match self.state.stop_reason() {
            Some(_) => Err(SnapshotError::NodeStopped),
            None => Ok(()),
        }
    }

    /// Reads the node lease object and fails unless this process still holds it.
    ///
    /// Fails with [`SnapshotError::NodeStopped`], and stops the node, when the object names
    /// another node, epoch, or holder process, or when its expiry passed on the wall clock.
    /// Fails with the store's error when the read fails.
    pub(crate) async fn ensure_current_lease(&self) -> Result<(), SnapshotError> {
        self.ensure_serving()?;
        let lease_key = node_lease_object_key(&self.node_id);
        let lease = self.object_store.get(&lease_key).await?;
        let is_current = lease
            .map(|content| NodeLease::decode(content.bytes))
            .transpose()?
            .is_some_and(|lease| {
                // A successor's lease keeps the old epoch until it raises the manifest epoch.
                lease.node_id == self.node_id
                    && lease.epoch == self.epoch
                    && lease.holder_process_id == self.lease_holder_process_id
                    && lease.expires_at_unix_micros > self.clock.now_unix_micros()
            });
        if !is_current {
            self.state.stop(NodeStopReason::LeaseLost {
                detail: "snapshot cleanup or a seal snapshot no longer owns the node lease"
                    .to_owned(),
            });
            return Err(SnapshotError::NodeStopped);
        }
        self.ensure_serving()
    }

    /// Applies `edit` in the same conditional write that checks serving and epoch ownership.
    ///
    /// Returns the written manifest. Fails with [`SnapshotError::NodeStopped`] after the node
    /// stopped, and with [`SnapshotError::Fenced`] after another epoch took ownership, which
    /// also stops the node.
    pub(crate) async fn update_manifest<F>(&self, mut edit: F) -> Result<Manifest, SnapshotError>
    where
        F: FnMut(&mut Manifest) -> ManifestChange,
    {
        self.try_update_manifest(|manifest| Ok(edit(manifest)))
            .await
    }

    /// Like [`Self::update_manifest`], but `edit` may reject the manifest.
    ///
    /// Returns the written manifest, or the errors of [`Self::update_manifest`]. Returns the
    /// error of `edit` when it rejected the manifest of an attempt, without writing it.
    pub(crate) async fn try_update_manifest<F>(
        &self,
        mut edit: F,
    ) -> Result<Manifest, SnapshotError>
    where
        F: FnMut(&mut Manifest) -> Result<ManifestChange, SnapshotError>,
    {
        let mut rejection = None;
        let result = dexzd_cluster_metadata::update_manifest(
            self.object_store.as_ref(),
            self.clock.as_ref(),
            |manifest| {
                if self.state.stop_reason().is_some() {
                    rejection = Some(SnapshotError::NodeStopped);
                } else if let Some(detail) =
                    describe_lost_ownership(manifest, &self.node_id, self.epoch)
                {
                    rejection = Some(SnapshotError::Fenced { detail });
                } else {
                    match edit(manifest) {
                        Ok(change) => return Ok(change),
                        Err(error) => rejection = Some(error),
                    }
                }
                Err(MetadataError::LeaseLost {
                    node_id: self.node_id.clone(),
                    detail: "the manifest update was rejected".to_owned(),
                })
            },
        )
        .await;
        match rejection {
            Some(SnapshotError::Fenced { detail }) => {
                tracing::error!(detail = %detail, "another epoch owns the cluster");
                self.state.stop(NodeStopReason::Fenced);
                Err(SnapshotError::Fenced { detail })
            }
            Some(rejection) => Err(rejection),
            None => Ok(result?),
        }
    }
}
