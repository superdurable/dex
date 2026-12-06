// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Local RocksDB state store for server-zd, including atomic batch writes, state views, and snapshot upload and restore.

mod directory_lock;
mod directory_tree_removal;
mod local_store;
mod memory_store;
mod rocksdb_store;
mod snapshot;
mod snapshot_temporary_directory;
mod state_comparison;

pub use directory_lock::{
    DirectoryLockHolder, is_directory_open_in_this_process, probe_directory_lock,
};
pub use directory_tree_removal::{
    ChildDirectory, DirectoryTreeRemoval, ParentDirectory, remove_directory_tree_on_parent_device,
};
pub use local_store::{
    BoundedSeek, LocalReadView, LocalStore, ScanDirection, StorageError, StorageResult, WriteBatch,
    WriteOperation,
};
pub use memory_store::InMemoryLocalStore;
pub use rocksdb_store::{RocksDbLocalStore, RocksDbStoreOptions};
pub use snapshot::{
    DEFAULT_SNAPSHOT_RETENTION, RestoredLocalStore, SnapshotIdentity, SnapshotSource,
    SnapshotUploadOptions, create_snapshot, restore_snapshot, restore_snapshot_with_lineage_id,
    retain_snapshots,
};
pub use state_comparison::{
    CanonicalizedStoreField, StateComparisonError, StateDifference, compare_store_views,
};

#[cfg(test)]
mod compaction_tests;
#[cfg(test)]
mod directory_lock_tests;
#[cfg(test)]
mod directory_tree_removal_tests;
#[cfg(test)]
mod snapshot_crash_tests;
#[cfg(test)]
mod snapshot_temporary_directory_tests;
#[cfg(test)]
mod snapshot_upload_options_tests;
#[cfg(test)]
mod tests;
