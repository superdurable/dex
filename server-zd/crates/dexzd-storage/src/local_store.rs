// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::path::Path;

use dexzd_keyspace::{ColumnFamily, PartitionId, decode_partition_meta_key, partition_meta_key};
use dexzd_protocol::dexzd::v1::{NodeMeta, PartitionMeta};
use prost::Message;
use uuid::Uuid;

pub type StorageResult<T> = Result<T, StorageError>;

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("RocksDB operation failed: {0}")]
    RocksDb(#[from] rocksdb::Error),
    #[error("object storage operation failed: {0}")]
    ObjectStore(#[from] dexzd_object_store::ObjectStoreError),
    #[error("local file operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("persistent message decode failed: {0}")]
    Decode(#[from] prost::DecodeError),
    #[error("invalid node ID: {0}")]
    NodeIdentifier(#[from] dexzd_keyspace::NodeIdentifierError),
    #[error("existing RocksDB at {path} has no node metadata")]
    MissingNodeMetadata { path: std::path::PathBuf },
    #[error("invalid range delete in {cf:?}: {start:?}..{end:?}")]
    InvalidRange {
        cf: ColumnFamily,
        start: Vec<u8>,
        end: Vec<u8>,
    },
    #[error("snapshot manifest already exists with different content at {key}")]
    SnapshotManifestConflict { key: String },
    #[error("snapshot file checksum mismatch at {key}")]
    SnapshotChecksumMismatch { key: String },
    #[error("snapshot object differs at {key}")]
    SnapshotObjectMismatch { key: String },
    #[error("snapshot manifest at {key} names another cluster")]
    SnapshotOfAnotherCluster { key: String },
    #[error("invalid local store content: {0}")]
    Invalid(String),
}

impl StorageError {
    /// Returns whether opening the store in `store_directory` failed on its contents:
    /// corruption, a missing file inside the directory, an incompatible format, or missing or
    /// undecodable node metadata.
    ///
    /// Returns `false` for other I/O failures, such as another process holding the RocksDB lock
    /// or a permission error, and for every other error.
    pub fn is_unusable_store_content(&self, store_directory: &Path) -> bool {
        match self {
            Self::RocksDb(error) => match error.kind() {
                rocksdb::ErrorKind::Corruption
                | rocksdb::ErrorKind::NotSupported
                | rocksdb::ErrorKind::InvalidArgument => true,
                rocksdb::ErrorKind::IOError => {
                    is_missing_store_file(error.as_ref(), store_directory)
                }
                _ => false,
            },
            Self::MissingNodeMetadata { .. } | Self::Decode(_) | Self::Invalid(_) => true,
            _ => false,
        }
    }
}

/// Returns whether a RocksDB I/O error `message` reports a missing file inside
/// `store_directory`, other than its lock file.
fn is_missing_store_file(message: &str, store_directory: &Path) -> bool {
    // rust-rocksdb exposes no PathNotFound subcode, only RocksDB's status text.
    const PATH_NOT_FOUND_PREFIX: &str = "IO error: No such file or directory: ";
    // A lock error may mean another live process uses the store, so it never matches.
    let is_lock_error = message.contains(&format!("{}/LOCK", store_directory.display()))
        || message.contains("While lock file")
        || message.contains("lock hold by current process")
        || message.contains("Resource temporarily unavailable");
    let store_file_prefix = format!("{}/", store_directory.display());
    !is_lock_error
        && message.starts_with(PATH_NOT_FOUND_PREFIX)
        && message.contains(&store_file_prefix)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanDirection {
    Forward,
    Reverse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOperation {
    Put {
        cf: ColumnFamily,
        key: Vec<u8>,
        value: Vec<u8>,
    },
    Delete {
        cf: ColumnFamily,
        key: Vec<u8>,
    },
    /// Deletes a key put once since its last deletion; see RocksDB SingleDelete.
    SingleDelete {
        cf: ColumnFamily,
        key: Vec<u8>,
    },
    DeleteRange {
        cf: ColumnFamily,
        start: Vec<u8>,
        end: Vec<u8>,
    },
}

#[derive(Debug, Default, Clone)]
pub struct WriteBatch {
    operations: Vec<WriteOperation>,
}

impl WriteBatch {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn put(&mut self, cf: ColumnFamily, key: impl Into<Vec<u8>>, value: impl Into<Vec<u8>>) {
        self.operations.push(WriteOperation::Put {
            cf,
            key: key.into(),
            value: value.into(),
        });
    }

    pub fn delete(&mut self, cf: ColumnFamily, key: impl Into<Vec<u8>>) {
        self.operations.push(WriteOperation::Delete {
            cf,
            key: key.into(),
        });
    }

    /// Deletes `key`, which was put exactly once since its last deletion and is never deleted
    /// with [`Self::delete`] or [`Self::delete_range`].
    pub fn single_delete(&mut self, cf: ColumnFamily, key: impl Into<Vec<u8>>) {
        self.operations.push(WriteOperation::SingleDelete {
            cf,
            key: key.into(),
        });
    }

    pub fn delete_range(
        &mut self,
        cf: ColumnFamily,
        start: impl Into<Vec<u8>>,
        end: impl Into<Vec<u8>>,
    ) {
        self.operations.push(WriteOperation::DeleteRange {
            cf,
            start: start.into(),
            end: end.into(),
        });
    }

    pub fn put_partition_meta(&mut self, meta: &PartitionMeta) -> StorageResult<()> {
        let partition = u16::try_from(meta.partition)
            .map_err(|_| StorageError::Invalid("partition exceeds u16 range".into()))?;
        self.put(
            ColumnFamily::PartitionMeta,
            partition_meta_key(PartitionId(partition)),
            meta.encode_to_vec(),
        );
        Ok(())
    }

    pub fn put_node_meta(&mut self, meta: &NodeMeta) {
        self.put(
            ColumnFamily::NodeMeta,
            b"node".to_vec(),
            meta.encode_to_vec(),
        );
    }

    pub fn operations(&self) -> &[WriteOperation] {
        &self.operations
    }
}

/// The first row of a bounded seek.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoundedSeek {
    /// The first row in the range.
    Found {
        /// Its key.
        key: Vec<u8>,
        /// Its value.
        value: Vec<u8>,
    },
    /// The range has no row.
    Exhausted,
    /// The seek skipped more deleted entries than allowed before finding a row.
    Incomplete,
}

pub trait LocalReadView: Send + Sync {
    fn get(&self, cf: ColumnFamily, key: &[u8]) -> StorageResult<Option<Vec<u8>>>;

    /// Returns the first row in `[start, end)`, giving up after skipping more than
    /// `max_skippable_entries` deleted entries. Stores without tombstones never give up.
    fn seek_first_bounded(
        &self,
        cf: ColumnFamily,
        start: &[u8],
        end: &[u8],
        _max_skippable_entries: u64,
    ) -> StorageResult<BoundedSeek> {
        let row = self
            .scan(cf, Some(start), Some(end), ScanDirection::Forward, 1)?
            .into_iter()
            .next();
        Ok(
            row.map_or(BoundedSeek::Exhausted, |(key, value)| BoundedSeek::Found {
                key,
                value,
            }),
        )
    }

    fn multi_get(&self, cf: ColumnFamily, keys: &[&[u8]]) -> StorageResult<Vec<Option<Vec<u8>>>> {
        keys.iter().map(|key| self.get(cf, key)).collect()
    }

    fn scan(
        &self,
        cf: ColumnFamily,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        direction: ScanDirection,
        limit: usize,
    ) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>>;

    fn scan_prefix(
        &self,
        cf: ColumnFamily,
        prefix: &[u8],
        direction: ScanDirection,
        limit: usize,
    ) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>> {
        let end = prefix_successor(prefix);
        let rows = self.scan(cf, Some(prefix), end.as_deref(), direction, limit)?;
        Ok(rows
            .into_iter()
            .filter(|(key, _)| key.starts_with(prefix))
            .collect())
    }

    fn partition_meta(&self, partition: PartitionId) -> StorageResult<Option<PartitionMeta>> {
        self.get(ColumnFamily::PartitionMeta, &partition_meta_key(partition))?
            .map(|bytes| PartitionMeta::decode(bytes.as_slice()).map_err(StorageError::from))
            .transpose()
    }

    fn node_meta(&self) -> StorageResult<Option<NodeMeta>> {
        self.get(ColumnFamily::NodeMeta, b"node")?
            .map(|bytes| NodeMeta::decode(bytes.as_slice()).map_err(StorageError::from))
            .transpose()
    }

    fn partition_metas(&self) -> StorageResult<Vec<PartitionMeta>> {
        self.scan(
            ColumnFamily::PartitionMeta,
            None,
            None,
            ScanDirection::Forward,
            usize::MAX,
        )?
        .into_iter()
        .map(|(key, value)| {
            let partition = decode_partition_meta_key(&key)
                .map_err(|error| StorageError::Invalid(error.to_string()))?;
            let meta = PartitionMeta::decode(value.as_slice())?;
            if meta.partition != u32::from(partition.0) {
                return Err(StorageError::Invalid(format!(
                    "partition metadata key/value mismatch for {}",
                    partition.0
                )));
            }
            Ok(meta)
        })
        .collect()
    }
}

pub trait LocalStore: LocalReadView + Send + Sync {
    fn write(&self, batch: WriteBatch) -> StorageResult<()>;
    fn consistent_view(&self) -> StorageResult<Box<dyn LocalReadView + Send + Sync + '_>>;

    fn put_partition_meta(&self, meta: &PartitionMeta) -> StorageResult<()> {
        let mut batch = WriteBatch::new();
        batch.put_partition_meta(meta)?;
        self.write(batch)
    }

    fn put_node_meta(&self, meta: &NodeMeta) -> StorageResult<()> {
        let mut batch = WriteBatch::new();
        batch.put_node_meta(meta);
        self.write(batch)
    }
}

/// What the node metadata of a new or restored local store records about it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalStoreIdentity {
    /// UUIDv7 that names the store's lineage.
    pub lineage_id: Uuid,
    /// `ClusterObject.cluster_id` of the cluster whose log the store applies.
    pub cluster_id: [u8; 16],
}

/// Returns the node metadata of a new store; `None` records no cluster.
pub(crate) fn new_node_meta(lineage_id: Uuid, cluster_id: Option<&[u8; 16]>) -> NodeMeta {
    NodeMeta {
        lineage_id: lineage_id.as_bytes().to_vec(),
        last_snapshot_number: 0,
        pending_hard_delete_uploads: Vec::new(),
        cluster_id: cluster_id
            .map(|cluster_id| cluster_id.to_vec())
            .unwrap_or_default(),
    }
}

fn prefix_successor(prefix: &[u8]) -> Option<Vec<u8>> {
    let mut end = prefix.to_vec();
    for index in (0..end.len()).rev() {
        if end[index] != u8::MAX {
            end[index] += 1;
            end.truncate(index + 1);
            return Some(end);
        }
    }
    None
}
