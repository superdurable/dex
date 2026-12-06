// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::cell::Cell;
use std::ffi::{CStr, OsString};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dexzd_keyspace::ColumnFamily;
use dexzd_object_store::InMemoryObjectStore;
use rustix::fs::Stat;
use tracing_subscriber::layer::SubscriberExt;

use crate::directory_tree_removal::device_from_stat;
use crate::snapshot_crash_tests::entry_names;
use crate::snapshot_temporary_directory::{
    SnapshotTemporaryDirectory, delete_leftover_snapshot_checkpoints_until,
};
use crate::{
    LocalReadView, LocalStore, RocksDbLocalStore, RocksDbStoreOptions, SnapshotIdentity,
    SnapshotSource, SnapshotUploadOptions, StorageError, WriteBatch, create_snapshot,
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

    assert!(entry_names(&path.join(CHECKPOINTS_DIRECTORY_NAME)).is_empty());
    assert_eq!(entry_names(directory.path()), ["db"]);
}

#[tokio::test]
async fn cleanup_removes_checkpoints_without_following_links() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    let outside = directory.path().join("outside");
    fs::create_dir(&outside).expect("outside directory");
    fs::write(outside.join("kept"), b"outside contents").expect("outside file");
    std::os::unix::fs::symlink(&outside, checkpoints.join(uuid::Uuid::now_v7().to_string()))
        .expect("linked checkpoint");
    let leftover = checkpoints.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir_all(leftover.join("checkpoint")).expect("leftover");
    fs::write(leftover.join("checkpoint").join("000001.sst"), b"table").expect("leftover file");
    std::os::unix::fs::symlink(&outside, leftover.join("checkpoint").join("link"))
        .expect("link inside the leftover");

    store.delete_leftover_snapshot_checkpoints(Instant::now() + CLEANUP_BUDGET);

    assert!(entry_names(&checkpoints).is_empty());
    assert_eq!(
        fs::read(outside.join("kept")).expect("outside file survives"),
        b"outside contents"
    );
}

#[tokio::test]
async fn cleanup_keeps_every_entry_that_is_not_named_by_a_uuidv7() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    let nested_path = checkpoints.join("nested-store");
    let nested = open_store(&nested_path);
    write_flows(&nested, 0, 10);
    drop(nested);
    fs::write(checkpoints.join("backup.txt"), b"user file").expect("user file");
    let uppercase = uuid::Uuid::now_v7().to_string().to_uppercase();
    let version_4 = "0b9c2f6e-6a43-4c55-9a7e-3d1a5f8e2b71";
    for name in [uppercase.as_str(), version_4] {
        fs::create_dir(checkpoints.join(name)).expect("other directory");
    }

    store.delete_leftover_snapshot_checkpoints(Instant::now() + CLEANUP_BUDGET);

    assert!(flow_value(&open_store(&nested_path)).is_some());
    assert_eq!(
        fs::read(checkpoints.join("backup.txt")).expect("user file survives"),
        b"user file"
    );
    let mut expected: Vec<OsString> = [version_4, uppercase.as_str(), "backup.txt", "nested-store"]
        .into_iter()
        .map(OsString::from)
        .collect();
    expected.sort();
    assert_eq!(entry_names(&checkpoints), expected);
}

#[tokio::test]
async fn an_expired_deadline_stops_cleanup_and_the_next_call_continues() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    let leftover = checkpoints.join(uuid::Uuid::now_v7().to_string());
    fs::create_dir(&leftover).expect("leftover");
    for number in 1..=3 {
        fs::write(leftover.join(format!("00000{number}.sst")), b"table").expect("leftover file");
    }

    store.delete_leftover_snapshot_checkpoints(Instant::now());
    assert_eq!(entry_names(&leftover).len(), 3);

    // Checks: store, checkpoints directory, entry, child, unlink; the sixth expires.
    let mut checks = 0;
    delete_leftover_snapshot_checkpoints_until(
        &path,
        &mut || {
            checks += 1;
            checks > 5
        },
        &device_from_stat,
    );
    assert_eq!(checks, 6);
    assert_eq!(entry_names(&leftover).len(), 2, "one file was deleted");

    store.delete_leftover_snapshot_checkpoints(Instant::now() + CLEANUP_BUDGET);
    assert!(entry_names(&checkpoints).is_empty());
}

#[tokio::test]
async fn a_checkpoint_replaced_during_cleanup_stops_the_cleanup_and_keeps_the_replacement() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    let [ordinary, replaced] = [(); 2].map(|()| checkpoints.join(uuid::Uuid::now_v7().to_string()));
    for leftover in [&ordinary, &replaced] {
        fs::create_dir(leftover).expect("leftover");
        fs::write(leftover.join("000001.sst"), b"table").expect("leftover file");
    }
    let moved = directory.path().join("moved");
    let mut has_replaced = false;

    // The first check that finds the emptied checkpoint runs just before its final removal.
    delete_leftover_snapshot_checkpoints_until(
        &path,
        &mut || {
            if !has_replaced && replaced.exists() && entry_names(&replaced).is_empty() {
                has_replaced = true;
                fs::rename(&replaced, &moved).expect("move the checkpoint");
                fs::create_dir(&replaced).expect("a replacement directory");
                fs::write(replaced.join("replacement"), b"replacement").expect("replacement file");
            }
            false
        },
        &device_from_stat,
    );

    assert!(has_replaced);
    assert_eq!(
        fs::read(replaced.join("replacement")).expect("the replacement survives"),
        b"replacement"
    );
}

#[tokio::test]
async fn a_checkpoint_with_a_mount_and_a_replaced_directory_logs_both_and_stops() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    take_snapshot(&store).await;
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    for _ in 0..2 {
        let leftover = checkpoints.join(uuid::Uuid::now_v7().to_string());
        fs::create_dir_all(leftover.join("first")).expect("first directory");
        fs::create_dir_all(leftover.join("second")).expect("second directory");
        fs::write(leftover.join("000001.sst"), b"table").expect("leftover file");
    }
    // Cleanup visits entries in the order the directory lists them.
    let [mixed, later] = listed_names::<2>(&checkpoints).map(|name| checkpoints.join(name));
    let [mounted, replaced] = listed_names::<3>(&mixed)
        .into_iter()
        .filter(|name| name != "000001.sst")
        .collect::<Vec<_>>()
        .try_into()
        .expect("two directories");
    let (replaced_path, moved_path) = (mixed.join(&replaced), directory.path().join("moved"));
    let has_replaced = Cell::new(false);
    let mount_then_replace = move |name: &CStr, stat: &Stat| {
        if name.to_bytes() == mounted.as_bytes() {
            return stat.st_dev.wrapping_add(1);
        }
        if name.to_bytes() == replaced.as_bytes() && !has_replaced.replace(true) {
            fs::rename(&replaced_path, &moved_path).expect("move the directory");
            fs::create_dir(&replaced_path).expect("a replacement directory");
            fs::write(replaced_path.join("replacement"), b"replacement").expect("replacement");
        }
        stat.st_dev
    };
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));

    delete_leftover_snapshot_checkpoints_until(&path, &mut || false, &mount_then_replace);

    assert_eq!(
        warnings.messages(),
        [
            "kept a leftover snapshot checkpoint that contains another file system",
            "kept a leftover snapshot checkpoint that changed during cleanup; the next start \
             continues",
        ]
    );
    assert_eq!(
        fs::read(later.join("000001.sst")).expect("the later checkpoint survives"),
        b"table"
    );
}

/// Returns the `COUNT` entry names of `directory` in the order it lists them.
fn listed_names<const COUNT: usize>(directory: &Path) -> [OsString; COUNT] {
    let names: Vec<OsString> = fs::read_dir(directory)
        .expect("the directory lists")
        .map(|entry| entry.expect("entry").file_name())
        .collect();
    names
        .try_into()
        .unwrap_or_else(|names: Vec<OsString>| panic!("expected {COUNT} entries, found {names:?}"))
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
        store.delete_leftover_snapshot_checkpoints(Instant::now() + CLEANUP_BUDGET);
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

    store.delete_leftover_snapshot_checkpoints(Instant::now() + CLEANUP_BUDGET);

    assert!(!leftover.exists());
    assert_eq!(entry_names(directory.path()), ["link", "real"]);
}

#[tokio::test]
async fn an_unwritable_checkpoints_directory_falls_back_to_a_legacy_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let store = open_store(&path);
    let checkpoints = path.join(CHECKPOINTS_DIRECTORY_NAME);
    fs::create_dir(&checkpoints).expect("checkpoints directory");
    fs::set_permissions(&checkpoints, fs::Permissions::from_mode(0o500)).expect("read-only");

    let (temporary, exported) =
        SnapshotTemporaryDirectory::export_into_new(Some(&path), Some(directory.path()), |path| {
            Ok(path.to_path_buf())
        })
        .expect("the legacy directory works");
    assert!(is_legacy_directory(&exported, directory.path()));
    drop(temporary);
    take_snapshot(&store).await;

    fs::set_permissions(&checkpoints, fs::Permissions::from_mode(0o700)).expect("writable");
    assert!(entry_names(&checkpoints).is_empty());
    assert_eq!(entry_names(directory.path()), ["db"]);
}

#[test]
fn a_rocksdb_checkpoint_error_is_returned_after_one_attempt() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    // An error text that names this path must not look like permission denied.
    let parent = directory.path().join("Permission denied");
    fs::create_dir(&parent).expect("store parent");
    let path = parent.join("db");
    let store = open_store(&path);
    let mut attempts = Vec::new();

    let failure =
        SnapshotTemporaryDirectory::export_into_new(Some(&path), Some(&parent), |temporary| {
            attempts.push(temporary.to_path_buf());
            store.export_snapshot(&temporary.join("missing").join("checkpoint"), 1)
        });

    let error = match failure {
        Err(StorageError::RocksDb(error)) => error,
        Err(other) => panic!("the RocksDB error is returned, not {other}"),
        Ok(_) => panic!("the export fails"),
    };
    assert!(error.to_string().contains("Permission denied"), "{error}");
    assert_eq!(attempts.len(), 1);
    assert!(attempts[0].starts_with(&path));
    assert!(
        entry_names(&path.join(CHECKPOINTS_DIRECTORY_NAME)).is_empty(),
        "the failed attempt keeps the checkpoints directory and removes its own"
    );
    assert_eq!(entry_names(&parent), ["db"]);
}

#[test]
fn a_deadline_reached_after_opening_the_store_skips_the_checkpoints_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let _store = open_store(&path);
    // Opening this file would log that the path is not a directory.
    fs::write(path.join(CHECKPOINTS_DIRECTORY_NAME), b"a file").expect("file");
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));

    let mut checks = 0;
    delete_leftover_snapshot_checkpoints_until(
        &path,
        &mut || {
            checks += 1;
            checks > 1
        },
        &device_from_stat,
    );

    assert_eq!(checks, 2);
    let messages = warnings.messages();
    assert!(
        messages
            .iter()
            .any(|message| message.starts_with("stopped deleting leftover snapshot checkpoints")),
        "{messages:?}"
    );
    assert!(
        !messages
            .iter()
            .any(|message| message
                == "skipped the snapshot checkpoints path, which is not a directory"),
        "{messages:?}"
    );
}

#[test]
fn a_failed_device_check_returns_its_error_without_a_legacy_directory() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let path = directory.path().join("db");
    let _store = open_store(&path);
    let mut exports = 0;

    let failure = SnapshotTemporaryDirectory::export_into_new_with_device_reader(
        Some(&path),
        Some(directory.path()),
        &|_| {
            Err(std::io::Error::from_raw_os_error(
                rustix::io::Errno::ACCESS.raw_os_error(),
            ))
        },
        |_| {
            exports += 1;
            Ok(())
        },
    );

    let error = match failure {
        Err(StorageError::Io(error)) => error,
        Err(other) => panic!("the device check error is returned, not {other}"),
        Ok(_) => panic!("the device check fails"),
    };
    assert_eq!(
        error.raw_os_error(),
        Some(rustix::io::Errno::ACCESS.raw_os_error())
    );
    assert_eq!(exports, 0);
    assert_eq!(entry_names(directory.path()), ["db"]);
}

/// The message of each WARN event.
#[derive(Clone, Default)]
pub(crate) struct WarningMessages(Arc<Mutex<Vec<String>>>);

impl WarningMessages {
    pub(crate) fn messages(&self) -> Vec<String> {
        self.0.lock().expect("lock").clone()
    }
}

impl<Subscriber: tracing::Subscriber> tracing_subscriber::Layer<Subscriber> for WarningMessages {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, Subscriber>,
    ) {
        if *event.metadata().level() != tracing::Level::WARN {
            return;
        }
        let mut message = MessageField(String::new());
        event.record(&mut message);
        self.0.lock().expect("lock").push(message.0);
    }
}

struct MessageField(String);

impl tracing::field::Visit for MessageField {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            self.0 = format!("{value:?}");
        }
    }
}

/// Returns whether `exported` is a `dexzd-snapshot-<uuidv7>` directory in `parent`.
fn is_legacy_directory(exported: &Path, parent: &Path) -> bool {
    exported.parent() == Some(parent)
        && exported
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("dexzd-snapshot-"))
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
