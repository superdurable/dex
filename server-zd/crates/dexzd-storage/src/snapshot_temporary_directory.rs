// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::ffi::{CStr, CString, OsString};
use std::fs;
use std::io::{self, Read};
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rustix::fs::{AtFlags, Dev, Dir, FileType, Mode, OFlags, fstat, openat, statat, unlinkat};
use rustix::io::Errno;
use uuid::{Uuid, Variant, Version};

use crate::local_store::StorageResult;

/// Appended to the store directory name to name the directory that owns its snapshot checkpoints.
const OWNED_DIRECTORY_SUFFIX: &str = ".snapshot-tmp";

/// Separates the owned directory name from the UUIDv7 of a copy that is still being prepared.
const PREPARING_INFIX: &str = ".preparing-";

/// File in the owned directory that names the store it belongs to.
const OWNER_MARKER_FILE_NAME: &str = "dexzd-snapshot-owner";

/// Start of the owner marker contents; the store directory name and a newline follow.
const OWNER_MARKER_PREFIX: &[u8] = b"dexzd snapshot checkpoints of store directory ";

/// Name prefix of a checkpoint directory outside an owned directory.
const LEGACY_PREFIX: &str = "dexzd-snapshot-";

/// Longest file name that common file systems accept.
const MAX_FILE_NAME_BYTES: usize = 255;

/// Length of a hyphenated UUID.
const HYPHENATED_UUID_BYTES: usize = 36;

/// A directory that holds one snapshot's checkpoint and is removed when dropped.
pub(crate) struct SnapshotTemporaryDirectory {
    pub(crate) path: PathBuf,
    removal: TemporaryDirectoryRemoval,
}

/// How [`SnapshotTemporaryDirectory`] removes its directory.
enum TemporaryDirectoryRemoval {
    /// The `<uuidv7>` entry `name` of the owned directory, removed without leaving its device.
    OwnedEntry {
        owned_directory: PathBuf,
        name: CString,
    },
    /// A `dexzd-snapshot-<uuidv7>` directory, removed recursively.
    Legacy,
}

impl SnapshotTemporaryDirectory {
    /// Creates a checkpoint directory in the store's owned directory, else a legacy one in
    /// `legacy_parent` or the temporary directory.
    ///
    /// Returns an I/O error when a directory cannot be created.
    pub(crate) fn create(
        store_directory: Option<&Path>,
        legacy_parent: Option<&Path>,
    ) -> StorageResult<Self> {
        if let Some(owned) = store_directory.and_then(OwnedCheckpointDirectory::locate)
            && owned.prepare()?
        {
            let id = Uuid::now_v7().to_string();
            let path = owned.path.join(&id);
            fs::create_dir(&path)?;
            let name = CString::new(id).expect("a UUID has no NUL byte");
            return Ok(Self {
                path,
                removal: TemporaryDirectoryRemoval::OwnedEntry {
                    owned_directory: owned.path,
                    name,
                },
            });
        }
        let base = legacy_parent.map_or_else(std::env::temp_dir, Path::to_path_buf);
        let path = base.join(format!("{LEGACY_PREFIX}{}", Uuid::now_v7()));
        fs::create_dir(&path)?;
        Ok(Self {
            path,
            removal: TemporaryDirectoryRemoval::Legacy,
        })
    }
}

impl Drop for SnapshotTemporaryDirectory {
    fn drop(&mut self) {
        let removed = match &self.removal {
            TemporaryDirectoryRemoval::OwnedEntry {
                owned_directory,
                name,
            } => delete_owned_entry(owned_directory, name),
            TemporaryDirectoryRemoval::Legacy => fs::remove_dir_all(&self.path),
        };
        if let Err(error) = removed {
            tracing::warn!(path = %self.path.display(), %error, "failed to remove snapshot temporary directory");
        }
    }
}

/// Deletes leftover checkpoints of the store at `store_directory`, which the caller holds open,
/// until `time_budget` ends.
pub(crate) fn delete_leftover_snapshot_checkpoints(store_directory: &Path, time_budget: Duration) {
    let Some(owned) = OwnedCheckpointDirectory::locate(store_directory) else {
        return;
    };
    match owned.ownership() {
        Ok(Ownership::Owned) => {}
        Ok(Ownership::Missing) => return,
        Ok(Ownership::NotOwned) => {
            tracing::warn!(path = %owned.path.display(), "kept a snapshot checkpoint directory without this store's owner marker");
            return;
        }
        Err(error) => {
            tracing::warn!(path = %owned.path.display(), %error, "failed to check the snapshot checkpoint directory");
            return;
        }
    }
    let deadline = Instant::now() + time_budget;
    if let Err(error) = delete_owned_entries(&owned.path, deadline) {
        tracing::warn!(path = %owned.path.display(), %error, "failed to delete leftover snapshot checkpoints");
    }
}

/// The directory `<store>.snapshot-tmp` next to a store directory, which holds its checkpoints.
struct OwnedCheckpointDirectory {
    parent: PathBuf,
    name: OsString,
    path: PathBuf,
    marker: Vec<u8>,
}

/// Whether an owned directory exists and carries its store's marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ownership {
    Owned,
    Missing,
    /// Another entry has the name: a file, link, mount point, or directory without the marker.
    NotOwned,
}

/// What removing one entry tree did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TreeRemoval {
    Removed,
    /// Part of the tree is on another device, such as a mount point, and stays.
    KeptOnOtherDevice,
    OutOfTime,
}

impl OwnedCheckpointDirectory {
    /// Returns the owned directory of `store_directory`.
    ///
    /// Returns `None` when `store_directory` has no final name, such as `/` or a path ending in
    /// `..`, or when that name is too long to extend.
    fn locate(store_directory: &Path) -> Option<Self> {
        let store_name = store_directory.file_name()?;
        let longest_name_bytes = store_name.len()
            + OWNED_DIRECTORY_SUFFIX.len()
            + PREPARING_INFIX.len()
            + HYPHENATED_UUID_BYTES;
        if longest_name_bytes > MAX_FILE_NAME_BYTES {
            return None;
        }
        let parent = match store_directory.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => parent,
            _ => Path::new("."),
        };
        let mut name = store_name.to_owned();
        name.push(OWNED_DIRECTORY_SUFFIX);
        let mut marker = OWNER_MARKER_PREFIX.to_vec();
        marker.extend_from_slice(store_name.as_bytes());
        marker.push(b'\n');
        Some(Self {
            parent: parent.to_path_buf(),
            path: parent.join(&name),
            name,
            marker,
        })
    }

    /// Creates the directory with its marker when missing.
    ///
    /// Returns whether it is this store's owned directory. Returns an I/O error when it cannot
    /// be created or checked.
    fn prepare(&self) -> io::Result<bool> {
        match self.ownership()? {
            Ownership::Owned => return Ok(true),
            Ownership::NotOwned => {
                tracing::warn!(path = %self.path.display(), "a snapshot checkpoint directory without this store's owner marker exists; using a legacy directory");
                return Ok(false);
            }
            Ownership::Missing => {}
        }
        let mut preparing_name = self.name.clone();
        preparing_name.push(PREPARING_INFIX);
        preparing_name.push(Uuid::now_v7().to_string());
        let preparing = self.parent.join(preparing_name);
        fs::create_dir(&preparing)?;
        // The rename publishes the directory together with its marker.
        let published = fs::write(preparing.join(OWNER_MARKER_FILE_NAME), &self.marker)
            .and_then(|()| fs::rename(&preparing, &self.path));
        if let Err(error) = published {
            remove_preparing_directory(&preparing);
            return Err(error);
        }
        Ok(self.ownership()? == Ownership::Owned)
    }

    /// Returns whether the owned directory exists on its parent's device with this store's marker.
    ///
    /// Returns an I/O error when it cannot be checked.
    fn ownership(&self) -> io::Result<Ownership> {
        let directory = match open_directory_without_following(&self.path) {
            Ok(directory) => directory,
            Err(Errno::NOENT) => return Ok(Ownership::Missing),
            Err(Errno::LOOP | Errno::NOTDIR) => return Ok(Ownership::NotOwned),
            Err(error) => return Err(error.into()),
        };
        if fstat(&directory)?.st_dev != rustix::fs::stat(&self.parent)?.st_dev {
            return Ok(Ownership::NotOwned);
        }
        let marker = match openat(
            &directory,
            OWNER_MARKER_FILE_NAME,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(marker) => marker,
            Err(Errno::NOENT | Errno::LOOP) => return Ok(Ownership::NotOwned),
            Err(error) => return Err(error.into()),
        };
        let marker_stat = fstat(&marker)?;
        let is_marker_sized =
            u64::try_from(marker_stat.st_size).ok() == u64::try_from(self.marker.len()).ok();
        if FileType::from_raw_mode(marker_stat.st_mode) != FileType::RegularFile || !is_marker_sized
        {
            return Ok(Ownership::NotOwned);
        }
        let mut contents = Vec::with_capacity(self.marker.len());
        fs::File::from(marker).read_to_end(&mut contents)?;
        Ok(if contents == self.marker {
            Ownership::Owned
        } else {
            Ownership::NotOwned
        })
    }
}

/// Removes a directory that [`OwnedCheckpointDirectory::prepare`] did not publish; failures only log.
fn remove_preparing_directory(preparing: &Path) {
    let marker = preparing.join(OWNER_MARKER_FILE_NAME);
    let removed = match fs::remove_file(&marker) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => fs::remove_dir(preparing),
    };
    if let Err(error) = removed {
        tracing::warn!(path = %preparing.display(), %error, "failed to remove an unpublished snapshot checkpoint directory");
    }
}

/// Deletes every `<uuidv7>` entry of the owned directory at `owned_path` until `deadline`.
///
/// Returns an I/O error when the directory cannot be opened or listed.
fn delete_owned_entries(owned_path: &Path, deadline: Instant) -> io::Result<()> {
    let directory = open_directory_without_following(owned_path)?;
    let device = fstat(&directory)?.st_dev;
    for name in list_entry_names(&directory)? {
        if name.as_bytes() == OWNER_MARKER_FILE_NAME.as_bytes() {
            continue;
        }
        let path = owned_path.join(std::ffi::OsStr::from_bytes(name.as_bytes()));
        if !is_checkpoint_name(&name) {
            tracing::warn!(path = %path.display(), "kept an unexpected entry in the snapshot checkpoint directory");
            continue;
        }
        if Instant::now() >= deadline {
            tracing::warn!(path = %owned_path.display(), "stopped deleting leftover snapshot checkpoints at the time budget; the next start continues");
            return Ok(());
        }
        match remove_entry_tree(&directory, &name, device, Some(deadline)) {
            Ok(TreeRemoval::Removed) => {
                tracing::info!(path = %path.display(), "deleted a leftover snapshot checkpoint");
            }
            Ok(TreeRemoval::KeptOnOtherDevice) => {
                tracing::warn!(path = %path.display(), "kept a leftover snapshot checkpoint that contains another file system");
            }
            Ok(TreeRemoval::OutOfTime) => {
                tracing::warn!(path = %owned_path.display(), "stopped deleting leftover snapshot checkpoints at the time budget; the next start continues");
                return Ok(());
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "failed to delete a leftover snapshot checkpoint");
            }
        }
    }
    Ok(())
}

/// Removes the `<uuidv7>` entry `name` of the owned directory at `owned_path`.
///
/// Returns an I/O error when the entry cannot be removed or part of it is on another device.
fn delete_owned_entry(owned_path: &Path, name: &CStr) -> io::Result<()> {
    let directory = open_directory_without_following(owned_path)?;
    let device = fstat(&directory)?.st_dev;
    match remove_entry_tree(&directory, name, device, None)? {
        TreeRemoval::Removed => Ok(()),
        TreeRemoval::KeptOnOtherDevice | TreeRemoval::OutOfTime => Err(io::Error::other(
            "part of the directory is on another file system",
        )),
    }
}

/// Removes entry `name` of `parent` and its tree on `device` until `deadline`; links are removed,
/// never followed.
///
/// Returns what it removed, or the first I/O error.
fn remove_entry_tree(
    parent: &impl AsFd,
    name: &CStr,
    device: Dev,
    deadline: Option<Instant>,
) -> io::Result<TreeRemoval> {
    let entry = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if entry.st_dev != device {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    if FileType::from_raw_mode(entry.st_mode) != FileType::Directory {
        unlinkat(parent, name, AtFlags::empty())?;
        return Ok(TreeRemoval::Removed);
    }
    let directory = openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    // The entry may have been replaced after statat.
    if fstat(&directory)?.st_dev != device {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    let mut is_complete = true;
    for child in list_entry_names(&directory)? {
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Ok(TreeRemoval::OutOfTime);
        }
        match remove_entry_tree(&directory, &child, device, deadline)? {
            TreeRemoval::Removed => {}
            TreeRemoval::KeptOnOtherDevice => is_complete = false,
            TreeRemoval::OutOfTime => return Ok(TreeRemoval::OutOfTime),
        }
    }
    if !is_complete {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    unlinkat(parent, name, AtFlags::REMOVEDIR)?;
    Ok(TreeRemoval::Removed)
}

/// Opens the directory at `path`, failing with `ELOOP` when it is a symbolic link.
fn open_directory_without_following(path: &Path) -> Result<OwnedFd, Errno> {
    rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
}

/// Returns the names in `directory` other than `.` and `..`.
///
/// Returns an I/O error when it cannot be listed.
fn list_entry_names(directory: &impl AsFd) -> io::Result<Vec<CString>> {
    let mut names = Vec::new();
    for entry in Dir::read_from(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        if name != c"." && name != c".." {
            names.push(name.to_owned());
        }
    }
    Ok(names)
}

/// Returns whether `name` is a UUIDv7 in the hyphenated form that [`SnapshotTemporaryDirectory`]
/// writes.
fn is_checkpoint_name(name: &CStr) -> bool {
    let Ok(text) = name.to_str() else {
        return false;
    };
    let Ok(id) = Uuid::try_parse(text) else {
        return false;
    };
    // try_parse also accepts simple, braced, and URN forms that create never writes.
    id.get_version() == Some(Version::SortRand)
        && id.get_variant() == Variant::RFC4122
        && id.hyphenated().to_string() == text
}
