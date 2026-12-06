// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::ffi::{CStr, OsStr};
use std::fs;
use std::path::{Path, PathBuf};

use rustix::fs::{Dev, Stat};
use tracing_subscriber::layer::SubscriberExt;

use crate::directory_tree_removal::remove_directory_tree_with_device_reader;
use crate::snapshot_crash_tests::entry_names;
use crate::snapshot_temporary_directory_tests::WarningMessages;
use crate::{DirectoryTreeRemoval, remove_directory_tree_on_parent_device};

const STORE_NAME: &str = "store.discarded-0190f5c2-7b3e-7a4d-9c1e-2f6a8b0d4e13";

/// A set-aside store with files, a nested directory, a `mounted` directory, and a link outside.
struct SetAsideTree {
    _root: tempfile::TempDir,
    parent: PathBuf,
    store: PathBuf,
    outside: PathBuf,
}

impl SetAsideTree {
    fn new() -> Self {
        let root = tempfile::tempdir().expect("temporary directory exists");
        let parent = root.path().join("volume");
        let store = parent.join(STORE_NAME);
        let outside = root.path().join("outside");
        fs::create_dir_all(store.join("nested")).expect("nested directory");
        fs::create_dir_all(store.join("mounted").join("deep")).expect("mounted directory");
        fs::create_dir(&outside).expect("outside directory");
        fs::write(store.join("000001.sst"), b"table").expect("store file");
        fs::write(store.join("nested").join("CURRENT"), b"MANIFEST").expect("nested file");
        fs::write(store.join("mounted").join("kept"), b"mounted").expect("mounted file");
        fs::write(store.join("mounted").join("deep").join("kept"), b"deep").expect("deep file");
        fs::write(outside.join("kept"), b"outside").expect("outside file");
        std::os::unix::fs::symlink(&outside, store.join("link")).expect("link outside");
        Self {
            _root: root,
            parent,
            store,
            outside,
        }
    }
}

/// Reports `mounted` on another device, as a file system mounted there would be.
fn device_with_mount(name: &CStr, stat: &Stat) -> Dev {
    if name == c"mounted" {
        stat.st_dev.wrapping_add(1)
    } else {
        stat.st_dev
    }
}

fn read(path: &Path) -> Vec<u8> {
    fs::read(path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()))
}

#[test]
fn a_set_aside_store_is_removed_without_following_links() {
    let tree = SetAsideTree::new();

    let removal = remove_directory_tree_on_parent_device(&tree.parent, OsStr::new(STORE_NAME))
        .expect("the store is removed");

    assert_eq!(removal, DirectoryTreeRemoval::Removed);
    assert!(entry_names(&tree.parent).is_empty());
    assert_eq!(read(&tree.outside.join("kept")), b"outside");
}

#[test]
fn a_file_system_mounted_inside_a_set_aside_store_survives_with_a_warning() {
    let tree = SetAsideTree::new();
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));

    let removal = remove_directory_tree_with_device_reader(
        &tree.parent,
        OsStr::new(STORE_NAME),
        &device_with_mount,
    )
    .expect("the removal keeps the mount and succeeds");

    assert_eq!(removal, DirectoryTreeRemoval::KeptOnOtherDevice);
    assert_eq!(entry_names(&tree.store), ["mounted"]);
    assert_eq!(read(&tree.store.join("mounted").join("kept")), b"mounted");
    assert_eq!(
        read(&tree.store.join("mounted").join("deep").join("kept")),
        b"deep"
    );
    assert_eq!(read(&tree.outside.join("kept")), b"outside");
    assert_eq!(
        warnings.messages(),
        [
            "kept a directory that contains another file system; unmount it, then delete the \
             directory by hand"
        ]
    );
}

#[test]
fn a_missing_entry_counts_as_removed() {
    let tree = SetAsideTree::new();

    let removal = remove_directory_tree_on_parent_device(&tree.parent, OsStr::new("missing"))
        .expect("a missing entry is not an error");

    assert_eq!(removal, DirectoryTreeRemoval::Removed);
    assert_eq!(entry_names(&tree.parent), [STORE_NAME]);
}
