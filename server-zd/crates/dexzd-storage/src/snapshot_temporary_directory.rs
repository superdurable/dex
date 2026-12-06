// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use uuid::{Uuid, Version};

use crate::local_store::{StorageError, StorageResult};

/// Separates the store directory name from the UUIDv7 of its snapshot temporary directory.
const SNAPSHOT_TEMPORARY_INFIX: &str = ".snapshot-";

/// Name prefix of snapshot temporary directories that earlier releases created in the store's parent.
const LEGACY_SNAPSHOT_TEMPORARY_PREFIX: &str = "dexzd-snapshot-";

/// Name prefix of in-memory store snapshot directories in the system temporary directory.
const IN_MEMORY_SNAPSHOT_TEMPORARY_PREFIX: &str = "dexzd-memory-snapshot-";

/// A legacy name says no store, so only one older than this cannot belong to a running snapshot.
pub const LEGACY_SNAPSHOT_TEMPORARY_DIRECTORY_MINIMUM_AGE: Duration =
    Duration::from_secs(24 * 60 * 60);

/// A directory that holds one snapshot's checkpoint and is removed when dropped.
pub(crate) struct SnapshotTemporaryDirectory {
    pub(crate) path: PathBuf,
}

impl SnapshotTemporaryDirectory {
    /// Creates `<store>.snapshot-<uuidv7>` next to `store_directory`, or one in the system
    /// temporary directory without it.
    ///
    /// Returns an I/O error when the directory cannot be created, and
    /// [`StorageError::Invalid`] when `store_directory` has no final name, such as `/`.
    pub(crate) fn create(store_directory: Option<&Path>) -> StorageResult<Self> {
        let path = match store_directory {
            Some(store_directory) => {
                let Some((parent, mut name)) = snapshot_temporary_location(store_directory) else {
                    return Err(StorageError::Invalid(format!(
                        "local store directory {} has no final name for a snapshot directory",
                        store_directory.display()
                    )));
                };
                name.push(Uuid::now_v7().to_string());
                parent.join(name)
            }
            None => std::env::temp_dir().join(format!(
                "{IN_MEMORY_SNAPSHOT_TEMPORARY_PREFIX}{}",
                Uuid::now_v7()
            )),
        };
        fs::create_dir(&path)?;
        Ok(Self { path })
    }
}

impl Drop for SnapshotTemporaryDirectory {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.path) {
            tracing::warn!(path = %self.path.display(), %error, "failed to remove snapshot temporary directory");
        }
    }
}

/// Deletes `<store>.snapshot-<uuidv7>` and old legacy directories; call only while holding the
/// store open, before snapshots.
pub fn delete_leftover_snapshot_temporary_directories(store_directory: &Path, now: SystemTime) {
    let Some((parent, prefix)) = snapshot_temporary_location(store_directory) else {
        return;
    };
    let Some(prefix) = prefix.to_str() else {
        tracing::warn!(path = %store_directory.display(), "cannot match snapshot temporary directories of a local store without a UTF-8 name");
        return;
    };
    let leftovers = match list_leftover_snapshot_temporary_directories(parent, prefix, now) {
        Ok(leftovers) => leftovers,
        Err(error) => {
            tracing::warn!(path = %parent.display(), %error, "failed to list snapshot temporary directories");
            return;
        }
    };
    for path in leftovers {
        match fs::remove_dir_all(&path) {
            Ok(()) => {
                tracing::info!(path = %path.display(), "deleted a leftover snapshot temporary directory");
            }
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "failed to delete a leftover snapshot temporary directory");
            }
        }
    }
}

/// Returns the directory that holds snapshot temporary directories of `store_directory`, and
/// their name prefix `<store>.snapshot-`.
///
/// Returns `None` when `store_directory` has no final name, such as `/` or a path ending in `..`.
fn snapshot_temporary_location(store_directory: &Path) -> Option<(&Path, OsString)> {
    let mut prefix = store_directory.file_name()?.to_owned();
    prefix.push(SNAPSHOT_TEMPORARY_INFIX);
    let parent = match store_directory.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    };
    Some((parent, prefix))
}

/// Returns the paths of directories in `parent` named `<prefix><uuidv7>`, and of legacy
/// directories old enough at `now`, skipping entries that cannot be read.
///
/// Returns an I/O error only when `parent` cannot be listed.
fn list_leftover_snapshot_temporary_directories(
    parent: &Path,
    prefix: &str,
    now: SystemTime,
) -> Result<Vec<PathBuf>, std::io::Error> {
    let mut leftovers = Vec::new();
    for entry in fs::read_dir(parent)? {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                tracing::warn!(path = %parent.display(), %error, "skipped an unreadable entry while listing snapshot temporary directories");
                continue;
            }
        };
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) => {
                tracing::warn!(path = %entry.path().display(), %error, "skipped an entry of unknown type while listing snapshot temporary directories");
                continue;
            }
        };
        // Snapshots create real directories, so files and symbolic links are someone else's.
        if !file_type.is_dir() {
            continue;
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let is_leftover = if let Some(suffix) = name.strip_prefix(prefix) {
            parse_snapshot_temporary_id(suffix).is_some()
        } else if let Some(suffix) = name.strip_prefix(LEGACY_SNAPSHOT_TEMPORARY_PREFIX) {
            parse_snapshot_temporary_id(suffix)
                .is_some_and(|id| is_older_than_legacy_minimum_age(id, now))
        } else {
            false
        };
        if is_leftover {
            leftovers.push(entry.path());
        }
    }
    Ok(leftovers)
}

/// Returns the UUIDv7 that [`SnapshotTemporaryDirectory::create`] wrote as `suffix`, or `None`
/// for any other text.
fn parse_snapshot_temporary_id(suffix: &str) -> Option<Uuid> {
    let Ok(id) = Uuid::try_parse(suffix) else {
        return None;
    };
    // try_parse also accepts simple, braced, and URN forms that create never writes.
    let is_created_form =
        id.get_version() == Some(Version::SortRand) && id.hyphenated().to_string() == suffix;
    is_created_form.then_some(id)
}

/// Returns whether the UUIDv7 `id` was created at least the legacy minimum age before `now`.
///
/// Returns false for a creation time after `now`, such as after the host clock moved back.
fn is_older_than_legacy_minimum_age(id: Uuid, now: SystemTime) -> bool {
    let Some(timestamp) = id.get_timestamp() else {
        return false;
    };
    let (seconds, nanoseconds) = timestamp.to_unix();
    let created_at = SystemTime::UNIX_EPOCH + Duration::new(seconds, nanoseconds);
    now.duration_since(created_at)
        .is_ok_and(|age| age >= LEGACY_SNAPSHOT_TEMPORARY_DIRECTORY_MINIMUM_AGE)
}
