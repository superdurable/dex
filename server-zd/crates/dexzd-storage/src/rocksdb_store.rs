// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::Instant;

use dexzd_keyspace::ColumnFamily;
use rocksdb::{
    BlockBasedOptions, Cache, ColumnFamilyDescriptor, CompactOptions, DB, DBCompressionType,
    Direction, FlushOptions, IteratorMode, Options, ReadOptions, Snapshot, WriteOptions,
};

use uuid::Uuid;

use crate::directory_lock::{OpenDirectory, register_open_directory};
use crate::local_store::{
    BoundedSeek, LocalReadView, LocalStore, ScanDirection, StorageError, StorageResult, WriteBatch,
    WriteOperation, new_node_meta,
};

/// Old RocksDB info logs kept; every open and every full info log starts a new one.
pub(crate) const INFO_LOG_FILES_KEPT: usize = 3;
/// Size at which RocksDB starts a new info log.
const INFO_LOG_FILE_MAX_BYTES: usize = 8 * 1024 * 1024;
/// Consecutive PartitionIndex entries a file's deletion counter looks at.
const PARTITION_INDEX_DELETION_WINDOW: usize = 128 * 1024;
/// Deletions within one window that mark a PartitionIndex file for compaction.
const PARTITION_INDEX_DELETION_TRIGGER: usize = 32 * 1024;
/// Consecutive History or Value entries a file's deletion counter looks at.
const OFFLOADED_HISTORY_DELETION_WINDOW: usize = 16 * 1024;
/// Deletions within one window that mark a History or Value file for compaction.
const OFFLOADED_HISTORY_DELETION_TRIGGER: usize = 4 * 1024;
/// Deletion share marking a Value file for compaction; above one half, so steady flushes await L0.
const VALUE_DELETION_RATIO: f64 = 0.8;
/// Garbage share of the oldest Value blob files that forces a compaction relocating their live blobs.
const VALUE_BLOB_GC_FORCE_THRESHOLD: f64 = 0.5;
/// Largest Value blob file; the default age cutoff never collects a store's last three files.
pub(crate) const VALUE_BLOB_FILE_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct RocksDbStoreOptions {
    /// Shared LRU block-cache capacity across all column families; defaults to 128 MiB.
    pub block_cache_bytes: usize,
    /// Minimum size for a Value to use BlobDB; defaults to 64 KiB.
    pub blob_min_value_bytes: u64,
    /// Defaults to 256 MiB; total size of write-ahead log files that RocksDB keeps. Must be
    /// positive.
    pub max_total_wal_bytes: u64,
    /// Defaults to 64 MiB, the RocksDB default; size of one memtable of each column family.
    pub write_buffer_bytes: usize,
    /// Defaults to 2, the RocksDB default; most flushes and compactions that run at once.
    pub max_background_jobs: i32,
    /// Defaults to 1, the RocksDB default; number of threads one compaction may split into.
    pub max_subcompactions: u32,
}

impl Default for RocksDbStoreOptions {
    fn default() -> Self {
        Self {
            block_cache_bytes: 128 * 1024 * 1024,
            blob_min_value_bytes: 64 * 1024,
            max_total_wal_bytes: 256 * 1024 * 1024,
            write_buffer_bytes: 64 * 1024 * 1024,
            max_background_jobs: 2,
            max_subcompactions: 1,
        }
    }
}

pub struct RocksDbLocalStore {
    db: Arc<DB>,
    path: PathBuf,
    compaction: Mutex<Option<BackgroundCompaction>>,
    /// Unregisters the directory after the database above closes, since fields drop in order.
    _open_directory: OpenDirectory,
}

/// A compaction thread of [`RocksDbLocalStore::start_background_compaction`].
struct BackgroundCompaction {
    is_cancelled: Arc<AtomicBool>,
    thread: JoinHandle<()>,
}

impl RocksDbLocalStore {
    pub fn open(path: impl AsRef<Path>, options: RocksDbStoreOptions) -> StorageResult<Self> {
        Self::open_with_new_store_lineage_id(path, options, Uuid::now_v7())
    }

    /// Opens the store like [`Self::open`]; a new store's node metadata names `lineage_id`.
    pub fn open_with_new_store_lineage_id(
        path: impl AsRef<Path>,
        options: RocksDbStoreOptions,
        lineage_id: Uuid,
    ) -> StorageResult<Self> {
        let is_new_store = !path.as_ref().exists()
            || std::fs::read_dir(path.as_ref())?
                .next()
                .transpose()?
                .is_none();
        let mut db_options = Options::default();
        db_options.create_if_missing(true);
        db_options.create_missing_column_families(true);
        db_options.set_max_total_wal_size(options.max_total_wal_bytes);
        db_options.set_max_background_jobs(options.max_background_jobs);
        db_options.set_max_subcompactions(options.max_subcompactions);
        // Snapshot checkpoints log every file they link, so unbounded info logs outgrow the data.
        db_options.set_max_log_file_size(INFO_LOG_FILE_MAX_BYTES);
        db_options.set_keep_log_file_num(INFO_LOG_FILES_KEPT);
        // Registered before the open, so a concurrent lock probe sees this process as the holder.
        let open_directory = register_open_directory(path.as_ref())?;
        let db = DB::open_cf_descriptors(
            &db_options,
            path.as_ref(),
            column_family_descriptors(options),
        )?;
        let store = Self {
            db: Arc::new(db),
            path: path.as_ref().to_path_buf(),
            compaction: Mutex::new(None),
            _open_directory: open_directory,
        };
        if store.node_meta()?.is_none() {
            if !is_new_store {
                return Err(StorageError::MissingNodeMetadata {
                    path: path.as_ref().to_path_buf(),
                });
            }
            store.put_node_meta(&new_node_meta(lineage_id))?;
        }
        Ok(store)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Deletes checkpoints that crashed snapshots of this store left, stopping at `deadline`.
    ///
    /// Call it before this handle's first snapshot. The deadline is checked between file system
    /// calls, so a slow call can pass it. Failures only log; a later call continues.
    pub fn delete_leftover_snapshot_checkpoints(&self, deadline: Instant) {
        crate::snapshot_temporary_directory::delete_leftover_snapshot_checkpoints(
            &self.path, deadline,
        );
    }

    /// Compacts every column family on a background thread, unless a compaction is running.
    ///
    /// Returns an I/O error when the thread cannot be started.
    pub fn start_background_compaction(&self) -> StorageResult<()> {
        let mut compaction = self
            .compaction
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if compaction
            .as_ref()
            .is_some_and(|running| !running.thread.is_finished())
        {
            return Ok(());
        }
        if let Some(finished) = compaction.take() {
            finished.join();
        }
        let db = self.db.clone();
        let is_cancelled = Arc::new(AtomicBool::new(false));
        let thread_cancelled = is_cancelled.clone();
        let thread = std::thread::Builder::new()
            .name("dexzd-store-compaction".to_owned())
            .spawn(move || compact_column_families(&db, &thread_cancelled))?;
        *compaction = Some(BackgroundCompaction {
            is_cancelled,
            thread,
        });
        Ok(())
    }

    /// Flushes the memtable of `cf` to a table file.
    #[cfg(test)]
    pub(crate) fn flush_for_test(&self, cf: ColumnFamily) -> StorageResult<()> {
        let handle = self
            .db
            .cf_handle(cf.name())
            .expect("every column family is opened");
        Ok(self.db.flush_cf(handle)?)
    }

    #[cfg(test)]
    pub(crate) fn is_compacting_for_test(&self) -> bool {
        self.compaction
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_some_and(|running| !running.thread.is_finished())
    }

    pub(crate) fn checkpoint(&self, directory: &Path) -> StorageResult<()> {
        rocksdb::checkpoint::Checkpoint::new(&self.db)?.create_checkpoint(directory)?;
        Ok(())
    }

    pub(crate) fn open_checkpoint_read_view(
        directory: &Path,
    ) -> StorageResult<RocksCheckpointView> {
        let db = DB::open_cf_descriptors_read_only(
            &Options::default(),
            directory,
            column_family_descriptors(RocksDbStoreOptions {
                block_cache_bytes: 1024 * 1024,
                ..RocksDbStoreOptions::default()
            }),
            false,
        )?;
        Ok(RocksCheckpointView { db })
    }

    fn cf_handle(&self, cf: ColumnFamily) -> &impl rocksdb::AsColumnFamilyRef {
        self.db
            .cf_handle(cf.name())
            .expect("all column families are opened")
    }
}

impl Drop for RocksDbLocalStore {
    fn drop(&mut self) {
        let compaction = self
            .compaction
            .get_mut()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        let Some(compaction) = compaction else {
            return;
        };
        if !compaction.thread.is_finished() {
            compaction.is_cancelled.store(true, Ordering::SeqCst);
            // Aborts the running compaction; the store closes next, so background work is done.
            self.db.cancel_all_background_work(true);
        }
        compaction.join();
    }
}

impl BackgroundCompaction {
    fn join(self) {
        if self.thread.join().is_err() {
            tracing::error!("the local store compaction thread panicked");
        }
    }
}

/// Flushes every column family, then compacts them in turn until all are done or `is_cancelled`
/// is set.
fn compact_column_families(db: &DB, is_cancelled: &AtomicBool) {
    let started = Instant::now();
    let handles: Vec<_> = ColumnFamily::ALL
        .into_iter()
        .map(|cf| {
            db.cf_handle(cf.name())
                .expect("all column families are opened")
        })
        .collect();
    // One flush of all memtables releases the write-ahead log before the slower rewrites.
    if let Err(error) = db.flush_cfs_opt(&handles, &FlushOptions::default()) {
        tracing::warn!(%error, "could not flush the local store before compacting it");
    }
    let mut options = CompactOptions::default();
    // Lets automatic compactions keep running while serving writes.
    options.set_exclusive_manual_compaction(false);
    for handle in handles {
        if is_cancelled.load(Ordering::SeqCst) {
            break;
        }
        db.compact_range_cf_opt(handle, None::<&[u8]>, None::<&[u8]>, &options);
    }
    let elapsed_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    if is_cancelled.load(Ordering::SeqCst) {
        tracing::info!(elapsed_ms, "stopped compacting the local store");
    } else {
        tracing::info!(elapsed_ms, "compacted the local store");
    }
}

impl LocalReadView for RocksDbLocalStore {
    fn get(&self, cf: ColumnFamily, key: &[u8]) -> StorageResult<Option<Vec<u8>>> {
        Ok(self.db.get_cf(self.cf_handle(cf), key)?)
    }

    fn scan(
        &self,
        cf: ColumnFamily,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        direction: ScanDirection,
        limit: usize,
    ) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>> {
        scan_rocksdb(
            self.db.iterator_cf_opt(
                self.cf_handle(cf),
                read_options(start, end),
                iterator_mode(start, end, direction),
            ),
            start,
            end,
            direction,
            limit,
        )
    }
}

impl LocalStore for RocksDbLocalStore {
    fn write(&self, batch: WriteBatch) -> StorageResult<()> {
        let mut rocks_batch = rocksdb::WriteBatch::default();
        for operation in batch.operations() {
            match operation {
                WriteOperation::Put { cf, key, value } => {
                    rocks_batch.put_cf(self.cf_handle(*cf), key, value)
                }
                WriteOperation::Delete { cf, key } => {
                    rocks_batch.delete_cf(self.cf_handle(*cf), key)
                }
                WriteOperation::SingleDelete { cf, key } => {
                    rocks_batch.single_delete_cf(self.cf_handle(*cf), key)
                }
                WriteOperation::DeleteRange { cf, start, end } => {
                    if start >= end {
                        return Err(StorageError::InvalidRange {
                            cf: *cf,
                            start: start.clone(),
                            end: end.clone(),
                        });
                    }
                    rocks_batch.delete_range_cf(self.cf_handle(*cf), start, end);
                }
            }
        }
        let mut options = WriteOptions::default();
        options.disable_wal(false);
        self.db.write_opt(rocks_batch, &options)?;
        Ok(())
    }

    fn consistent_view(&self) -> StorageResult<Box<dyn LocalReadView + Send + Sync + '_>> {
        Ok(Box::new(RocksView {
            store: self,
            snapshot: self.db.snapshot(),
        }))
    }
}

struct RocksView<'a> {
    store: &'a RocksDbLocalStore,
    snapshot: Snapshot<'a>,
}

impl LocalReadView for RocksView<'_> {
    fn get(&self, cf: ColumnFamily, key: &[u8]) -> StorageResult<Option<Vec<u8>>> {
        Ok(self.snapshot.get_cf(self.store.cf_handle(cf), key)?)
    }

    fn seek_first_bounded(
        &self,
        cf: ColumnFamily,
        start: &[u8],
        end: &[u8],
        max_skippable_entries: u64,
    ) -> StorageResult<BoundedSeek> {
        let mut options = read_options(Some(start), Some(end));
        options.set_max_skippable_internal_keys(max_skippable_entries);
        let mut iterator = self
            .snapshot
            .raw_iterator_cf_opt(self.store.cf_handle(cf), options);
        iterator.seek(start);
        if let (Some(key), Some(value)) = (iterator.key(), iterator.value()) {
            return Ok(BoundedSeek::Found {
                key: key.to_vec(),
                value: value.to_vec(),
            });
        }
        match iterator.status() {
            Ok(()) => Ok(BoundedSeek::Exhausted),
            Err(error) if error.kind() == rocksdb::ErrorKind::Incomplete => {
                Ok(BoundedSeek::Incomplete)
            }
            Err(error) => Err(error.into()),
        }
    }

    fn scan(
        &self,
        cf: ColumnFamily,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        direction: ScanDirection,
        limit: usize,
    ) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>> {
        scan_rocksdb(
            self.snapshot.iterator_cf_opt(
                self.store.cf_handle(cf),
                read_options(start, end),
                iterator_mode(start, end, direction),
            ),
            start,
            end,
            direction,
            limit,
        )
    }
}

pub(crate) struct RocksCheckpointView {
    db: DB,
}

impl LocalReadView for RocksCheckpointView {
    fn get(&self, cf: ColumnFamily, key: &[u8]) -> StorageResult<Option<Vec<u8>>> {
        let handle = self
            .db
            .cf_handle(cf.name())
            .expect("checkpoint column family exists");
        Ok(self.db.get_cf(handle, key)?)
    }

    fn scan(
        &self,
        cf: ColumnFamily,
        start: Option<&[u8]>,
        end: Option<&[u8]>,
        direction: ScanDirection,
        limit: usize,
    ) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>> {
        let handle = self
            .db
            .cf_handle(cf.name())
            .expect("checkpoint column family exists");
        scan_rocksdb(
            self.db.iterator_cf_opt(
                handle,
                read_options(start, end),
                iterator_mode(start, end, direction),
            ),
            start,
            end,
            direction,
            limit,
        )
    }
}

fn column_family_descriptors(options: RocksDbStoreOptions) -> Vec<ColumnFamilyDescriptor> {
    let cache = Cache::new_lru_cache(options.block_cache_bytes);
    ColumnFamily::ALL
        .into_iter()
        .map(|cf| {
            let mut cf_options = Options::default();
            cf_options.set_compression_type(DBCompressionType::Lz4);
            cf_options.set_write_buffer_size(options.write_buffer_bytes);
            let mut block_options = BlockBasedOptions::default();
            block_options.set_block_cache(&cache);
            cf_options.set_block_based_table_factory(&block_options);
            if cf == ColumnFamily::PartitionIndex {
                // Drained task queues leave dense tombstone runs; compact such files early.
                cf_options.add_compact_on_deletion_collector_factory(
                    PARTITION_INDEX_DELETION_WINDOW,
                    PARTITION_INDEX_DELETION_TRIGGER,
                    0.0,
                );
            }
            if matches!(cf, ColumnFamily::History | ColumnFamily::Value) {
                // Offload deletes uploaded history in runs; compact files full of its tombstones.
                cf_options.add_compact_on_deletion_collector_factory(
                    OFFLOADED_HISTORY_DELETION_WINDOW,
                    OFFLOADED_HISTORY_DELETION_TRIGGER,
                    if cf == ColumnFamily::Value {
                        VALUE_DELETION_RATIO
                    } else {
                        0.0
                    },
                );
            }
            if cf == ColumnFamily::Value {
                cf_options.set_enable_blob_files(true);
                cf_options.set_min_blob_size(options.blob_min_value_bytes);
                cf_options.set_enable_blob_gc(true);
                cf_options.set_blob_gc_force_threshold(VALUE_BLOB_GC_FORCE_THRESHOLD);
                cf_options.set_blob_file_size(VALUE_BLOB_FILE_BYTES);
            }
            ColumnFamilyDescriptor::new(cf.name(), cf_options)
        })
        .collect()
}

fn read_options(start: Option<&[u8]>, end: Option<&[u8]>) -> ReadOptions {
    let mut options = ReadOptions::default();
    if let Some(start) = start {
        options.set_iterate_lower_bound(start);
    }
    if let Some(end) = end {
        options.set_iterate_upper_bound(end);
    }
    options
}

fn iterator_mode<'a>(
    start: Option<&'a [u8]>,
    end: Option<&'a [u8]>,
    direction: ScanDirection,
) -> IteratorMode<'a> {
    match direction {
        ScanDirection::Forward => start.map_or(IteratorMode::Start, |bound| {
            IteratorMode::From(bound, Direction::Forward)
        }),
        ScanDirection::Reverse => end.map_or(IteratorMode::End, |bound| {
            IteratorMode::From(bound, Direction::Reverse)
        }),
    }
}

fn scan_rocksdb(
    iterator: rocksdb::DBIterator<'_>,
    start: Option<&[u8]>,
    end: Option<&[u8]>,
    direction: ScanDirection,
    limit: usize,
) -> StorageResult<Vec<(Vec<u8>, Vec<u8>)>> {
    let mut rows = Vec::new();
    if limit == 0 {
        return Ok(rows);
    }
    for result in iterator {
        let (key, value) = result?;
        if start.is_some_and(|bound| key.as_ref() < bound) {
            if direction == ScanDirection::Reverse {
                break;
            }
            continue;
        }
        if end.is_some_and(|bound| key.as_ref() >= bound) {
            if direction == ScanDirection::Forward {
                break;
            }
            continue;
        }
        rows.push((key.to_vec(), value.to_vec()));
        if rows.len() == limit {
            break;
        }
    }
    Ok(rows)
}
