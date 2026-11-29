// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! A restored store records its snapshot's cluster, and another cluster's snapshot never restores.

use std::sync::Mutex;

use dexzd_object_store::InMemoryObjectStore;

use crate::{
    InMemoryLocalStore, LocalReadView, LocalStoreIdentity, RocksDbStoreOptions, SnapshotIdentity,
    SnapshotUploadOptions, StorageError, create_snapshot, restore_snapshot_with_identity,
};

const SNAPSHOT_CLUSTER_ID: [u8; 16] = [7; 16];

#[tokio::test]
async fn a_restore_records_its_cluster_and_refuses_another_clusters_snapshot() {
    let directory = tempfile::tempdir().expect("temporary directory exists");
    let store = InMemoryLocalStore::new();
    let object_store = InMemoryObjectStore::new();
    let (manifest_key, _) = create_snapshot(
        &store,
        &object_store,
        &SnapshotIdentity {
            cluster_id: SNAPSHOT_CLUSTER_ID,
            node_id: "node-a".into(),
            created_at_unix_micros: 10,
        },
        1,
        &Mutex::new(()),
        SnapshotUploadOptions::default(),
    )
    .await
    .expect("memory snapshot uploads");

    let other_target = directory.path().join("other-cluster");
    let error = match restore_snapshot_with_identity(
        &object_store,
        &manifest_key,
        &other_target,
        RocksDbStoreOptions::default(),
        &LocalStoreIdentity {
            lineage_id: uuid::Uuid::now_v7(),
            cluster_id: [8; 16],
        },
    )
    .await
    {
        Ok(_) => panic!("another cluster's snapshot must not restore"),
        Err(error) => error,
    };
    assert!(matches!(
        error,
        StorageError::SnapshotOfAnotherCluster { .. }
    ));
    assert!(
        !other_target.exists(),
        "the refusal comes before any download"
    );

    let lineage_id = uuid::Uuid::now_v7();
    let restored = restore_snapshot_with_identity(
        &object_store,
        &manifest_key,
        &directory.path().join("same-cluster"),
        RocksDbStoreOptions::default(),
        &LocalStoreIdentity {
            lineage_id,
            cluster_id: SNAPSHOT_CLUSTER_ID,
        },
    )
    .await
    .expect("the cluster's own snapshot restores");
    let node_meta = restored
        .node_meta()
        .expect("metadata reads")
        .expect("metadata exists");
    assert_eq!(node_meta.lineage_id, lineage_id.as_bytes().to_vec());
    assert_eq!(node_meta.cluster_id, SNAPSHOT_CLUSTER_ID.to_vec());
}
