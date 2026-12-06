// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use dexzd_keyspace::ColumnFamily;
use dexzd_object_store::InMemoryObjectStore;

use crate::snapshot_crash_tests::checkpoint_names;
use crate::{
    LocalReadView, LocalStore, RocksDbLocalStore, RocksDbStoreOptions, SnapshotIdentity,
    SnapshotUploadOptions, WriteBatch, create_snapshot,
};

const CHECKPOINTS_DIRECTORY_NAME: &str = "dexzd-snapshot-checkpoints";
const CLEANUP_BUDGET: Duration = Duration::from_secs(60);

#[test]
fn rocksdb_keeps_working_with_checkpoints_inside_its_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    write_flows(&store, 0, 20_000);
    store.flush_for_test(ColumnFamily::Flow).expect("flush");
    let first = path
        .join(CHECKPOINTS_DIRECTORY_NAME)
        .join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(&first).expect("checkpoint parent");
    store
        .checkpoint(&first.join("checkpoint"))
        .expect("checkpoint into the store directory");
    let checkpoint_value = flow_value(
        &RocksDbLocalStore::open_checkpoint_read_view(&first.join("checkpoint"))
            .expect("checkpoint opens"),
    );

    write_flows(&store, 20_000, 40_000);
    store.flush_for_test(ColumnFamily::Flow).expect("flush");
    store
        .start_background_compaction()
        .expect("compaction starts");
    let deadline = Instant::now() + Duration::from_secs(120);
    while store.is_compacting_for_test() {
        assert!(Instant::now() < deadline, "compaction finishes");
        std::thread::sleep(Duration::from_millis(50));
    }
    assert_eq!(
        flow_value(
            &RocksDbLocalStore::open_checkpoint_read_view(&first.join("checkpoint"))
                .expect("checkpoint opens after compaction")
        ),
        checkpoint_value
    );
    let live_value = flow_value(&store);
    assert_ne!(live_value, checkpoint_value);
    drop(store);

    let store = open_store(&path);
    assert_eq!(flow_value(&store), live_value);
    write_flows(&store, 60_000, 1_000);
    drop(store);
    assert!(first.join("checkpoint").join("CURRENT").is_file());
    let set_aside = directory.path().join("db.discarded-copy");
    fs::rename(&path, &set_aside).expect("set the store aside");
    assert!(flow_value(&open_store(&set_aside)).is_some());
}

#[tokio::test]
async fn a_snapshot_keeps_its_checkpoint_inside_the_store_and_removes_it() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);

    take_snapshot(&store).await;

    assert!(checkpoint_names(&path.join(CHECKPOINTS_DIRECTORY_NAME)).is_empty());
    assert_eq!(entry_names(directory.path()), ["db"]);
}

#[tokio::test]
async fn cleanup_removes_every_entry_without_following_links() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    let outside = directory.path().join("outside");
    fs::create_dir(&outside).expect("outside directory");
    fs::write(outside.join("kept"), b"outside contents").expect("outside file");
    std::os::unix::fs::symlink(&outside, checkpoints.join("linked")).expect("linked entry");
    let leftover = checkpoints.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(leftover.join("checkpoint")).expect("leftover");
    fs::write(leftover.join("checkpoint").join("000001.sst"), b"table").expect("leftover file");
    std::os::unix::fs::symlink(&outside, leftover.join("checkpoint").join("link"))
        .expect("link inside the leftover");
    fs::write(checkpoints.join("notes"), b"stray file").expect("stray file");

    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);

    assert!(checkpoint_names(&checkpoints).is_empty());
    assert_eq!(
        fs::read(outside.join("kept")).expect("outside file survives"),
        b"outside contents"
    );
}

#[tokio::test]
async fn a_spent_time_budget_leaves_the_rest_for_the_next_call() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let leftover = path
        .join(CHECKPOINTS_DIRECTORY_NAME)
        .join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&leftover).expect("leftover");
    fs::write(leftover.join("000001.sst"), b"table").expect("leftover file");

    store.delete_leftover_snapshot_checkpoints(Duration::ZERO);
    assert!(leftover.join("000001.sst").exists());
    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);
    assert!(!leftover.exists());
}

#[tokio::test]
async fn a_checkpoints_path_that_is_a_link_or_file_is_never_used_or_emptied() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let outside = directory.path().join("outside");
    let outside_entry = outside.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(&outside_entry).expect("outside directory");
    fs::write(outside_entry.join("kept"), b"outside contents").expect("outside file");
    let linked_path = directory.path().join("linked");
    let linked = open_store(&linked_path);
    std::os::unix::fs::symlink(&outside, linked_path.join(CHECKPOINTS_DIRECTORY_NAME))
        .expect("link");
    let file_path = directory.path().join("file");
    let with_file = open_store(&file_path);
    fs::write(file_path.join(CHECKPOINTS_DIRECTORY_NAME), b"a file").expect("file");

    for store in [&linked, &with_file] {
        take_snapshot(store).await;
        store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);
    }

    assert_eq!(
        fs::read(outside_entry.join("kept")).expect("outside file survives"),
        b"outside contents"
    );
    assert_eq!(
        fs::read(file_path.join(CHECKPOINTS_DIRECTORY_NAME)).expect("file survives"),
        b"a file"
    );
    assert_eq!(
        entry_names(directory.path()),
        ["file", "linked", "outside"],
        "the legacy checkpoint directories are removed after their uploads"
    );
}

#[tokio::test]
async fn a_store_opened_through_a_link_keeps_checkpoints_in_its_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let real_path = directory.path().join("real");
    fs::create_dir(&real_path).expect("store directory");
    let link_path = directory.path().join("link");
    std::os::unix::fs::symlink(&real_path, &link_path).expect("store link");
    let store = open_store(&link_path);
    take_snapshot(&store).await;
    let leftover = real_path
        .join(CHECKPOINTS_DIRECTORY_NAME)
        .join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&leftover).expect("leftover");

    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);

    assert!(!leftover.exists());
    assert_eq!(entry_names(directory.path()), ["link", "real"]);
}

fn open_store(path: &Path) -> RocksDbLocalStore {
    RocksDbLocalStore::open(path, RocksDbStoreOptions::default()).expect("RocksDB opens")
}

/// Writes `count` Flow rows from `first`, overwriting 500 keys in turn.
fn write_flows(store: &RocksDbLocalStore, first: u64, count: u64) {
    for number in first..first + count {
        let mut batch = WriteBatch::new();
        batch.put(
            ColumnFamily::Flow,
            (number % 500).to_be_bytes().to_vec(),
            number.to_be_bytes().repeat(32),
        );
        store.write(batch).expect("batch writes");
    }
}

/// Returns the value of Flow row 7.
fn flow_value(store: &impl LocalReadView) -> Option<Vec<u8>> {
    store
        .get(ColumnFamily::Flow, &7_u64.to_be_bytes())
        .expect("get works")
}

/// Uploads one complete snapshot of `store` to a new in-memory object store.
async fn take_snapshot(store: &RocksDbLocalStore) {
    let snapshot_number = store
        .node_meta()
        .expect("node metadata reads")
        .expect("node metadata exists")
        .last_snapshot_number
        + 1;
    create_snapshot(
        store,
        &InMemoryObjectStore::new(),
        &SnapshotIdentity {
            cluster_id: [7; 16],
            node_id: "node-a".into(),
            created_at_unix_micros: 10,
        },
        snapshot_number,
        &Mutex::new(()),
        SnapshotUploadOptions::default(),
    )
    .await
    .expect("the snapshot uploads");
}

/// Returns the sorted entry names of `directory`.
fn entry_names(directory: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(directory)
        .expect("list directory")
        .filter_map(Result::ok)
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    names.sort();
    names
}
