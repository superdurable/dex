// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::ffi::{CStr, CString, OsStr};
use std::fs;
use std::io;
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::time::Instant;

use rustix::fs::{
    AtFlags, Dev, Dir, FileType, Mode, OFlags, fstat, mkdirat, openat, statat, unlinkat,
};
use rustix::io::Errno;
use uuid::{Uuid, Variant, Version};

use crate::local_store::StorageResult;

/// Store subdirectory holding snapshot checkpoints; only the store's lock holder uses it.
///
/// `dexzd-metrics` skips the same name when it sizes the store.
const SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME: &str = "dexzd-snapshot-checkpoints";

/// Name prefix of a checkpoint directory outside a store directory.
const LEGACY_PREFIX: &str = "dexzd-snapshot-";

/// A directory that holds one snapshot's checkpoint and is removed when dropped.
pub(crate) struct SnapshotTemporaryDirectory {
    pub(crate) path: PathBuf,
    removal: TemporaryDirectoryRemoval,
}

/// How [`SnapshotTemporaryDirectory`] removes its directory.
enum TemporaryDirectoryRemoval {
    /// Entry `name` of the store's checkpoints directory, removed without leaving its device.
    InStore {
        store_directory: PathBuf,
        name: CString,
    },
    /// A `dexzd-snapshot-<uuidv7>` directory, removed recursively.
    Legacy,
}

impl SnapshotTemporaryDirectory {
    /// Runs `export` once on a new temporary directory and keeps that directory for the upload.
    ///
    /// The directory is `<store>/dexzd-snapshot-checkpoints/<uuidv7>`. It is a
    /// `dexzd-snapshot-<uuidv7>` directory in `legacy_parent`, or in the temporary directory,
    /// when `store_directory` is `None` or its checkpoints path is unusable. It is also a legacy
    /// directory when the `mkdirat` of the checkpoints or UUID directory, or the `openat` of the
    /// checkpoints directory, fails with permission denied or a name that is too long.
    ///
    /// Returns the directory with the value of `export`, or the first error, including any error
    /// of `export` or of the device checks.
    pub(crate) fn export_into_new<T>(
        store_directory: Option<&Path>,
        legacy_parent: Option<&Path>,
        export: impl FnOnce(&Path) -> StorageResult<T>,
    ) -> StorageResult<(Self, T)> {
        Self::export_into_new_with_device_reader(
            store_directory,
            legacy_parent,
            &read_device,
            export,
        )
    }

    /// Runs [`Self::export_into_new`], reading each directory's device with `read_device`.
    pub(crate) fn export_into_new_with_device_reader<T>(
        store_directory: Option<&Path>,
        legacy_parent: Option<&Path>,
        read_device: &dyn Fn(&OwnedFd) -> io::Result<Dev>,
        export: impl FnOnce(&Path) -> StorageResult<T>,
    ) -> StorageResult<(Self, T)> {
        let temporary = match store_directory {
            Some(store_directory) => {
                let store = open_store_directory(store_directory)?;
                match Self::create_in_store(&store, store_directory, read_device) {
                    Ok(Some(temporary)) => temporary,
                    Ok(None) => Self::create_legacy(legacy_parent)?,
                    Err(InStoreCreationFailure::DirectoryCall(error))
                        if is_in_store_layout_failure(&error) =>
                    {
                        tracing::warn!(path = %store_directory.join(SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME).display(), %error, "cannot create a snapshot directory inside the store directory; using a legacy directory");
                        Self::create_legacy(legacy_parent)?
                    }
                    Err(
                        InStoreCreationFailure::DirectoryCall(error)
                        | InStoreCreationFailure::DeviceCheck(error),
                    ) => return Err(error.into()),
                }
            }
            None => Self::create_legacy(legacy_parent)?,
        };
        let exported = export(&temporary.path)?;
        Ok((temporary, exported))
    }

    /// Creates `<store_directory>/dexzd-snapshot-checkpoints/<uuidv7>` through the open store
    /// directory `store`. The checkpoints directory is reserved and stays, even when empty.
    ///
    /// Returns `None` when the checkpoints path is a link, not a directory, or another file
    /// system. Returns the failed call's I/O error, marked by the step that failed.
    fn create_in_store(
        store: &OwnedFd,
        store_directory: &Path,
        read_device: &dyn Fn(&OwnedFd) -> io::Result<Dev>,
    ) -> Result<Option<Self>, InStoreCreationFailure> {
        match mkdirat(store, SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME, Mode::RWXU) {
            Ok(()) | Err(Errno::EXIST) => {}
            Err(error) => return Err(InStoreCreationFailure::DirectoryCall(error.into())),
        }
        let Some(checkpoints) = open_checkpoints_root(store, store_directory)
            .map_err(InStoreCreationFailure::DirectoryCall)?
        else {
            return Ok(None);
        };
        let device = device_on_store_device(store, &checkpoints, store_directory, read_device)
            .map_err(InStoreCreationFailure::DeviceCheck)?;
        if device.is_none() {
            return Ok(None);
        }
        let id = Uuid::now_v7().to_string();
        mkdirat(&checkpoints, id.as_str(), Mode::RWXU)
            .map_err(|error| InStoreCreationFailure::DirectoryCall(error.into()))?;
        Ok(Some(Self {
            path: store_directory
                .join(SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME)
                .join(&id),
            removal: TemporaryDirectoryRemoval::InStore {
                store_directory: store_directory.to_path_buf(),
                name: CString::new(id).expect("a UUID has no NUL byte"),
            },
        }))
    }

    /// Creates a `dexzd-snapshot-<uuidv7>` directory in `legacy_parent` or the temporary
    /// directory.
    ///
    /// Returns an I/O error when it cannot be created.
    fn create_legacy(legacy_parent: Option<&Path>) -> StorageResult<Self> {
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
            TemporaryDirectoryRemoval::InStore {
                store_directory,
                name,
            } => delete_checkpoint(store_directory, name),
            TemporaryDirectoryRemoval::Legacy => fs::remove_dir_all(&self.path),
        };
        if let Err(error) = removed {
            tracing::warn!(path = %self.path.display(), %error, "failed to remove snapshot temporary directory");
        }
    }
}

/// Which step of creating the in-store checkpoint directory failed.
enum InStoreCreationFailure {
    /// A `mkdirat` or the `openat` of the checkpoints directory; some errnos use the legacy
    /// location.
    DirectoryCall(io::Error),
    /// Reading a device for the device check; the error is returned as is.
    DeviceCheck(io::Error),
}

/// Deletes leftover checkpoints in `<store_directory>/dexzd-snapshot-checkpoints` until
/// `deadline`; the caller holds the store open.
pub(crate) fn delete_leftover_snapshot_checkpoints(store_directory: &Path, deadline: Instant) {
    delete_leftover_snapshot_checkpoints_until(store_directory, &mut || Instant::now() >= deadline);
}

/// Deletes the UUIDv7-named entries of `<store_directory>/dexzd-snapshot-checkpoints` and keeps
/// every other entry.
///
/// It stops once `has_expired` returns true. It asks before it opens the store directory, before
/// it opens the checkpoints directory, before it handles each entry, and before each unlink.
/// Failures only log; a later call continues.
pub(crate) fn delete_leftover_snapshot_checkpoints_until(
    store_directory: &Path,
    has_expired: &mut dyn FnMut() -> bool,
) {
    let checkpoints_path = store_directory.join(SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME);
    let out_of_time = || {
        tracing::warn!(path = %checkpoints_path.display(), "stopped deleting leftover snapshot checkpoints at the time limit; the next start continues");
    };
    if has_expired() {
        out_of_time();
        return;
    }
    let store = match open_store_directory(store_directory) {
        Ok(store) => store,
        Err(error) => {
            tracing::warn!(path = %store_directory.display(), %error, "failed to open the store directory to delete leftover snapshot checkpoints");
            return;
        }
    };
    if has_expired() {
        out_of_time();
        return;
    }
    let (checkpoints, device) = match open_checkpoints_directory_in(&store, store_directory) {
        Ok(Some(opened)) => opened,
        Ok(None) => return,
        Err(error) => {
            tracing::warn!(path = %checkpoints_path.display(), %error, "failed to open the snapshot checkpoints directory");
            return;
        }
    };
    // Some file systems skip entries that a listing unlinks as it goes, so list again.
    loop {
        match delete_listed_checkpoints(&checkpoints, &checkpoints_path, device, has_expired) {
            Ok(CheckpointsPass::RemovedSome) => {}
            Ok(CheckpointsPass::RemovedNone) => return,
            Ok(CheckpointsPass::OutOfTime) => {
                out_of_time();
                return;
            }
            Err(error) => {
                tracing::warn!(path = %checkpoints_path.display(), %error, "failed to list leftover snapshot checkpoints");
                return;
            }
        }
    }
}

/// What one listing pass over the checkpoints directory did.
enum CheckpointsPass {
    RemovedSome,
    RemovedNone,
    OutOfTime,
}

/// Deletes the UUIDv7-named entries of one listing of `checkpoints`, at `checkpoints_path`.
///
/// Returns what the pass did, or the listing error. Each entry's failure only logs.
fn delete_listed_checkpoints(
    checkpoints: &OwnedFd,
    checkpoints_path: &Path,
    device: Dev,
    has_expired: &mut dyn FnMut() -> bool,
) -> io::Result<CheckpointsPass> {
    let mut pass = CheckpointsPass::RemovedNone;
    for entry in Dir::read_from(checkpoints)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_dot_entry(name) {
            continue;
        }
        if has_expired() {
            return Ok(CheckpointsPass::OutOfTime);
        }
        let path = checkpoints_path.join(OsStr::from_bytes(name.to_bytes()));
        if !name.to_str().is_ok_and(is_checkpoint_name) {
            tracing::info!(path = %path.display(), "kept an entry that is not a snapshot checkpoint");
            continue;
        }
        match remove_entry_tree(checkpoints, name, device, has_expired) {
            Ok(TreeRemoval::Removed) => {
                pass = CheckpointsPass::RemovedSome;
                tracing::info!(path = %path.display(), "deleted a leftover snapshot checkpoint");
            }
            Ok(TreeRemoval::KeptOnOtherDevice) => {
                tracing::warn!(path = %path.display(), "kept a leftover snapshot checkpoint that contains another file system");
            }
            Ok(TreeRemoval::OutOfTime) => return Ok(CheckpointsPass::OutOfTime),
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "failed to delete a leftover snapshot checkpoint");
            }
        }
    }
    Ok(pass)
}

/// What removing one entry tree did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TreeRemoval {
    Removed,
    /// Part of the tree is on another device, such as a mount point, and stays.
    KeptOnOtherDevice,
    OutOfTime,
}

/// Returns whether `error` is permission denied or a name that is too long.
fn is_in_store_layout_failure(error: &io::Error) -> bool {
    error.raw_os_error().is_some_and(|code| {
        [Errno::ACCESS, Errno::PERM, Errno::NAMETOOLONG]
            .iter()
            .any(|errno| errno.raw_os_error() == code)
    })
}

/// Opens the checkpoints directory of `store_directory` with its device.
///
/// Returns `None` when it is missing or is not a directory on the store's device. Returns an
/// I/O error when the store directory cannot be opened.
fn open_checkpoints_directory(store_directory: &Path) -> io::Result<Option<(OwnedFd, Dev)>> {
    let store = open_store_directory(store_directory)?;
    open_checkpoints_directory_in(&store, store_directory)
}

/// Opens the checkpoints directory in the open store directory `store`, at `store_directory`.
///
/// Returns `None` when it is missing, a link, not a directory, or on another device. Returns
/// an I/O error for other open failures and for device read failures.
fn open_checkpoints_directory_in(
    store: &OwnedFd,
    store_directory: &Path,
) -> io::Result<Option<(OwnedFd, Dev)>> {
    let Some(checkpoints) = open_checkpoints_root(store, store_directory)? else {
        return Ok(None);
    };
    let device = device_on_store_device(store, &checkpoints, store_directory, &read_device)?;
    Ok(device.map(|device| (checkpoints, device)))
}

/// Opens the checkpoints directory in the open store directory `store` without following links.
///
/// Returns `None` when it is missing, a link, or not a directory, or the `openat` error.
fn open_checkpoints_root(store: &OwnedFd, store_directory: &Path) -> io::Result<Option<OwnedFd>> {
    match openat(
        store,
        SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(checkpoints) => Ok(Some(checkpoints)),
        Err(Errno::NOENT) => Ok(None),
        Err(Errno::LOOP | Errno::NOTDIR) => {
            tracing::warn!(path = %store_directory.join(SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME).display(), "skipped the snapshot checkpoints path, which is not a directory");
            Ok(None)
        }
        Err(error) => Err(error.into()),
    }
}

/// Reads the device of `checkpoints` and of the store directory `store` with `read_device`.
///
/// Returns the device when both match, `None` when they differ, or the read error.
fn device_on_store_device(
    store: &OwnedFd,
    checkpoints: &OwnedFd,
    store_directory: &Path,
    read_device: &dyn Fn(&OwnedFd) -> io::Result<Dev>,
) -> io::Result<Option<Dev>> {
    let device = read_device(checkpoints)?;
    if device != read_device(store)? {
        tracing::warn!(path = %store_directory.join(SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME).display(), "skipped the snapshot checkpoints directory, which is another file system");
        return Ok(None);
    }
    Ok(Some(device))
}

/// Returns the device of the open file `file`, or the `fstat` error.
fn read_device(file: &OwnedFd) -> io::Result<Dev> {
    Ok(fstat(file)?.st_dev)
}

/// Removes checkpoint `name` of the checkpoints directory of `store_directory`.
///
/// Returns an I/O error when it cannot be removed or part of it is on another device.
fn delete_checkpoint(store_directory: &Path, name: &CStr) -> io::Result<()> {
    let Some((checkpoints, device)) = open_checkpoints_directory(store_directory)? else {
        return Err(io::Error::other(
            "the snapshot checkpoints directory is gone",
        ));
    };
    match remove_entry_tree(&checkpoints, name, device, &mut || false)? {
        TreeRemoval::Removed => Ok(()),
        TreeRemoval::KeptOnOtherDevice | TreeRemoval::OutOfTime => Err(io::Error::other(
            "part of the directory is on another file system",
        )),
    }
}

/// Removes entry `name` of `parent` and its tree on `device`; links are removed, never
/// followed. It stops once `has_expired` returns true, asked before each entry and unlink.
///
/// Returns what it removed, or the first I/O error. An entry that vanished counts as removed.
fn remove_entry_tree(
    parent: &impl AsFd,
    name: &CStr,
    device: Dev,
    has_expired: &mut dyn FnMut() -> bool,
) -> io::Result<TreeRemoval> {
    let entry = match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(entry) => entry,
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(error) => return Err(error.into()),
    };
    if entry.st_dev != device {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    if FileType::from_raw_mode(entry.st_mode) != FileType::Directory {
        if has_expired() {
            return Ok(TreeRemoval::OutOfTime);
        }
        return unlink_entry(parent, name, AtFlags::empty());
    }
    let directory = match openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(directory) => directory,
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(error) => return Err(error.into()),
    };
    // The entry may have been replaced after statat.
    if fstat(&directory)?.st_dev != device {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    let mut is_complete = true;
    loop {
        let mut has_removed_entry = false;
        for child in Dir::read_from(&directory)? {
            let child = child?;
            if is_dot_entry(child.file_name()) {
                continue;
            }
            if has_expired() {
                return Ok(TreeRemoval::OutOfTime);
            }
            match remove_entry_tree(&directory, child.file_name(), device, has_expired)? {
                TreeRemoval::Removed => has_removed_entry = true,
                TreeRemoval::KeptOnOtherDevice => is_complete = false,
                TreeRemoval::OutOfTime => return Ok(TreeRemoval::OutOfTime),
            }
        }
        // Some file systems skip entries that a listing unlinks as it goes, so list again.
        if !has_removed_entry {
            break;
        }
    }
    if !is_complete {
        return Ok(TreeRemoval::KeptOnOtherDevice);
    }
    if has_expired() {
        return Ok(TreeRemoval::OutOfTime);
    }
    unlink_entry(parent, name, AtFlags::REMOVEDIR)
}

/// Unlinks entry `name` of `parent` with `flags`.
///
/// Returns [`TreeRemoval::Removed`], also when the entry already vanished, or the I/O error.
fn unlink_entry(parent: &impl AsFd, name: &CStr, flags: AtFlags) -> io::Result<TreeRemoval> {
    match unlinkat(parent, name, flags) {
        Ok(()) | Err(Errno::NOENT) => Ok(TreeRemoval::Removed),
        Err(error) => Err(error.into()),
    }
}

/// Opens the store directory at `path`, following links as RocksDB does.
fn open_store_directory(path: &Path) -> io::Result<OwnedFd> {
    Ok(rustix::fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )?)
}

/// Returns whether `name` is a lowercase hyphenated UUIDv7, the form checkpoint directories use.
fn is_checkpoint_name(name: &str) -> bool {
    Uuid::try_parse(name).is_ok_and(|id| {
        id.get_version() == Some(Version::SortRand)
            && id.get_variant() == Variant::RFC4122
            && id.hyphenated().to_string() == name
    })
}

/// Returns whether `name` is `.` or `..`.
fn is_dot_entry(name: &CStr) -> bool {
    name == c"." || name == c".."
}
