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
use std::time::Duration;

use dexzd_object_store::InMemoryObjectStore;

use crate::snapshot_crash_tests::checkpoint_names;
use crate::{
    LocalReadView, RocksDbLocalStore, RocksDbStoreOptions, SnapshotIdentity, SnapshotUploadOptions,
    create_snapshot,
};

const OWNER_MARKER_FILE_NAME: &str = "dexzd-snapshot-owner";
const CLEANUP_BUDGET: Duration = Duration::from_secs(60);

#[tokio::test]
async fn a_directory_without_the_owner_marker_is_never_used_or_emptied() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let foreign = directory.path().join("db.snapshot-tmp");
    let foreign_entry = foreign.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(&foreign_entry).expect("foreign directory");
    fs::write(foreign_entry.join("CURRENT"), b"another store").expect("foreign file");
    let store = open_store(&directory.path().join("db"));

    take_snapshot(&store).await;
    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);

    assert_eq!(
        fs::read(foreign_entry.join("CURRENT")).expect("foreign file survives"),
        b"another store"
    );
    assert!(!foreign.join(OWNER_MARKER_FILE_NAME).exists());
    assert_eq!(
        entry_names(directory.path()),
        ["db", "db.snapshot-tmp"],
        "the legacy checkpoint directory is removed after the upload"
    );
}

#[tokio::test]
async fn cleanup_removes_links_without_following_them_and_keeps_unexpected_names() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let store = open_store(&directory.path().join("db"));
    take_snapshot(&store).await;
    let owned = directory.path().join("db.snapshot-tmp");
    assert!(owned.join(OWNER_MARKER_FILE_NAME).is_file());
    assert!(checkpoint_names(&owned).is_empty());

    let outside = directory.path().join("outside");
    fs::create_dir(&outside).expect("outside directory");
    fs::write(outside.join("kept"), b"outside contents").expect("outside file");
    std::os::unix::fs::symlink(&outside, owned.join(uuid::Uuid::now_v7().to_string()))
        .expect("linked leftover");
    let leftover = owned.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(leftover.join("checkpoint")).expect("leftover");
    fs::write(leftover.join("checkpoint").join("000001.sst"), b"table").expect("leftover file");
    std::os::unix::fs::symlink(&outside, leftover.join("checkpoint").join("link"))
        .expect("link inside the leftover");
    let kept_names = [
        "notes".to_owned(),
        uuid::Uuid::new_v4().to_string(),
        uuid::Uuid::now_v7().to_string().to_uppercase(),
        uuid::Uuid::now_v7().simple().to_string(),
    ];
    for name in &kept_names {
        fs::create_dir(owned.join(name)).expect("unexpected entry");
    }

    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);

    let mut expected = kept_names.to_vec();
    expected.sort();
    let mut remaining = checkpoint_names(&owned);
    remaining.sort();
    assert_eq!(remaining, expected);
    assert_eq!(
        fs::read(outside.join("kept")).expect("outside file survives"),
        b"outside contents"
    );
}

#[tokio::test]
async fn a_spent_time_budget_leaves_the_rest_for_the_next_call() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let store = open_store(&directory.path().join("db"));
    take_snapshot(&store).await;
    let owned = directory.path().join("db.snapshot-tmp");
    let leftover = owned.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&leftover).expect("leftover");
    fs::write(leftover.join("000001.sst"), b"table").expect("leftover file");

    store.delete_leftover_snapshot_checkpoints(Duration::ZERO);
    assert!(leftover.exists());
    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);
    assert!(!leftover.exists());
}

#[tokio::test]
async fn another_stores_marker_or_a_linked_directory_is_not_ownership() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let other_store = open_store(&directory.path().join("other"));
    take_snapshot(&other_store).await;
    let other_owned = directory.path().join("other.snapshot-tmp");
    let other_leftover = other_owned.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&other_leftover).expect("other leftover");

    // A copied marker names the other store.
    let copied = directory.path().join("copied");
    let copied_store = open_store(&copied);
    let copied_owned = directory.path().join("copied.snapshot-tmp");
    fs::create_dir(&copied_owned).expect("copied directory");
    fs::copy(
        other_owned.join(OWNER_MARKER_FILE_NAME),
        copied_owned.join(OWNER_MARKER_FILE_NAME),
    )
    .expect("copy marker");
    let copied_leftover = copied_owned.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&copied_leftover).expect("copied leftover");
    copied_store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);
    assert!(copied_leftover.exists());

    // A link named like the owned directory points at the other store's directory.
    let linked_store = open_store(&directory.path().join("linked"));
    std::os::unix::fs::symlink(&other_owned, directory.path().join("linked.snapshot-tmp"))
        .expect("link");
    linked_store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);
    assert!(other_leftover.exists());
}

#[tokio::test]
async fn a_store_name_too_long_to_extend_snapshots_in_a_legacy_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let store_name = "s".repeat(220);
    let store = open_store(&directory.path().join(&store_name));

    take_snapshot(&store).await;
    store.delete_leftover_snapshot_checkpoints(CLEANUP_BUDGET);

    assert_eq!(entry_names(directory.path()), [store_name]);
}

fn open_store(path: &Path) -> RocksDbLocalStore {
    RocksDbLocalStore::open(path, RocksDbStoreOptions::default()).expect("RocksDB opens")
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
