// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::ffi::{CStr, OsStr};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use rustix::fs::{Dev, Stat};
use tracing_subscriber::layer::SubscriberExt;

use crate::directory_tree_removal::remove_directory_tree_with_device_reader;
use crate::snapshot_crash_tests::entry_names;
use crate::snapshot_temporary_directory_tests::WarningMessages;
use crate::{
    ChildDirectory, DirectoryTreeRemoval, ParentDirectory, remove_directory_tree_on_parent_device,
};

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
    assert_eq!(warnings.messages(), [KEPT_OTHER_DEVICE_WARNING]);
}

#[test]
fn a_missing_entry_counts_as_removed() {
    let tree = SetAsideTree::new();

    let removal = remove_directory_tree_on_parent_device(&tree.parent, OsStr::new("missing"))
        .expect("a missing entry is not an error");

    assert_eq!(removal, DirectoryTreeRemoval::Removed);
    assert_eq!(entry_names(&tree.parent), [STORE_NAME]);
}

#[test]
fn a_name_that_is_not_one_path_component_is_rejected_before_any_removal() {
    let tree = SetAsideTree::new();
    let sentinel = tree.parent.join("sentinel");
    fs::write(&sentinel, b"sentinel").expect("sentinel file");
    let absolute_store = tree.store.clone().into_os_string();
    let names: [&OsStr; 7] = [
        OsStr::new(""),
        OsStr::new("."),
        OsStr::new(".."),
        OsStr::new("store/nested"),
        OsStr::new("../outside"),
        &absolute_store,
        OsStr::from_bytes(b"store\0name"),
    ];

    for name in names {
        let error = remove_directory_tree_on_parent_device(&tree.parent, name)
            .expect_err("the name is rejected");

        assert_eq!(error.kind(), ErrorKind::InvalidInput, "{name:?}");
        assert_eq!(read(&tree.store.join("000001.sst")), b"table", "{name:?}");
        assert_eq!(read(&sentinel), b"sentinel", "{name:?}");
        assert_eq!(read(&tree.outside.join("kept")), b"outside", "{name:?}");
    }
}

// macOS file systems reject names that are not UTF-8, so only Linux can create one.
#[cfg(target_os = "linux")]
#[test]
fn a_non_utf8_entry_name_is_removed() {
    let tree = SetAsideTree::new();
    let name = OsStr::from_bytes(b"store-\xff");
    fs::create_dir(tree.parent.join(name)).expect("non-UTF-8 directory");

    let removal =
        remove_directory_tree_on_parent_device(&tree.parent, name).expect("the entry is removed");

    assert_eq!(removal, DirectoryTreeRemoval::Removed);
    assert_eq!(entry_names(&tree.parent), [STORE_NAME]);
}

#[test]
fn a_listed_directory_on_another_device_keeps_its_mount_with_a_warning() {
    let tree = SetAsideTree::new();
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));
    let parent = ParentDirectory::open(&tree.parent).expect("the parent opens");
    let [store] = listed_children(&parent);

    let removal = parent
        .remove_child_with_device_reader(&store, &device_with_mount)
        .expect("the removal keeps the mount and succeeds");

    assert_eq!(removal, DirectoryTreeRemoval::KeptOnOtherDevice);
    assert_eq!(entry_names(&tree.store), ["mounted"]);
    assert_eq!(read(&tree.store.join("mounted").join("kept")), b"mounted");
    assert_eq!(warnings.messages(), [KEPT_OTHER_DEVICE_WARNING]);
}

#[test]
fn a_listed_directory_replaced_before_removal_is_kept() {
    let tree = SetAsideTree::new();
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));
    let parent = ParentDirectory::open(&tree.parent).expect("the parent opens");
    let [store] = listed_children(&parent);
    fs::rename(&tree.store, tree.parent.join("moved")).expect("move the listed directory");
    fs::create_dir(&tree.store).expect("a replacement directory");
    fs::write(tree.store.join("replacement"), b"replacement").expect("replacement file");

    let removal = parent
        .remove_child_directory_tree(&store)
        .expect("the changed entry is skipped");

    assert_eq!(removal, DirectoryTreeRemoval::KeptChangedEntry);
    assert_eq!(read(&tree.store.join("replacement")), b"replacement");
    assert_eq!(
        read(&tree.parent.join("moved").join("000001.sst")),
        b"table"
    );
    assert_eq!(
        warnings.messages(),
        ["kept a directory entry that changed after it was listed"]
    );
}

#[test]
fn a_kept_mount_is_reported_when_a_sibling_fails() {
    let tree = SetAsideTree::new();
    let locked = tree.store.join("locked");
    fs::create_dir(&locked).expect("locked directory");
    fs::write(locked.join("file"), b"locked").expect("locked file");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o500)).expect("lock the directory");
    let warnings = WarningMessages::default();
    let _capture =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(warnings.clone()));

    let failure = remove_directory_tree_with_device_reader(
        &tree.parent,
        OsStr::new(STORE_NAME),
        &device_with_mount,
    )
    .expect_err("the locked file cannot be removed");

    fs::set_permissions(&locked, fs::Permissions::from_mode(0o700)).expect("unlock the directory");
    assert_eq!(failure.kind(), ErrorKind::PermissionDenied);
    assert_eq!(read(&tree.store.join("mounted").join("kept")), b"mounted");
    assert_eq!(entry_names(&tree.store), ["locked", "mounted"]);
    assert_eq!(warnings.messages(), [KEPT_OTHER_DEVICE_WARNING]);
}

const KEPT_OTHER_DEVICE_WARNING: &str = "kept a directory tree on a different device than its \
                                         parent; unmount it, then delete the directory by hand";

/// Returns the only directory listed in `parent`.
fn listed_children<const COUNT: usize>(parent: &ParentDirectory) -> [ChildDirectory; COUNT] {
    let children = parent.child_directories().expect("the parent lists");
    match children.try_into() {
        Ok(children) => children,
        Err(children) => panic!("expected {COUNT} directories, found {}", children.len()),
    }
}
