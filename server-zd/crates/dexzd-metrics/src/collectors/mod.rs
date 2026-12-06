// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

#[cfg(target_os = "linux")]
pub(crate) mod process;

use std::fs::{self, DirEntry};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};

use prometheus_client::metrics::gauge::Gauge;

pub(crate) const LOCAL_STORAGE_FAMILY_NAME: &str = "dexzd_local_storage_bytes";

/// Store subdirectory where `dexzd-storage` keeps snapshot checkpoints.
const SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME: &str = "dexzd-snapshot-checkpoints";

#[derive(Debug)]
pub(crate) struct LocalStorageCollector {
    pub(crate) directory: PathBuf,
    pub(crate) gauge: Gauge,
}

impl prometheus_client::collector::Collector for LocalStorageCollector {
    fn encode(
        &self,
        mut encoder: prometheus_client::encoding::DescriptorEncoder,
    ) -> Result<(), std::fmt::Error> {
        match local_storage_bytes(&self.directory) {
            Ok(bytes) => {
                self.gauge.set(i64::try_from(bytes).unwrap_or(i64::MAX));
            }
            Err(error) => tracing::warn!(%error, "could not sample local storage bytes"),
        }
        let metric_encoder = encoder.encode_descriptor(
            LOCAL_STORAGE_FAMILY_NAME,
            "Local RocksDB SST, WAL, and blob file bytes.",
            None,
            prometheus_client::metrics::MetricType::Gauge,
        )?;
        prometheus_client::encoding::EncodeMetric::encode(&self.gauge, metric_encoder)
    }
}

fn local_storage_bytes(directory: &Path) -> io::Result<u64> {
    let mut size = 0_u64;
    let mut pending = vec![directory.to_path_buf()];
    while let Some(path) = pending.pop() {
        size = size.saturating_add(local_storage_directory_bytes(
            fs::read_dir(path)?,
            &mut pending,
        )?);
    }
    Ok(size)
}

fn local_storage_directory_bytes(
    entries: impl IntoIterator<Item = io::Result<DirEntry>>,
    pending: &mut Vec<PathBuf>,
) -> io::Result<u64> {
    let mut size = 0_u64;
    for entry in entries {
        let entry = entry?;
        let file_type = match entry.file_type() {
            Ok(file_type) => file_type,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let path = entry.path();
        if file_type.is_dir() {
            // Checkpoints hard-link store files, so counting them would count those bytes twice.
            if entry.file_name() != SNAPSHOT_CHECKPOINTS_DIRECTORY_NAME {
                pending.push(path);
            }
        } else if matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("sst" | "log" | "blob")
        ) {
            match entry.metadata() {
                Ok(metadata) => size = size.saturating_add(metadata.len()),
                Err(error) if error.kind() == ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            }
        }
    }
    Ok(size)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::{local_storage_bytes, local_storage_directory_bytes};

    #[test]
    fn local_storage_counts_sst_wal_and_blob_files() {
        let store = tempfile::tempdir().unwrap();
        let partition = store.path().join("partition");
        fs::create_dir(&partition).unwrap();
        fs::write(partition.join("000001.sst"), [0; 3]).unwrap();
        fs::write(partition.join("000002.log"), [0; 5]).unwrap();
        fs::write(partition.join("000003.blob"), [0; 13]).unwrap();
        fs::write(partition.join("MANIFEST-000004"), [0; 17]).unwrap();

        assert_eq!(local_storage_bytes(store.path()).unwrap(), 21);
    }

    #[test]
    fn local_storage_skips_snapshot_checkpoints() {
        let store = tempfile::tempdir().unwrap();
        fs::write(store.path().join("000001.sst"), [0; 3]).unwrap();
        let checkpoint = store
            .path()
            .join("dexzd-snapshot-checkpoints")
            .join("checkpoint");
        fs::create_dir_all(&checkpoint).unwrap();
        fs::hard_link(
            store.path().join("000001.sst"),
            checkpoint.join("000001.sst"),
        )
        .unwrap();
        fs::write(checkpoint.join("000002.log"), [0; 5]).unwrap();

        assert_eq!(local_storage_bytes(store.path()).unwrap(), 3);
    }

    #[test]
    fn local_storage_skips_files_removed_after_listing() {
        let store = tempfile::tempdir().unwrap();
        let removed_sst = store.path().join("000001.sst");
        fs::write(&removed_sst, [0; 13]).unwrap();
        fs::write(store.path().join("000002.log"), [0; 3]).unwrap();
        let entries: Vec<_> = fs::read_dir(store.path()).unwrap().collect();
        assert_eq!(entries.len(), 2);
        fs::remove_file(removed_sst).unwrap();

        let bytes = local_storage_directory_bytes(entries, &mut Vec::new()).unwrap();
        assert_eq!(bytes, 3);
    }
}
