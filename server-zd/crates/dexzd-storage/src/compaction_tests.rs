// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::path::Path;
use std::time::{Duration, Instant};

use dexzd_keyspace::ColumnFamily;

use crate::rocksdb_store::{INFO_LOG_FILES_KEPT, VALUE_BLOB_FILE_BYTES};
use crate::{
    BoundedSeek, LocalReadView, LocalStore, RocksDbLocalStore, RocksDbStoreOptions, WriteBatch,
};

const FLOWS: u64 = 2_000;

/// Writes like a replay: overwrites Flow rows, appends history, and updates partition metadata.
fn write_replay_like_batches(store: &RocksDbLocalStore, batches: u64) {
    for batch_number in 0..batches {
        let mut batch = WriteBatch::new();
        for record in 0..4 {
            let flow = (batch_number * 4 + record) % FLOWS;
            batch.put(
                ColumnFamily::Flow,
                flow.to_be_bytes().to_vec(),
                batch_number.to_be_bytes().repeat(32),
            );
            let mut history_key = flow.to_be_bytes().to_vec();
            history_key.extend_from_slice(&batch_number.to_be_bytes());
            batch.put(ColumnFamily::History, history_key, vec![7; 64]);
        }
        batch.put(
            ColumnFamily::PartitionMeta,
            (batch_number % 64).to_be_bytes().to_vec(),
            batch_number.to_be_bytes().to_vec(),
        );
        store.write(batch).expect("replay-like batch writes");
    }
}

/// Returns the bytes of the write-ahead log files and of every file in `directory`.
fn wal_and_total_bytes(directory: &Path) -> (u64, u64) {
    let mut wal_bytes = 0;
    let mut total_bytes = 0;
    for entry in std::fs::read_dir(directory).expect("store directory lists") {
        let entry = entry.expect("store directory entry reads");
        // The reserved snapshot checkpoints directory holds no RocksDB state.
        if entry.file_name() == "dexzd-snapshot-checkpoints" {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            // RocksDB deleted the file after it was listed.
            continue;
        };
        total_bytes += metadata.len();
        if entry.file_name().to_string_lossy().ends_with(".log") {
            wal_bytes += metadata.len();
        }
    }
    (wal_bytes, total_bytes)
}

#[test]
fn background_compaction_releases_the_write_ahead_log_of_a_live_store() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("opens");
    write_replay_like_batches(&store, 40_000);
    let (wal_before, total_before) = wal_and_total_bytes(&path);
    assert!(
        wal_before * 2 > total_before,
        "the write-ahead log holds the writes: {wal_before} of {total_before} bytes"
    );

    store
        .start_background_compaction()
        .expect("compaction starts");
    let deadline = Instant::now() + Duration::from_secs(60);
    let (wal_after, total_after) = loop {
        let (wal_bytes, total_bytes) = wal_and_total_bytes(&path);
        if wal_bytes < 64 * 1024 || Instant::now() >= deadline {
            break (wal_bytes, total_bytes);
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(
        wal_after < 64 * 1024,
        "compaction released the write-ahead log: {wal_after} bytes left"
    );
    assert!(
        total_after * 3 < total_before,
        "the store shrank from {total_before} to {total_after} bytes"
    );
    assert_eq!(
        store
            .get(ColumnFamily::Flow, &(FLOWS - 1).to_be_bytes())
            .expect("Flow row reads"),
        Some(39_999_u64.to_be_bytes().repeat(32))
    );
    let history_rows = store
        .scan(
            ColumnFamily::History,
            None,
            None,
            crate::ScanDirection::Forward,
            usize::MAX,
        )
        .expect("history scans");
    assert_eq!(history_rows.len(), 160_000);
}

#[test]
fn the_write_ahead_log_cap_bounds_the_log_while_writing() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let mut sizes = Vec::new();
    for max_total_wal_bytes in [u64::MAX, 4 * 1024 * 1024] {
        let path = directory.path().join(format!("db-{max_total_wal_bytes}"));
        let store = RocksDbLocalStore::open(
            &path,
            RocksDbStoreOptions {
                max_total_wal_bytes,
                ..RocksDbStoreOptions::default()
            },
        )
        .expect("opens");
        write_replay_like_batches(&store, 40_000);
        sizes.push(wal_and_total_bytes(&path).0);
    }
    let (uncapped, capped) = (sizes[0], sizes[1]);
    assert!(
        uncapped > 24 * 1024 * 1024,
        "uncapped log: {uncapped} bytes"
    );
    assert!(capped <= 8 * 1024 * 1024, "capped log: {capped} bytes");
}

const RANDOM_KEYS: u64 = 50_000;

/// Writes `batches` incompressible 1 KiB Flow values under random keys of `RANDOM_KEYS`.
///
/// Returns the key of the last write. Overwrites in random order make memtable flushes overlap,
/// so compaction must rewrite them rather than move files.
fn write_incompressible_values(store: &RocksDbLocalStore, batches: u64) -> u64 {
    let mut random = 0x9E37_79B9_7F4A_7C15_u64;
    let mut next_random = move || {
        random ^= random << 13;
        random ^= random >> 7;
        random ^= random << 17;
        random
    };
    let mut key = 0;
    for _ in 0..batches {
        let mut value = Vec::with_capacity(1_024);
        while value.len() < 1_024 {
            value.extend_from_slice(&next_random().to_le_bytes());
        }
        key = next_random() % RANDOM_KEYS;
        let mut batch = WriteBatch::new();
        batch.put(ColumnFamily::Flow, key.to_be_bytes().to_vec(), value);
        store.write(batch).expect("incompressible value writes");
    }
    key
}

#[test]
fn dropping_a_store_stops_a_running_compaction_and_releases_the_directory() {
    const BATCHES: u64 = 100_000;
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("opens");
    let last_key = write_incompressible_values(&store, BATCHES);
    store
        .start_background_compaction()
        .expect("compaction starts");
    store
        .start_background_compaction()
        .expect("a second request while compacting is accepted");
    // The released log shows that the flush finished and the column families are being rewritten.
    while wal_and_total_bytes(&path).0 >= 64 * 1024 && store.is_compacting_for_test() {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        store.is_compacting_for_test(),
        "the compaction still runs when the store is dropped"
    );
    let dropping = Instant::now();
    drop(store);
    let drop_duration = dropping.elapsed();

    let reopened = RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("reopens");
    assert!(
        reopened
            .get(ColumnFamily::Flow, &last_key.to_be_bytes())
            .expect("Flow row reads")
            .is_some_and(|value| value.len() == 1_024)
    );
    let compacting = Instant::now();
    reopened
        .start_background_compaction()
        .expect("compaction starts again");
    while reopened.is_compacting_for_test() {
        std::thread::sleep(Duration::from_millis(5));
    }
    let full_compaction = compacting.elapsed();
    assert!(
        drop_duration * 4 < full_compaction,
        "drop took {drop_duration:?}; a full compaction takes {full_compaction:?}"
    );
}

#[test]
fn restarts_keep_a_bounded_number_of_old_info_logs() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    for _ in 0..INFO_LOG_FILES_KEPT + 3 {
        drop(RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("opens"));
    }
    let old_info_logs: Vec<String> = std::fs::read_dir(&path)
        .expect("store directory lists")
        .map(|entry| {
            entry
                .expect("store directory entry reads")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.starts_with("LOG.old."))
        .collect();
    assert!(
        old_info_logs.len() <= INFO_LOG_FILES_KEPT,
        "{old_info_logs:?}"
    );
}

#[test]
fn single_deletes_hide_rows_and_bounded_seeks_give_up_on_tombstone_runs() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let store =
        RocksDbLocalStore::open(directory.path().join("db"), RocksDbStoreOptions::default())
            .expect("opens");
    let key = |index: u32| {
        let mut key = b"queue/".to_vec();
        key.extend_from_slice(&index.to_be_bytes());
        key
    };
    let mut puts = WriteBatch::new();
    for index in 0..1_000 {
        puts.put(ColumnFamily::PartitionIndex, key(index), b"row".to_vec());
    }
    store.write(puts).expect("puts commit");
    let mut deletes = WriteBatch::new();
    for index in 0..1_000 {
        deletes.single_delete(ColumnFamily::PartitionIndex, key(index));
    }
    store.write(deletes).expect("single deletes commit");
    let (start, end) = (b"queue/".to_vec(), b"queue0".to_vec());
    let view = store.consistent_view().expect("view opens");
    assert_eq!(
        view.get(ColumnFamily::PartitionIndex, &key(3))
            .expect("reads"),
        None
    );
    assert_eq!(
        view.seek_first_bounded(ColumnFamily::PartitionIndex, &start, &end, 10)
            .expect("seeks"),
        BoundedSeek::Incomplete
    );
    assert_eq!(
        view.seek_first_bounded(ColumnFamily::PartitionIndex, &start, &end, 1_000_000)
            .expect("seeks"),
        BoundedSeek::Exhausted
    );
    drop(view);
    let mut live = WriteBatch::new();
    live.put(ColumnFamily::PartitionIndex, key(5_000), b"live".to_vec());
    store.write(live).expect("put commits");
    let view = store.consistent_view().expect("view opens");
    assert_eq!(
        view.seek_first_bounded(ColumnFamily::PartitionIndex, &start, &end, 1_000_000)
            .expect("seeks"),
        BoundedSeek::Found {
            key: key(5_000),
            value: b"live".to_vec()
        }
    );
}

/// Returns the bytes of the table files in `directory`.
fn table_file_bytes(directory: &Path) -> u64 {
    bytes_of_files_ending_with(directory, ".sst")
}

/// Returns the bytes of the blob files in `directory`.
fn blob_file_bytes(directory: &Path) -> u64 {
    bytes_of_files_ending_with(directory, ".blob")
}

fn bytes_of_files_ending_with(directory: &Path, suffix: &str) -> u64 {
    std::fs::read_dir(directory)
        .expect("store directory lists")
        .filter_map(|entry| {
            let entry = entry.expect("store directory entry reads");
            let is_match = entry.file_name().to_string_lossy().ends_with(suffix);
            // RocksDB may delete a file after it was listed.
            is_match.then(|| entry.metadata().map_or(0, |metadata| metadata.len()))
        })
        .sum()
}

/// Bytes that resist compression, so table files keep their size.
fn noise(seed: u64, length: usize) -> Vec<u8> {
    let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15) | 1;
    (0..length)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state.to_le_bytes()[0]
        })
        .collect()
}

// One flushed file of offload deletions stays below the L0 file count trigger; only its
// deletion count gets it compacted, together with the rows it deletes.
#[test]
fn a_file_of_history_and_value_deletions_compacts_without_a_manual_compaction() {
    const ROWS: u64 = 6_000;
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("opens");
    for (column_family, offset) in [(ColumnFamily::History, 0), (ColumnFamily::Value, ROWS)] {
        let mut batch = WriteBatch::new();
        for row in 0..ROWS {
            batch.put(
                column_family,
                row.to_be_bytes().to_vec(),
                noise(offset + row, 1024),
            );
        }
        store.write(batch).expect("rows write");
        store.flush_for_test(column_family).expect("rows flush");
    }
    store
        .start_background_compaction()
        .expect("compaction starts");
    let deadline = Instant::now() + Duration::from_secs(60);
    while store.is_compacting_for_test() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let written_bytes = table_file_bytes(&path);
    assert!(written_bytes > 8 << 20, "{written_bytes} table file bytes");

    for column_family in [ColumnFamily::History, ColumnFamily::Value] {
        let mut batch = WriteBatch::new();
        for row in 0..ROWS {
            batch.delete(column_family, row.to_be_bytes().to_vec());
        }
        store.write(batch).expect("deletions write");
        store
            .flush_for_test(column_family)
            .expect("deletions flush");
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut remaining_bytes = table_file_bytes(&path);
    while remaining_bytes * 8 > written_bytes && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        remaining_bytes = table_file_bytes(&path);
    }
    assert!(
        remaining_bytes * 8 <= written_bytes,
        "the deletions compacted away the rows: {remaining_bytes} of {written_bytes} bytes left"
    );
    for column_family in [ColumnFamily::History, ColumnFamily::Value] {
        assert!(
            store
                .scan(column_family, None, None, crate::ScanDirection::Forward, 1)
                .expect("the column family scans")
                .is_empty()
        );
    }
}

#[test]
fn value_blob_files_use_the_configured_minimum_size() {
    const BLOB_MIN_VALUE_BYTES: u64 = 128 * 1024;
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let options = RocksDbStoreOptions {
        blob_min_value_bytes: BLOB_MIN_VALUE_BYTES,
        ..RocksDbStoreOptions::default()
    };
    let store = RocksDbLocalStore::open(&path, options).expect("opens");
    let minimum_size = usize::try_from(BLOB_MIN_VALUE_BYTES).expect("minimum size fits usize");

    let mut below_threshold = WriteBatch::new();
    below_threshold.put(ColumnFamily::Value, vec![1], noise(1, minimum_size - 1));
    store
        .write(below_threshold)
        .expect("value below threshold writes");
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("values flush");
    assert_eq!(blob_file_count(&path), 0);

    let mut at_threshold = WriteBatch::new();
    at_threshold.put(ColumnFamily::Value, vec![2], noise(2, minimum_size));
    store
        .write(at_threshold)
        .expect("value at threshold writes");
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("values flush");
    assert_eq!(blob_file_count(&path), 1);
}

// Large-value deletions stay below the count trigger, and long-lived values pin shared blob files.
#[test]
fn deleted_large_values_release_their_blob_files_without_a_manual_compaction() {
    const VALUES: u64 = 480;
    const VALUE_BYTES: usize = 128 * 1024;
    const LIVE_VALUE_INTERVAL: u64 = 20;
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    // Sixteen values fill a memtable, so the values span many blob files.
    let options = RocksDbStoreOptions {
        write_buffer_bytes: 2 * 1024 * 1024,
        ..RocksDbStoreOptions::default()
    };
    let store = RocksDbLocalStore::open(&path, options).expect("opens");
    for value in 0..VALUES {
        let mut batch = WriteBatch::new();
        batch.put(
            ColumnFamily::Value,
            value.to_be_bytes().to_vec(),
            noise(value, VALUE_BYTES),
        );
        store.write(batch).expect("value writes");
    }
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("values flush");
    let written_bytes = blob_file_bytes(&path);
    let value_bytes = u64::try_from(VALUE_BYTES).expect("the value size fits u64");
    assert!(
        written_bytes >= VALUES * value_bytes,
        "{written_bytes} blob file bytes"
    );

    let mut deletions = WriteBatch::new();
    for value in (0..VALUES).filter(|value| value % LIVE_VALUE_INTERVAL != 0) {
        deletions.delete(ColumnFamily::Value, value.to_be_bytes().to_vec());
    }
    store.write(deletions).expect("deletions write");
    // Stands in for the memtable flush of the next snapshot checkpoint.
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("deletions flush");
    let live_bytes = VALUES / LIVE_VALUE_INTERVAL * value_bytes;
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut remaining_bytes = blob_file_bytes(&path);
    while remaining_bytes > live_bytes * 2 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        remaining_bytes = blob_file_bytes(&path);
    }
    assert!(
        remaining_bytes <= live_bytes * 2,
        "blob files keep {remaining_bytes} of {written_bytes} bytes for {live_bytes} live bytes"
    );
    for value in (0..VALUES).step_by(LIVE_VALUE_INTERVAL as usize) {
        assert_eq!(
            store
                .get(ColumnFamily::Value, &value.to_be_bytes())
                .expect("live value reads"),
            Some(noise(value, VALUE_BYTES))
        );
    }
}

/// Returns the number of blob files in `directory`.
fn blob_file_count(directory: &Path) -> usize {
    std::fs::read_dir(directory)
        .expect("store directory lists")
        .filter(|entry| {
            entry
                .as_ref()
                .expect("store directory entry reads")
                .file_name()
                .to_string_lossy()
                .ends_with(".blob")
        })
        .count()
}

// Blob garbage collection never picks among a store's last three blob files, so their size
// bounds what one live value keeps.
#[test]
fn a_live_value_in_a_store_of_few_blob_files_keeps_at_most_one_capped_file() {
    const VALUES: u64 = 48;
    const VALUE_BYTES: usize = 1024 * 1024;
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = RocksDbLocalStore::open(&path, RocksDbStoreOptions::default()).expect("opens");
    for value in 0..VALUES {
        let mut batch = WriteBatch::new();
        batch.put(
            ColumnFamily::Value,
            value.to_be_bytes().to_vec(),
            noise(value, VALUE_BYTES),
        );
        store.write(batch).expect("value writes");
    }
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("values flush");
    let written_files = blob_file_count(&path);
    assert!(
        (1..=3).contains(&written_files),
        "{written_files} blob files"
    );
    let written_bytes = blob_file_bytes(&path);

    let mut deletions = WriteBatch::new();
    for value in 1..VALUES {
        deletions.delete(ColumnFamily::Value, value.to_be_bytes().to_vec());
    }
    store.write(deletions).expect("deletions write");
    store
        .flush_for_test(ColumnFamily::Value)
        .expect("deletions flush");
    let value_bytes = u64::try_from(VALUE_BYTES).expect("the value size fits u64");
    let bound = VALUE_BLOB_FILE_BYTES + value_bytes;
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut remaining_bytes = blob_file_bytes(&path);
    while remaining_bytes > bound && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        remaining_bytes = blob_file_bytes(&path);
    }
    assert!(
        remaining_bytes <= bound,
        "blob files keep {remaining_bytes} of {written_bytes} bytes for one live value"
    );
    assert_eq!(
        store
            .get(ColumnFamily::Value, &0_u64.to_be_bytes())
            .expect("live value reads"),
        Some(noise(0, VALUE_BYTES))
    );
}
