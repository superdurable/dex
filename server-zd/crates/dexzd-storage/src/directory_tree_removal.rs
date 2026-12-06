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
use std::os::fd::{AsFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use rustix::fs::{
    AtFlags, Dev, Dir, FileType, Mode, OFlags, Stat, fstat, openat, statat, unlinkat,
};
use rustix::io::Errno;

/// Returns the device of entry `name` from its `stat`; tests use it to stand in for a mount.
pub(crate) type EntryDeviceReader = dyn Fn(&CStr, &Stat) -> Dev;

/// What removing one directory entry and its tree did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryTreeRemoval {
    /// The entry and its whole tree are gone.
    Removed,
    /// Part of the tree is on a different device than the parent, such as a mount point, and
    /// stays.
    KeptOnOtherDevice,
    /// The entry, or a directory in its tree, is no longer the directory that was listed or
    /// opened. Removal stopped there, and what it had not removed yet stays.
    KeptChangedEntry,
}

/// A directory opened once to list its subdirectories and remove some of them.
///
/// Removal expects the directory and the removed trees to stay unchanged while it runs.
pub struct ParentDirectory {
    directory: OwnedFd,
    path: PathBuf,
    device: Dev,
}

/// A subdirectory listed by [`ParentDirectory::child_directories`], with its file identity.
pub struct ChildDirectory {
    name: CString,
    listed: Stat,
}

impl ChildDirectory {
    /// Returns the subdirectory's name in its parent.
    pub fn name(&self) -> &OsStr {
        OsStr::from_bytes(self.name.to_bytes())
    }
}

impl ParentDirectory {
    /// Opens the directory at `path`. Symbolic links in `path` itself are resolved here; the
    /// no-follow guarantee of removal applies to the entries below it.
    ///
    /// Returns the opened directory, or the I/O error of opening or reading it.
    pub fn open(path: &Path) -> io::Result<Self> {
        let directory = rustix::fs::open(
            path,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let device = fstat(&directory)?.st_dev;
        Ok(Self {
            directory,
            path: path.to_path_buf(),
            device,
        })
    }

    /// Lists the entries that are directories, not links, recording each one's identity.
    /// Entries that cannot be read are skipped with a warning.
    ///
    /// Returns the subdirectories in directory order, or the I/O error of listing the directory.
    pub fn child_directories(&self) -> io::Result<Vec<ChildDirectory>> {
        let mut children = Vec::new();
        for entry in Dir::read_from(&self.directory)? {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(path = %self.path.display(), %error, "skipped an unreadable directory entry");
                    continue;
                }
            };
            let name = entry.file_name();
            if is_dot_entry(name) {
                continue;
            }
            let listed = match statat(&self.directory, name, AtFlags::SYMLINK_NOFOLLOW) {
                Ok(listed) => listed,
                Err(Errno::NOENT) => continue,
                Err(error) => {
                    tracing::warn!(path = %self.entry_path(name).display(), %error, "skipped a directory entry of unknown type");
                    continue;
                }
            };
            if FileType::from_raw_mode(listed.st_mode) == FileType::Directory {
                children.push(ChildDirectory {
                    name: name.to_owned(),
                    listed,
                });
            }
        }
        Ok(children)
    }

    /// Removes `child` and its tree, fd-relative, never following links or leaving this
    /// directory's device. Logs a warning for each kept tree.
    ///
    /// Returns [`DirectoryTreeRemoval::Removed`] when the entry is gone, also when it was already
    /// missing. Returns [`DirectoryTreeRemoval::KeptOnOtherDevice`] when part of its tree is on
    /// another device, the entry itself included, and
    /// [`DirectoryTreeRemoval::KeptChangedEntry`] when it or a directory in its tree changed
    /// identity. Returns the first I/O error of removing an entry.
    pub fn remove_child_directory_tree(
        &self,
        child: &ChildDirectory,
    ) -> io::Result<DirectoryTreeRemoval> {
        self.remove_child_with_device_reader(child, &device_from_stat)
    }

    /// Runs [`Self::remove_child_directory_tree`], reading each entry's device with
    /// `read_entry_device`.
    pub(crate) fn remove_child_with_device_reader(
        &self,
        child: &ChildDirectory,
        read_entry_device: &EntryDeviceReader,
    ) -> io::Result<DirectoryTreeRemoval> {
        let name = child.name.as_c_str();
        let current = match statat(&self.directory, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(current) => current,
            Err(Errno::NOENT) => return Ok(DirectoryTreeRemoval::Removed),
            Err(error) => return Err(error.into()),
        };
        let mut never_expires = || false;
        let mut walk = TreeWalk::new(self.device, read_entry_device, &mut never_expires);
        // A mount root may refuse a read-only open, so the device is checked before opening.
        let removal = match walk.keep_changed_or_other_device(name, &child.listed, &current) {
            Some(kept) => kept,
            None => remove_directory_entry(&self.directory, name, &child.listed, &mut walk),
        };
        self.finish_removal(name, removal, &walk)
    }

    /// Logs each kind of kept tree that `walk` found, even when `removal` failed later.
    ///
    /// Returns the public result of `removal`, or its I/O error.
    fn finish_removal(
        &self,
        name: &CStr,
        removal: io::Result<TreeRemoval>,
        walk: &TreeWalk<'_>,
    ) -> io::Result<DirectoryTreeRemoval> {
        if walk.has_kept_other_device {
            tracing::warn!(path = %self.entry_path(name).display(), "kept a directory tree on a different device than its parent; unmount it, then delete the directory by hand");
        }
        if walk.has_kept_changed_entry {
            tracing::warn!(path = %self.entry_path(name).display(), "kept a directory entry that changed during cleanup");
        }
        match removal? {
            TreeRemoval::Removed => Ok(DirectoryTreeRemoval::Removed),
            TreeRemoval::KeptOnOtherDevice => Ok(DirectoryTreeRemoval::KeptOnOtherDevice),
            TreeRemoval::KeptChangedEntry => Ok(DirectoryTreeRemoval::KeptChangedEntry),
            TreeRemoval::OutOfTime => Err(io::Error::other(
                "removing a directory tree stopped at a time limit",
            )),
        }
    }

    fn entry_path(&self, name: &CStr) -> PathBuf {
        self.path.join(OsStr::from_bytes(name.to_bytes()))
    }
}

/// Removes entry `name` of `parent` and its tree, fd-relative, never following links or leaving
/// `parent`'s device. `parent` itself is resolved first and may be a symbolic link.
///
/// Returns [`DirectoryTreeRemoval::Removed`] when the entry is gone, also when it was already
/// missing, or [`DirectoryTreeRemoval::KeptOnOtherDevice`], after logging a warning, when part
/// of its tree is on another device. Returns [`DirectoryTreeRemoval::KeptChangedEntry`], after
/// logging a warning, when a directory of the tree changed identity during removal. Returns
/// `InvalidInput` for a name that is empty, `.`,
/// `..`, or contains `/` or a NUL byte, before any file system call. Returns the first I/O
/// error otherwise, such as when `parent` cannot be opened or an entry cannot be removed.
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
    let entry_name = single_entry_name(name)?;
    let parent_directory = ParentDirectory::open(parent)?;
    let mut never_expires = || false;
    let mut walk = TreeWalk::new(
        parent_directory.device,
        read_entry_device,
        &mut never_expires,
    );
    let removal = remove_entry_tree(&parent_directory.directory, &entry_name, &mut walk);
    parent_directory.finish_removal(&entry_name, removal, &walk)
}

/// Returns `name` as one directory entry name.
///
/// Returns `InvalidInput` when it is empty, `.`, `..`, or contains `/` or a NUL byte.
fn single_entry_name(name: &OsStr) -> io::Result<CString> {
    let bytes = name.as_bytes();
    if bytes.is_empty() || bytes == b"." || bytes == b".." || bytes.contains(&b'/') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "directory entry name is not one path component",
        ));
    }
    CString::new(bytes).map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "directory entry name contains a NUL byte",
        )
    })
}

/// Returns the device that `stat` reports for an entry.
pub(crate) fn device_from_stat(_name: &CStr, stat: &Stat) -> Dev {
    stat.st_dev
}

/// Returns whether `left` and `right` describe the same file.
fn is_same_file(left: &Stat, right: &Stat) -> bool {
    left.st_dev == right.st_dev && left.st_ino == right.st_ino
}

/// What removing one entry tree did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TreeRemoval {
    Removed,
    /// Part of the tree is on another device, such as a mount point, and stays.
    KeptOnOtherDevice,
    /// A directory of the tree changed identity during removal; the removal stopped there and
    /// the rest stays.
    KeptChangedEntry,
    OutOfTime,
}

/// The device, deadline, and findings of one tree removal.
pub(crate) struct TreeWalk<'a> {
    device: Dev,
    read_entry_device: &'a EntryDeviceReader,
    has_expired: &'a mut dyn FnMut() -> bool,
    /// Whether any subtree stayed because it is on another device.
    pub(crate) has_kept_other_device: bool,
    /// Whether any directory stayed because it changed identity.
    pub(crate) has_kept_changed_entry: bool,
}

impl<'a> TreeWalk<'a> {
    /// Starts a walk that stays on `device` and stops once `has_expired` returns true.
    pub(crate) fn new(
        device: Dev,
        read_entry_device: &'a EntryDeviceReader,
        has_expired: &'a mut dyn FnMut() -> bool,
    ) -> Self {
        Self {
            device,
            read_entry_device,
            has_expired,
            has_kept_other_device: false,
            has_kept_changed_entry: false,
        }
    }

    /// Records a subtree kept on another device.
    ///
    /// Returns [`TreeRemoval::KeptOnOtherDevice`].
    fn keep_other_device(&mut self) -> io::Result<TreeRemoval> {
        self.has_kept_other_device = true;
        Ok(TreeRemoval::KeptOnOtherDevice)
    }

    /// Compares entry `name`, seen earlier as `previous`, with `current`. A changed identity
    /// wins over another device, and also records another device when `current` is on one.
    ///
    /// Returns the kept result, or `None` when the entry is unchanged and on this walk's device.
    fn keep_changed_or_other_device(
        &mut self,
        name: &CStr,
        previous: &Stat,
        current: &Stat,
    ) -> Option<io::Result<TreeRemoval>> {
        let is_on_other_device = (self.read_entry_device)(name, current) != self.device;
        if !is_same_file(previous, current) {
            self.has_kept_other_device |= is_on_other_device;
            return Some(self.keep_changed_entry());
        }
        is_on_other_device.then(|| self.keep_other_device())
    }

    /// Records a directory kept because its name now refers to another file.
    ///
    /// Returns [`TreeRemoval::KeptChangedEntry`].
    fn keep_changed_entry(&mut self) -> io::Result<TreeRemoval> {
        self.has_kept_changed_entry = true;
        Ok(TreeRemoval::KeptChangedEntry)
    }
}

/// Removes entry `name` of `parent` and its tree on `device`; links are removed, never
/// followed. It stops once `has_expired` returns true, asked before each entry and unlink.
///
/// Returns what it removed, or the first I/O error. An entry that vanished counts as removed.
pub(crate) fn remove_entry_tree(
    parent: &impl AsFd,
    name: &CStr,
    walk: &mut TreeWalk<'_>,
) -> io::Result<TreeRemoval> {
    let entry = match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(entry) => entry,
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(error) => return Err(error.into()),
    };
    if (walk.read_entry_device)(name, &entry) != walk.device {
        return walk.keep_other_device();
    }
    if FileType::from_raw_mode(entry.st_mode) != FileType::Directory {
        if (walk.has_expired)() {
            return Ok(TreeRemoval::OutOfTime);
        }
        return unlink_entry(parent, name, AtFlags::empty());
    }
    remove_directory_entry(parent, name, &entry, walk)
}

/// Opens directory entry `name` of `parent`, which `observed` describes, and removes its tree.
///
/// Returns what it removed, or the first I/O error. A name that now refers to another file is
/// kept as [`TreeRemoval::KeptChangedEntry`].
fn remove_directory_entry(
    parent: &impl AsFd,
    name: &CStr,
    observed: &Stat,
    walk: &mut TreeWalk<'_>,
) -> io::Result<TreeRemoval> {
    let directory = match openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(directory) => directory,
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(Errno::LOOP | Errno::NOTDIR) => return walk.keep_changed_entry(),
        Err(error) => return Err(error.into()),
    };
    let opened = fstat(&directory)?;
    if let Some(kept) = walk.keep_changed_or_other_device(name, observed, &opened) {
        return kept;
    }
    remove_opened_directory_tree(parent, name, &directory, &opened, walk)
}

/// Removes the tree of `directory`, opened as entry `name` of `parent` with identity `opened`,
/// then the entry itself while `name` still refers to it.
///
/// Returns what it removed, or the first I/O error.
fn remove_opened_directory_tree(
    parent: &impl AsFd,
    name: &CStr,
    directory: &OwnedFd,
    opened: &Stat,
    walk: &mut TreeWalk<'_>,
) -> io::Result<TreeRemoval> {
    let mut is_complete = true;
    loop {
        let mut has_removed_entry = false;
        for child in Dir::read_from(directory)? {
            let child = child?;
            if is_dot_entry(child.file_name()) {
                continue;
            }
            if (walk.has_expired)() {
                return Ok(TreeRemoval::OutOfTime);
            }
            match remove_entry_tree(directory, child.file_name(), walk)? {
                TreeRemoval::Removed => has_removed_entry = true,
                TreeRemoval::KeptOnOtherDevice => is_complete = false,
                // Another listing would treat the replacement as stable, so the whole call stops.
                TreeRemoval::KeptChangedEntry => return Ok(TreeRemoval::KeptChangedEntry),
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
    if (walk.has_expired)() {
        return Ok(TreeRemoval::OutOfTime);
    }
    match statat(parent, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(current) if !is_same_file(&current, opened) => return walk.keep_changed_entry(),
        Ok(_) => {}
        Err(Errno::NOENT) => return Ok(TreeRemoval::Removed),
        Err(error) => return Err(error.into()),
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
