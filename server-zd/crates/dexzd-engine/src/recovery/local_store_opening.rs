// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use dexzd_object_store::ObjectStore;
use dexzd_protocol::dexzd::v1::{ApplicationVersionSealSnapshot, LogPosition, SnapshotReference};
use dexzd_storage::{
    InMemoryLocalStore, LocalReadView, LocalStore, LocalStoreIdentity, RestoredLocalStore,
    RocksDbLocalStore, RocksDbStoreOptions, StorageError, restore_snapshot_with_identity,
};
use uuid::{Uuid, Version};

use crate::blocking_work::BlockingWorkPlacement;
use crate::commit::EngineLocalStore;
use crate::recovery::EngineStartError;
use crate::recovery::node_streams::NodeStreams;

/// Separates the store directory name from the UUIDv7 of a set-aside copy.
const SET_ASIDE_INFIX: &str = ".discarded-";
/// Names a copy of another cluster's store; set-aside cleanup never deletes it.
const OTHER_CLUSTER_INFIX: &str = ".other-cluster-";

/// Where the node keeps its local state.
#[derive(Clone)]
pub enum LocalStoreConfig {
    /// RocksDB in `directory`. A missing, corrupt, or outdated store, or one that applied
    /// another cluster's log, is set aside and
    /// restored from the newest snapshot. Other open failures, such as a lock that another
    /// process holds, fail startup and leave the directory in place.
    ///
    /// A store of another cluster moves to `<directory>.other-cluster-<uuidv7>`, which cleanup
    /// never deletes.
    ///
    /// An unmarked store is reused only when it applied no batch or published the newest snapshot.
    RocksDb {
        /// Store directory; created when missing.
        directory: PathBuf,
        /// RocksDB tuning.
        options: RocksDbStoreOptions,
    },
    /// A new in-memory store restored from the newest snapshot, for simulations and tests.
    InMemory,
    /// A store an earlier simulated process left; one the retained log cannot update gives way
    /// to the newest snapshot.
    #[cfg(feature = "test-util")]
    ExistingForTest(Arc<EngineLocalStore>),
}

impl LocalStoreConfig {
    /// Returns whether `other` names the same store, such as the same RocksDB directory.
    ///
    /// RocksDB tuning is not compared: a store handed over keeps the options it was opened with.
    pub(crate) fn is_same_store(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::RocksDb { directory, .. },
                Self::RocksDb {
                    directory: other_directory,
                    ..
                },
            ) => directory == other_directory,
            (Self::InMemory, Self::InMemory) => true,
            #[cfg(feature = "test-util")]
            (Self::ExistingForTest(store), Self::ExistingForTest(other_store)) => {
                Arc::ptr_eq(store, other_store)
            }
            _ => false,
        }
    }

    /// Returns whether the store lives in a directory that only one open handle may use.
    pub(crate) fn has_directory(&self) -> bool {
        matches!(self, Self::RocksDb { .. })
    }
}

impl fmt::Debug for LocalStoreConfig {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RocksDb { directory, options } => formatter
                .debug_struct("RocksDb")
                .field("directory", directory)
                .field("options", options)
                .finish(),
            Self::InMemory => formatter.write_str("InMemory"),
            #[cfg(feature = "test-util")]
            Self::ExistingForTest(_) => formatter.write_str("ExistingForTest"),
        }
    }
}

/// What recovery needs to decide whether the local store can be reused.
pub(crate) struct LocalStoreRequirements<'a> {
    pub(crate) snapshot: Option<&'a SnapshotReference>,
    /// A store behind it restores `snapshot` instead of replaying records of an older version.
    pub(crate) application_version_seal_snapshot: Option<&'a ApplicationVersionSealSnapshot>,
    pub(crate) streams: &'a NodeStreams,
    pub(crate) partition_count: u32,
    /// Lineage of a store this start creates empty or restores from a snapshot.
    pub(crate) new_store_lineage_id: Uuid,
    /// The verified cluster; a store that recorded another one is never reused.
    pub(crate) cluster_id: [u8; 16],
}

impl LocalStoreRequirements<'_> {
    fn new_store_identity(&self) -> LocalStoreIdentity {
        LocalStoreIdentity {
            lineage_id: self.new_store_lineage_id,
            cluster_id: self.cluster_id,
        }
    }
}

/// Whether an existing local store applied this cluster's log, by its node metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StoreOwnership {
    /// It records the verified cluster of this start.
    Verified,
    /// It records no cluster, but its lineage published the node's newest snapshot.
    ProvenByLineage,
    /// It records no cluster and applied no batch, so it holds no cluster's state.
    ProvenEmpty,
    /// It records no cluster, and nothing proves which cluster's log it applied.
    Unproven,
    /// It records another cluster.
    OtherCluster,
}

/// The lowest applied batch over every partition, ordered by incarnation, then seq.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AppliedPosition {
    pub(crate) incarnation: u32,
    pub(crate) seq: u64,
    /// Epoch of that batch; see `PartitionMeta.applied_epoch`.
    pub(crate) epoch: u64,
}

/// Why the retained log may not bring a local store up to date.
enum ReplayObstacle {
    /// The store lacks records that the last application version seal snapshot covers.
    BehindApplicationVersionSeal(EngineStartError),
    /// The store is ahead of the metadata, or the log lacks batches the store needs.
    UnreplayableGap(EngineStartError),
}

impl ReplayObstacle {
    fn error(&self) -> &EngineStartError {
        match self {
            Self::BehindApplicationVersionSeal(error) | Self::UnreplayableGap(error) => error,
        }
    }

    fn into_error(self) -> EngineStartError {
        match self {
            Self::BehindApplicationVersionSeal(error) | Self::UnreplayableGap(error) => error,
        }
    }
}

/// A local store that the retained log can update.
pub(crate) struct OpenedLocalStore {
    pub(crate) store: Arc<EngineLocalStore>,
    /// UUIDv7 in the name of the copy that this start set aside, if any.
    pub(crate) set_aside_id: Option<Uuid>,
}

pub(crate) async fn open_local_store(
    config: &LocalStoreConfig,
    object_store: &dyn ObjectStore,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<OpenedLocalStore, EngineStartError> {
    let (store, set_aside_id) = match config {
        LocalStoreConfig::RocksDb { directory, options } => {
            open_rocksdb_store(directory, *options, object_store, requirements).await?
        }
        #[cfg(feature = "test-util")]
        LocalStoreConfig::ExistingForTest(store) => {
            match reusable_open_store(store, requirements)? {
                Some(store) => {
                    return Ok(OpenedLocalStore {
                        store,
                        set_aside_id: None,
                    });
                }
                None => (restore_in_memory(object_store, requirements).await?, None),
            }
        }
        LocalStoreConfig::InMemory => (restore_in_memory(object_store, requirements).await?, None),
    };
    // Only a manifest whose newest snapshot predates its seal leaves a restored store behind it.
    if let Some(obstacle) = find_replay_obstacle(&store, requirements)? {
        return Err(obstacle.into_error());
    }
    Ok(OpenedLocalStore {
        store: Arc::new(store),
        set_aside_id,
    })
}

/// Returns `store` when the retained log can update it, like a reopened RocksDB directory.
pub(crate) fn reusable_open_store(
    store: &Arc<EngineLocalStore>,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<Option<Arc<EngineLocalStore>>, EngineStartError> {
    let ownership = store_ownership(store.as_ref(), requirements)?;
    if !is_owned_store(ownership) {
        return Ok(None);
    }
    if let Some(other_node_id) =
        applied_node_other_than(store.as_ref(), &requirements.streams.node_id)?
    {
        tracing::warn!(
            other_node_id,
            "the existing local store applied another node's log; restoring the newest snapshot"
        );
        return Ok(None);
    }
    if requirements.snapshot.is_some()
        && lowest_applied_position(store.as_ref(), requirements.partition_count)?.is_none()
    {
        tracing::warn!(
            "a partition of the existing local store applied no batch; restoring the newest snapshot"
        );
        return Ok(None);
    }
    match find_replay_obstacle(store.as_ref(), requirements)? {
        None => {
            record_proven_cluster(store.as_ref(), ownership, &requirements.cluster_id)?;
            Ok(Some(Arc::clone(store)))
        }
        Some(obstacle) => {
            tracing::warn!(reason = %obstacle.error(), "the retained log cannot update the existing local store; restoring the newest snapshot");
            Ok(None)
        }
    }
}

/// Restores the newest snapshot into a new in-memory store, or returns an empty store.
async fn restore_in_memory(
    object_store: &dyn ObjectStore,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<RestoredLocalStore, EngineStartError> {
    Ok(match requirements.snapshot {
        Some(snapshot) => {
            let directory = std::env::temp_dir().join(format!("dexzd-restore-{}", Uuid::now_v7()));
            let restored = restore_snapshot_with_identity(
                object_store,
                &snapshot.manifest_key,
                &directory,
                RocksDbStoreOptions::default(),
                &requirements.new_store_identity(),
            )
            .await
            .map_err(snapshot_restore_error)?;
            if matches!(restored, RestoredLocalStore::Memory(_))
                && let Err(error) = std::fs::remove_dir_all(&directory)
            {
                tracing::warn!(path = %directory.display(), error = %error, "failed to remove snapshot restore directory");
            }
            restored
        }
        None => RestoredLocalStore::Memory(InMemoryLocalStore::with_identity(
            &requirements.new_store_identity(),
        )),
    })
}

/// Returns the start error of a failed snapshot restore; a snapshot of another cluster is
/// invalid metadata.
fn snapshot_restore_error(error: StorageError) -> EngineStartError {
    match error {
        StorageError::SnapshotOfAnotherCluster { key } => EngineStartError::InvalidMetadata {
            detail: format!("the node's snapshot {key} belongs to another cluster"),
        },
        error => error.into(),
    }
}

/// Opens the RocksDB store in `directory`, or sets it aside and rebuilds it.
///
/// Returns the store and the UUIDv7 of the copy set aside, if any. Returns
/// [`EngineStartError::LocalStoreUnavailable`] without renaming when opening fails for a reason
/// other than the store's contents.
async fn open_rocksdb_store(
    directory: &Path,
    options: RocksDbStoreOptions,
    object_store: &dyn ObjectStore,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<(RestoredLocalStore, Option<Uuid>), EngineStartError> {
    let mut set_aside_id = None;
    if is_nonempty_directory(directory)? {
        let mut set_aside_infix = SET_ASIDE_INFIX;
        let opened = match RocksDbLocalStore::open(directory, options) {
            Ok(store) => {
                let ownership = store_ownership(&store, requirements)?;
                Ok((store, ownership))
            }
            Err(error) => Err(error),
        };
        match opened {
            Ok((store, ownership)) if !is_owned_store(ownership) => {
                drop(store);
                // The copy keeps the other cluster's state for diagnosis.
                if ownership == StoreOwnership::OtherCluster {
                    set_aside_infix = OTHER_CLUSTER_INFIX;
                }
            }
            Ok((store, _))
                if requirements.snapshot.is_some()
                    && lowest_applied_position(&store, requirements.partition_count)?.is_none() =>
            {
                // Log cleanup may have deleted streams older than the oldest recorded one.
                tracing::warn!(
                    "a partition of the local store applied no batch; restoring the newest snapshot"
                );
            }
            Ok((store, ownership)) => match find_replay_obstacle(&store, requirements)? {
                None => {
                    record_proven_cluster(&store, ownership, &requirements.cluster_id)?;
                    return Ok((RestoredLocalStore::RocksDb(store), None));
                }
                // The copy may be the only evidence that object storage metadata went backwards.
                Some(ReplayObstacle::UnreplayableGap(
                    gap @ EngineStartError::InvalidMetadata { .. },
                )) => {
                    tracing::error!(gap = %gap, "the local store is newer than the recorded metadata; restoring the newest snapshot");
                }
                Some(obstacle) => {
                    tracing::warn!(reason = %obstacle.error(), "the retained log cannot update the local store; restoring the newest snapshot");
                }
            },
            Err(error) if error.is_unusable_store_content(directory) => {
                tracing::warn!(error = %error, "local store cannot be opened; restoring the newest snapshot");
            }
            Err(source) => {
                return Err(EngineStartError::LocalStoreUnavailable {
                    directory: directory.to_path_buf(),
                    source,
                });
            }
        }
        set_aside_id = Some(set_aside(directory, set_aside_infix)?);
    }
    let store = match requirements.snapshot {
        Some(snapshot) => restore_snapshot_with_identity(
            object_store,
            &snapshot.manifest_key,
            directory,
            options,
            &requirements.new_store_identity(),
        )
        .await
        .map_err(snapshot_restore_error)?,
        None => RestoredLocalStore::RocksDb(RocksDbLocalStore::open_with_new_store_identity(
            directory,
            options,
            &requirements.new_store_identity(),
        )?),
    };
    Ok((store, set_aside_id))
}

/// Returns whether `store` applied this cluster's log, for every start that may reuse a store.
///
/// A store records no cluster when an earlier release created it or rewrote its node metadata.
///
/// Lineage IDs are random, and a restore assigns a new one.
///
/// So ownership is proven only when the store applied no batch, or its lineage published this
/// cluster's newest snapshot.
fn store_ownership(
    store: &dyn LocalReadView,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<StoreOwnership, EngineStartError> {
    let Some(meta) = store.node_meta()? else {
        return Ok(StoreOwnership::Unproven);
    };
    let ownership = if !meta.cluster_id.is_empty() {
        if meta.cluster_id.as_slice() == requirements.cluster_id {
            StoreOwnership::Verified
        } else {
            StoreOwnership::OtherCluster
        }
    } else if requirements.snapshot.is_some_and(|snapshot| {
        !snapshot.lineage_id.is_empty() && snapshot.lineage_id == meta.lineage_id
    }) {
        StoreOwnership::ProvenByLineage
    } else if store
        .partition_metas()?
        .iter()
        .all(|partition_meta| partition_meta.applied.is_none())
    {
        StoreOwnership::ProvenEmpty
    } else {
        StoreOwnership::Unproven
    };
    Ok(ownership)
}

/// Returns whether a store of `ownership` may be reused, and logs why one may not.
fn is_owned_store(ownership: StoreOwnership) -> bool {
    match ownership {
        StoreOwnership::Verified
        | StoreOwnership::ProvenByLineage
        | StoreOwnership::ProvenEmpty => true,
        StoreOwnership::OtherCluster => {
            tracing::error!(
                "the existing local store applied another cluster's log; restoring the newest snapshot"
            );
            false
        }
        StoreOwnership::Unproven => {
            tracing::warn!(
                "the existing local store records no cluster and did not publish the node's newest \
                 snapshot; restoring the newest snapshot"
            );
            false
        }
    }
}

/// Records the verified `cluster_id` in a reused store that records none, for later starts.
fn record_proven_cluster(
    store: &dyn LocalStore,
    ownership: StoreOwnership,
    cluster_id: &[u8; 16],
) -> Result<(), EngineStartError> {
    if !matches!(
        ownership,
        StoreOwnership::ProvenByLineage | StoreOwnership::ProvenEmpty
    ) {
        return Ok(());
    }
    let Some(mut meta) = store.node_meta()? else {
        return Err(EngineStartError::InvalidMetadata {
            detail: "the local store lost its node metadata during the start".to_owned(),
        });
    };
    meta.cluster_id = cluster_id.to_vec();
    store.put_node_meta(&meta)?;
    tracing::info!("recorded the cluster in a local store that recorded none");
    Ok(())
}

/// Returns why `store` diverged from the log when a partition applied a batch past the recorded
/// end of a closed stream, and `None` otherwise. Only a store that followed a batch the log
/// does not hold has such a position.
fn find_position_past_closed_end(
    store: &dyn LocalReadView,
    streams: &NodeStreams,
) -> Result<Option<EngineStartError>, EngineStartError> {
    for meta in store.partition_metas()? {
        let Some(applied) = meta.applied else {
            continue;
        };
        if let Some(end_seq) = streams
            .segment(applied.incarnation)
            .and_then(|segment| segment.end_seq)
            && applied.seq > end_seq
        {
            return Ok(Some(EngineStartError::InvalidMetadata {
                detail: format!(
                    "partition {} applied seq {} of incarnation {}, past its recorded end {end_seq}",
                    meta.partition, applied.seq, applied.incarnation
                ),
            }));
        }
    }
    Ok(None)
}

/// Returns why the retained log may not bring `store` up to date, or `None` when it may.
///
/// Checks the application version seal floor first, then [`find_unreplayable_gap`].
fn find_replay_obstacle(
    store: &dyn LocalReadView,
    requirements: &LocalStoreRequirements<'_>,
) -> Result<Option<ReplayObstacle>, EngineStartError> {
    if let Some(behind) = find_partition_behind_application_version_seal(
        store,
        requirements.application_version_seal_snapshot,
    )? {
        return Ok(Some(ReplayObstacle::BehindApplicationVersionSeal(behind)));
    }
    Ok(
        find_unreplayable_gap(store, requirements.streams, requirements.partition_count)?
            .map(ReplayObstacle::UnreplayableGap),
    )
}

/// Returns why the retained log cannot bring `store` up to date, or `None` when it can.
pub(crate) fn find_unreplayable_gap(
    store: &dyn LocalReadView,
    streams: &NodeStreams,
    partition_count: u32,
) -> Result<Option<EngineStartError>, EngineStartError> {
    if let Some(divergence) = find_position_past_closed_end(store, streams)? {
        return Ok(Some(divergence));
    }
    let applied = lowest_applied_position(store, partition_count)?;
    let open_incarnation = streams.open_segment().incarnation;
    if let Some(applied) = applied
        && applied.incarnation > open_incarnation
    {
        return Ok(Some(EngineStartError::InvalidMetadata {
            detail: format!(
                "the local store applied incarnation {}, newer than the recorded incarnation \
                 {open_incarnation}",
                applied.incarnation
            ),
        }));
    }
    let segments = &streams.segments;
    // Cleanup drops older segments whole, so the rest of an unrecorded stream is gone.
    if let Some(applied) = applied
        && !segments
            .iter()
            .any(|segment| segment.incarnation == applied.incarnation)
    {
        return Ok(Some(EngineStartError::LogStreamDeleted {
            incarnation: applied.incarnation,
            resumes_at: applied.seq + 1,
            oldest_retained_incarnation: segments[0].incarnation,
        }));
    }
    for segment in segments {
        let resumes_at = match applied {
            Some(applied) if applied.incarnation > segment.incarnation => continue,
            Some(applied) if applied.incarnation == segment.incarnation => applied.seq + 1,
            _ => 1,
        };
        if resumes_at < segment.start_seq {
            return Ok(Some(EngineStartError::LogUnavailable {
                incarnation: segment.incarnation,
                first_retained_seq: segment.start_seq,
                resumes_at,
            }));
        }
    }
    Ok(None)
}

/// Returns why `store` lacks records that the last application version seal snapshot covers,
/// or `None` when every partition applied at least its sealed position or no seal exists.
///
/// The log may still hold those records, but they belong to the previous application version,
/// so only a snapshot may bring the store past them. A position of another node's stream
/// cannot be compared, so it counts as behind. Reading the manifest checked that the seal
/// snapshot holds one applied position per partition; a position without one also counts as
/// behind.
fn find_partition_behind_application_version_seal(
    store: &dyn LocalReadView,
    seal_snapshot: Option<&ApplicationVersionSealSnapshot>,
) -> Result<Option<EngineStartError>, EngineStartError> {
    let Some(seal_snapshot) = seal_snapshot else {
        return Ok(None);
    };
    let applied_positions: BTreeMap<u32, LogPosition> = store
        .partition_metas()?
        .into_iter()
        .filter_map(|meta| Some((meta.partition, meta.applied?)))
        .collect();
    for sealed in &seal_snapshot.partition_positions {
        let applied = applied_positions.get(&sealed.partition);
        let is_covered = match (applied, &sealed.applied) {
            (Some(applied), Some(sealed_position)) => {
                applied.node_id == sealed_position.node_id
                    && (applied.incarnation, applied.seq)
                        >= (sealed_position.incarnation, sealed_position.seq)
            }
            (None, _) | (_, None) => false,
        };
        if !is_covered {
            return Ok(Some(EngineStartError::InvalidMetadata {
                detail: format!(
                    "partition {} applied {}, behind {} that the last application version seal \
                     snapshot covers",
                    sealed.partition,
                    describe_log_position(applied),
                    describe_log_position(sealed.applied.as_ref())
                ),
            }));
        }
    }
    Ok(None)
}

fn describe_log_position(position: Option<&LogPosition>) -> String {
    position.map_or_else(
        || "no batch".to_owned(),
        |position| {
            format!(
                "seq {} of incarnation {} of node {}",
                position.seq, position.incarnation, position.node_id
            )
        },
    )
}

/// Returns a node other than `node_id` whose log a partition of `store` applied, if any.
fn applied_node_other_than(
    store: &dyn LocalReadView,
    node_id: &str,
) -> Result<Option<String>, EngineStartError> {
    Ok(store
        .partition_metas()?
        .into_iter()
        .filter_map(|meta| meta.applied)
        .map(|applied| applied.node_id)
        .find(|applied_node_id| applied_node_id != node_id))
}

/// Returns the lowest applied position over every partition, or `None` when a partition
/// applied nothing.
pub(crate) fn lowest_applied_position(
    store: &dyn LocalReadView,
    partition_count: u32,
) -> Result<Option<AppliedPosition>, EngineStartError> {
    let metas = store.partition_metas()?;
    if metas.len() < partition_count as usize {
        return Ok(None);
    }
    let mut lowest: Option<AppliedPosition> = None;
    for meta in &metas {
        let Some(applied) = &meta.applied else {
            return Ok(None);
        };
        let position = AppliedPosition {
            incarnation: applied.incarnation,
            seq: applied.seq,
            epoch: meta.applied_epoch,
        };
        if lowest.is_none_or(|lowest| {
            (position.incarnation, position.seq) < (lowest.incarnation, lowest.seq)
        }) {
            lowest = Some(position);
        }
    }
    Ok(lowest)
}

fn is_nonempty_directory(directory: &Path) -> Result<bool, EngineStartError> {
    if !directory.exists() {
        return Ok(false);
    }
    Ok(std::fs::read_dir(directory)?.next().transpose()?.is_some())
}

/// Renames `directory` to its set-aside sibling `<store><infix><uuidv7>`.
///
/// Returns the UUIDv7 in the new name.
fn set_aside(directory: &Path, infix: &str) -> Result<Uuid, EngineStartError> {
    let Some((parent, mut discarded_name)) = set_aside_location(directory, infix) else {
        return Err(EngineStartError::InvalidConfig {
            detail: format!(
                "local store directory {} has no final name to set aside",
                directory.display()
            ),
        });
    };
    let id = Uuid::now_v7();
    discarded_name.push(id.to_string());
    let discarded = parent.join(discarded_name);
    std::fs::rename(directory, &discarded)?;
    tracing::warn!(path = %discarded.display(), "set aside the previous local store");
    Ok(id)
}

/// Returns the directory that holds set-aside copies of `directory`, and their name prefix
/// `<store><infix>`, such as `<store>.discarded-`.
///
/// Returns `None` when `directory` has no final name, such as `/` or a path ending in `..`.
fn set_aside_location<'a>(directory: &'a Path, infix: &str) -> Option<(&'a Path, OsString)> {
    let mut prefix = directory.file_name()?.to_owned();
    prefix.push(infix);
    let parent = match directory.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    Some((parent, prefix))
}

/// Deletes set-aside stores of a RocksDB `config`, keeping `retained_count` newest with
/// `this_start_id` first; failures only log.
pub(crate) async fn delete_older_set_aside_stores(
    config: &LocalStoreConfig,
    retained_count: usize,
    this_start_id: Option<Uuid>,
    blocking_work: BlockingWorkPlacement,
) {
    let LocalStoreConfig::RocksDb { directory, .. } = config else {
        return;
    };
    let directory = directory.clone();
    let deleted = blocking_work
        .run(move || {
            delete_set_aside_stores_except_newest(&directory, retained_count, this_start_id);
        })
        .await;
    if let Err(failure) = deleted {
        tracing::warn!(error = %failure, "failed to delete older set-aside local stores");
    }
}

/// Deletes `<store>.discarded-<uuidv7>` siblings of `directory` except the newest `retained_count`.
/// The active store never matches: its name lacks the suffix.
fn delete_set_aside_stores_except_newest(
    directory: &Path,
    retained_count: usize,
    this_start_id: Option<Uuid>,
) {
    let Some((parent, prefix)) = set_aside_location(directory, SET_ASIDE_INFIX) else {
        return;
    };
    let Some(prefix) = prefix.to_str() else {
        tracing::warn!(path = %directory.display(), "cannot match set-aside stores of a local store without a UTF-8 name");
        return;
    };
    let mut set_aside_stores = match list_set_aside_stores(parent, prefix) {
        Ok(stores) => stores,
        Err(error) => {
            tracing::warn!(path = %parent.display(), error = %error, "failed to list set-aside local stores");
            return;
        }
    };
    let mut kept_count = retained_count;
    if retained_count > 0
        && let Some(this_start_id) = this_start_id
    {
        let listed_count = set_aside_stores.len();
        set_aside_stores.retain(|(id, _)| *id != this_start_id);
        if set_aside_stores.len() < listed_count {
            kept_count -= 1;
        }
    }
    // UUIDv7 bytes start with the creation time, so this sorts oldest first.
    set_aside_stores.sort_unstable_by_key(|(id, _)| *id);
    let deleted_count = set_aside_stores.len().saturating_sub(kept_count);
    for (_, path) in set_aside_stores.into_iter().take(deleted_count) {
        match std::fs::remove_dir_all(&path) {
            Ok(()) => tracing::info!(path = %path.display(), "deleted a set-aside local store"),
            Err(error) => {
                tracing::warn!(path = %path.display(), error = %error, "failed to delete a set-aside local store");
            }
        }
    }
}

/// Returns the UUIDv7 and path of every directory in `parent` named `<prefix><uuidv7>`, in
/// directory order, skipping entries that cannot be read.
///
/// Returns an I/O error only when `parent` cannot be listed.
fn list_set_aside_stores(
    parent: &Path,
    prefix: &str,
) -> Result<Vec<(Uuid, PathBuf)>, std::io::Error> {
    let mut stores = Vec::new();
    for entry in std::fs::read_dir(parent)? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(path = %parent.display(), error = %error, "skipped an unreadable entry while listing set-aside local stores");
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) => {
                tracing::warn!(path = %entry.path().display(), error = %error, "skipped an entry of unknown type while listing set-aside local stores");
                continue;
            }
        };
        // set_aside renames a directory, so files and symbolic links are someone else's.
        if !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(suffix) = file_name
            .to_str()
            .and_then(|name| name.strip_prefix(prefix))
        else {
            continue;
        };
        if let Some(id) = parse_set_aside_id(suffix) {
            stores.push((id, entry.path()));
        }
    }
    Ok(stores)
}

/// Returns the UUIDv7 that `set_aside` wrote as `suffix`, or `None` for any other text.
fn parse_set_aside_id(suffix: &str) -> Option<Uuid> {
    let Ok(id) = Uuid::try_parse(suffix) else {
        return None;
    };
    // try_parse also accepts simple, braced, and URN forms that set_aside never writes.
    let is_set_aside_form =
        id.get_version() == Some(Version::SortRand) && id.hyphenated().to_string() == suffix;
    is_set_aside_form.then_some(id)
}

/// A hot standby takeover reuses its store through [`reusable_open_store`], as a cold start does.
#[cfg(test)]
mod takeover_store_ownership_tests {
    use dexzd_protocol::dexzd::v1::{LogPosition, PartitionMeta};
    use dexzd_storage::WriteBatch;

    use super::*;

    const THIS_CLUSTER: [u8; 16] = [1; 16];
    const OTHER_CLUSTER: [u8; 16] = [2; 16];
    const NODE_ID: &str = "takeover-node";

    fn store_of(cluster_id: [u8; 16]) -> Arc<EngineLocalStore> {
        Arc::new(RestoredLocalStore::Memory(
            InMemoryLocalStore::with_identity(&LocalStoreIdentity {
                lineage_id: Uuid::now_v7(),
                cluster_id,
            }),
        ))
    }

    /// Clears the recorded cluster and applies one batch, as an earlier release's store would.
    fn mark_applied_by_an_earlier_release(store: &EngineLocalStore) {
        let mut node_meta = store
            .node_meta()
            .expect("node metadata reads")
            .expect("node metadata exists");
        node_meta.cluster_id.clear();
        store
            .put_node_meta(&node_meta)
            .expect("node metadata writes");
        let mut batch = WriteBatch::new();
        batch
            .put_partition_meta(&PartitionMeta {
                partition: 0,
                applied: Some(LogPosition {
                    node_id: NODE_ID.to_owned(),
                    incarnation: 1,
                    seq: 3,
                }),
                ..PartitionMeta::default()
            })
            .expect("partition metadata encodes");
        store.write(batch).expect("the batch writes");
    }

    fn streams() -> NodeStreams {
        NodeStreams {
            node_id: NODE_ID.to_owned(),
            segments: Vec::new(),
            serving_incarnation: 1,
        }
    }

    fn requirements<'a>(
        streams: &'a NodeStreams,
        snapshot: Option<&'a SnapshotReference>,
    ) -> LocalStoreRequirements<'a> {
        LocalStoreRequirements {
            snapshot,
            application_version_seal_snapshot: None,
            streams,
            partition_count: 1,
            new_store_lineage_id: Uuid::now_v7(),
            cluster_id: THIS_CLUSTER,
        }
    }

    #[test]
    fn a_takeover_never_reuses_a_store_of_another_cluster() {
        let streams = streams();
        let reused = reusable_open_store(&store_of(OTHER_CLUSTER), &requirements(&streams, None))
            .expect("the store reads");
        assert!(reused.is_none());
    }

    #[test]
    fn a_takeover_neither_reuses_nor_stamps_an_unmarked_store_without_proof() {
        let store = store_of(THIS_CLUSTER);
        mark_applied_by_an_earlier_release(&store);
        let snapshot_of_another_lineage = SnapshotReference {
            node_id: NODE_ID.to_owned(),
            lineage_id: Uuid::now_v7().as_bytes().to_vec(),
            snapshot_number: 1,
            manifest_key: String::new(),
        };
        let streams = streams();
        let reused = reusable_open_store(
            &store,
            &requirements(&streams, Some(&snapshot_of_another_lineage)),
        )
        .expect("the store reads");
        assert!(reused.is_none());
        let node_meta = store
            .node_meta()
            .expect("node metadata reads")
            .expect("node metadata exists");
        assert!(
            node_meta.cluster_id.is_empty(),
            "an unproven store is never stamped"
        );
    }
}
