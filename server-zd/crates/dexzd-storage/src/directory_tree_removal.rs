// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Removal of a directory tree through directory file descriptors, without following links or
//! leaving the device it starts on.

use std::ffi::{CStr, CString, OsStr};
use std::io;
use std::os::fd::AsFd;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;

use rustix::fs::{
    AtFlags, Dev, Dir, FileType, Mode, OFlags, Stat, fstat, openat, statat, unlinkat,
};
use rustix::io::Errno;

/// Returns the device of entry `name` from its `stat`; tests use it to stand in for a mount.
pub(crate) type EntryDeviceReader = dyn Fn(&CStr, &Stat) -> Dev;

/// What [`remove_directory_tree_on_parent_device`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryTreeRemoval {
    /// The entry and its whole tree are gone.
    Removed,
    /// Part of the tree is on another device, such as a mount point, and stays.
    KeptOnOtherDevice,
}

/// What removing one entry tree did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TreeRemoval {
    Removed,
    /// Part of the tree is on another device, such as a mount point, and stays.
    KeptOnOtherDevice,
    OutOfTime,
}

/// Removes entry `name` of `parent` and its tree, fd-relative, never following links or leaving
/// `parent`'s device.
///
/// Returns [`DirectoryTreeRemoval::Removed`] when the entry is gone, also when it was already
/// missing, or [`DirectoryTreeRemoval::KeptOnOtherDevice`], after logging a warning, when part
/// of its tree is on another device. Returns the first I/O error, such as when `parent` cannot
/// be opened or an entry cannot be removed.
pub fn remove_directory_tree_on_parent_device(
    parent: &Path,
    name: &OsStr,
) -> io::Result<DirectoryTreeRemoval> {
    remove_directory_tree_with_device_reader(parent, name, &device_from_stat)
}

/// Runs [`remove_directory_tree_on_parent_device`], reading each entry's device with
/// `read_entry_device`.
pub(crate) fn remove_directory_tree_with_device_reader(
    parent: &Path,
    name: &OsStr,
    read_entry_device: &EntryDeviceReader,
) -> io::Result<DirectoryTreeRemoval> {
    let parent_directory = rustix::fs::open(
        parent,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let device = fstat(&parent_directory)?.st_dev;
    let entry_name = CString::new(name.as_bytes()).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "a directory entry name has no NUL byte",
        )
    })?;
    let removal = remove_entry_tree(
        &parent_directory,
        &entry_name,
        device,
        read_entry_device,
        &mut || false,
    )?;
    match removal {
        TreeRemoval::Removed => Ok(DirectoryTreeRemoval::Removed),
        TreeRemoval::KeptOnOtherDevice => {
            tracing::warn!(path = %parent.join(name).display(), "kept a directory that contains another file system; unmount it, then delete the directory by hand");
            Ok(DirectoryTreeRemoval::KeptOnOtherDevice)
        }
        TreeRemoval::OutOfTime => Err(io::Error::other(
            "removing a directory tree stopped at a time limit",
        )),
    }
}

/// Returns the device that `stat` reports for an entry.
pub(crate) fn device_from_stat(_name: &CStr, stat: &Stat) -> Dev {
    stat.st_dev
}

/// Removes entry `name` of `parent` and its tree on `device`; links are removed, never
/// followed. It stops once `has_expired` returns true, asked before each entry and unlink.
///
/// Returns what it removed, or the first I/O error. An entry that vanished counts as removed.
pub(crate) fn remove_entry_tree(
    parent: &impl AsFd,
    name: &CStr,
    device: Dev,
    read_entry_device: &EntryDeviceReader,
    has_expired: &mut dyn FnMut() -> bool,
) -> io::Result<TreeRemoval> {
    let entry = match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(entry) => entry,
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(error) => return Err(error.into()),
    };
    if read_entry_device(name, &entry) != device {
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
    if read_entry_device(name, &fstat(&directory)?) != device {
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
            match remove_entry_tree(
                &directory,
                child.file_name(),
                device,
                read_entry_device,
                has_expired,
            )? {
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

/// Returns whether `name` is `.` or `..`.
pub(crate) fn is_dot_entry(name: &CStr) -> bool {
    name == c"." || name == c".."
}
