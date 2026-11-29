// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Cluster identity and version barrier of a test-only application that embeds server-zd.

use std::ops::RangeInclusive;

use bytes::Bytes;
use dexzd_clock::SystemWallClock;
use dexzd_cluster_metadata::{
    APPLICATION_VERSION_SEAL_FORMAT_VERSION, ClusterConfig, EmbeddingApplication,
    METADATA_FORMAT_VERSION, ManifestChange, MetadataError, NodeConfig, bootstrap_or_validate,
    create_initial_manifest, read_cluster, read_manifest, record_application_version_seal,
    update_manifest, validate_application_version_seal_snapshot,
};
use dexzd_object_store::{InMemoryObjectStore, ObjectStore, WriteCondition};
use dexzd_protocol::dexzd::v1::{
    ApplicationVersionSealSnapshot, ClusterObject, LogPosition, Manifest, PartitionAppliedPosition,
    SnapshotReference, VersionBarrier,
};
use prost::Message;

const TEST_APPLICATION_NAME: &str = "test-embedding-application";

/// The cluster object as server-zd encoded it before it recorded a creating application.
#[derive(Clone, PartialEq, prost::Message)]
struct ClusterObjectBeforeCreatingApplication {
    #[prost(uint32, tag = "1")]
    format_version: u32,
    #[prost(bytes = "vec", tag = "2")]
    cluster_id: Vec<u8>,
    #[prost(uint32, tag = "3")]
    partition_count: u32,
    #[prost(int32, tag = "4")]
    partition_hash_algorithm: i32,
    #[prost(bytes = "vec", tag = "5")]
    partition_hash_key: Vec<u8>,
    #[prost(uint32, tag = "6")]
    key_layout_version: u32,
    #[prost(int64, tag = "7")]
    created_at_unix_micros: i64,
}

fn application(
    name: &str,
    key_layout_version: u32,
    supported_versions: RangeInclusive<u32>,
    current_version: u32,
) -> EmbeddingApplication {
    EmbeddingApplication {
        name: name.to_owned(),
        key_layout_version,
        supported_versions,
        current_version,
    }
}

fn test_application() -> EmbeddingApplication {
    application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=1, 1)
}

fn application_config(application: EmbeddingApplication) -> ClusterConfig {
    ClusterConfig {
        partition_count: 4,
        embedding_application: Some(application),
    }
}

fn server_zd_config() -> ClusterConfig {
    ClusterConfig {
        partition_count: 4,
        embedding_application: None,
    }
}

fn node() -> NodeConfig {
    NodeConfig {
        node_id: "node-a".to_owned(),
        incarnation: 1,
        internal_address: "127.0.0.1:9000".to_owned(),
    }
}

/// Creates a cluster with `creator`, then returns the error of opening it with `opener`.
async fn open_error(creator: &ClusterConfig, opener: &ClusterConfig) -> MetadataError {
    let store = InMemoryObjectStore::new();
    bootstrap_or_validate(&store, &SystemWallClock, creator)
        .await
        .expect("the creator creates the cluster");
    bootstrap_or_validate(&store, &SystemWallClock, creator)
        .await
        .expect("the creator reopens its cluster");
    read_cluster(&store, opener)
        .await
        .expect_err("the opener rejects the cluster")
}

fn assert_mismatch(error: &MetadataError, expected_field: &str) {
    assert!(
        matches!(error, MetadataError::ClusterMismatch { field, .. } if *field == expected_field),
        "{error}"
    );
}

#[tokio::test]
async fn server_zd_and_an_embedding_application_reject_each_others_clusters() {
    let application_config = application_config(test_application());
    let error = open_error(&application_config, &server_zd_config()).await;
    assert_mismatch(&error, "creating application");
    assert_eq!(
        error.to_string(),
        "cluster creating application mismatch: configured server-zd with key layout version 1, \
         stored embedding application \"test-embedding-application\" with key layout version \
         2147483649"
    );
    let error = open_error(&server_zd_config(), &application_config).await;
    assert_mismatch(&error, "creating application");
}

#[tokio::test]
async fn the_creator_is_compared_before_the_partition_count() {
    let application_config = ClusterConfig {
        partition_count: 8,
        ..application_config(test_application())
    };
    let error = open_error(&application_config, &server_zd_config()).await;
    assert_mismatch(&error, "creating application");
}

#[tokio::test]
async fn two_embedding_applications_reject_each_others_clusters() {
    let first = application_config(test_application());
    let other_name =
        application_config(application("other-test-application", 0x8000_0001, 1..=1, 1));
    assert_mismatch(
        &open_error(&first, &other_name).await,
        "creating application",
    );
    let other_layout =
        application_config(application(TEST_APPLICATION_NAME, 0x8000_0002, 1..=1, 1));
    let error = open_error(&first, &other_layout).await;
    assert_mismatch(&error, "key layout version");
    assert!(
        error
            .to_string()
            .contains("\"test-embedding-application\" with key layout version 2147483649"),
        "{error}"
    );
}

#[tokio::test]
async fn server_zd_opens_only_its_own_key_layout_version() {
    let store = InMemoryObjectStore::new();
    bootstrap_or_validate(&store, &SystemWallClock, &server_zd_config())
        .await
        .expect("bootstrap");
    let mut stored = ClusterObject::decode(
        store
            .get("cluster")
            .await
            .expect("read cluster object")
            .expect("cluster object exists")
            .bytes,
    )
    .expect("decode cluster object");
    for other_layout_version in [2, 0x8000_0001] {
        stored.key_layout_version = other_layout_version;
        store
            .put(
                "cluster",
                Bytes::from(stored.encode_to_vec()),
                WriteCondition::Unconditional,
            )
            .await
            .expect("rewrite cluster object");
        let error = read_cluster(&store, &server_zd_config())
            .await
            .expect_err("server-zd rejects another key layout version");
        assert_mismatch(&error, "key layout version");
    }
}

#[tokio::test]
async fn a_server_zd_cluster_keeps_its_earlier_encoding_and_application_version_0() {
    let store = InMemoryObjectStore::new();
    let bootstrap = bootstrap_or_validate(&store, &SystemWallClock, &server_zd_config())
        .await
        .expect("bootstrap");
    assert_eq!(bootstrap.cluster.creating_application, "");
    assert_eq!(bootstrap.embedding_application, None);
    let stored = store
        .get("cluster")
        .await
        .expect("read cluster object")
        .expect("cluster object exists")
        .bytes;
    let earlier = ClusterObjectBeforeCreatingApplication::decode(stored.clone())
        .expect("the earlier format decodes the cluster object");
    assert_eq!(
        earlier.encode_to_vec(),
        stored.to_vec(),
        "no field 8 is written"
    );
    let manifest = create_initial_manifest(&store, &SystemWallClock, 4, &node(), None)
        .await
        .expect("manifest");
    let barrier = manifest.version_barrier.expect("version barrier");
    assert_eq!(barrier.application_version, 0);
}

#[tokio::test]
async fn a_seal_compares_the_version_before_it_sets_it_with_the_seal_snapshot() {
    let store = InMemoryObjectStore::new();
    let application = application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=3, 2);
    let initial = create_initial_manifest(&store, &SystemWallClock, 4, &node(), Some(&application))
        .await
        .expect("manifest");
    assert_eq!(
        initial
            .version_barrier
            .as_ref()
            .expect("version barrier")
            .application_version_seal_snapshot,
        None,
        "a cluster that was never sealed records no seal snapshot"
    );
    let seal_snapshot = seal_snapshot_of_partitions(4);
    let rejected = update_manifest(&store, &SystemWallClock, |manifest| {
        record_application_version_seal(manifest, 1, 3, &seal_snapshot)?;
        Ok(ManifestChange::Changed)
    })
    .await;
    assert!(
        matches!(
            rejected,
            Err(MetadataError::UnexpectedApplicationVersion {
                expected: 1,
                recorded: 2
            })
        ),
        "{rejected:?}"
    );
    assert_eq!(
        read_manifest(&store).await.expect("read"),
        Some(initial.clone())
    );
    for lower_or_same in [1, 2] {
        let rejected = update_manifest(&store, &SystemWallClock, |manifest| {
            record_application_version_seal(manifest, 2, lower_or_same, &seal_snapshot)?;
            Ok(ManifestChange::Changed)
        })
        .await;
        assert!(
            matches!(rejected, Err(MetadataError::InvalidConfig { .. })),
            "an application version never goes down or stays: {rejected:?}"
        );
    }
    assert_eq!(
        read_manifest(&store).await.expect("read"),
        Some(initial.clone())
    );
    let sealed = update_manifest(&store, &SystemWallClock, |manifest| {
        record_application_version_seal(manifest, 2, 3, &seal_snapshot)?;
        Ok(ManifestChange::Changed)
    })
    .await
    .expect("the expected version matches");
    let barrier = sealed.version_barrier.expect("version barrier");
    assert_eq!(barrier.application_version, 3);
    assert_eq!(
        barrier.format_version, APPLICATION_VERSION_SEAL_FORMAT_VERSION,
        "the seal raises the format above the bound of binaries that would drop the seal snapshot"
    );
    assert!(barrier.format_version > METADATA_FORMAT_VERSION);
    assert_eq!(
        barrier.application_version_seal_snapshot,
        Some(seal_snapshot)
    );
}

#[test]
fn a_seal_rejects_a_seal_snapshot_without_one_position_per_partition_and_changes_nothing() {
    let complete = seal_snapshot_of_partitions(4);
    let mut empty = complete.clone();
    empty.partition_positions.clear();
    let mut missing_partition = complete.clone();
    missing_partition.partition_positions.pop();
    let mut repeated_partition = complete.clone();
    repeated_partition.partition_positions[3].partition = 0;
    let mut out_of_range_partition = complete.clone();
    out_of_range_partition.partition_positions[3].partition = 4;
    let mut without_applied_batch = complete.clone();
    without_applied_batch.partition_positions[1].applied = None;
    let mut without_snapshot = complete.clone();
    without_snapshot.snapshot = None;
    for invalid in [
        empty,
        missing_partition,
        repeated_partition,
        out_of_range_partition,
        without_applied_batch,
        without_snapshot,
    ] {
        assert!(
            matches!(
                validate_application_version_seal_snapshot(&invalid, 4),
                Err(MetadataError::InvalidMetadata { .. })
            ),
            "{invalid:?}"
        );
        let mut manifest = manifest_recording_application_version(1);
        let before = manifest.clone();
        assert!(matches!(
            record_application_version_seal(&mut manifest, 1, 2, &invalid),
            Err(MetadataError::InvalidMetadata { .. })
        ));
        assert_eq!(manifest, before);
    }
    validate_application_version_seal_snapshot(&complete, 4).expect("one position per partition");
}

#[test]
fn a_rejected_seal_leaves_a_manifest_without_a_version_barrier_unchanged() {
    let mut manifest = manifest_recording_application_version(1);
    manifest.version_barrier = None;
    let rejected =
        record_application_version_seal(&mut manifest, 1, 2, &seal_snapshot_of_partitions(4));
    assert!(matches!(
        rejected,
        Err(MetadataError::UnexpectedApplicationVersion {
            expected: 1,
            recorded: 0
        })
    ));
    assert_eq!(manifest.version_barrier, None);
}

fn manifest_recording_application_version(application_version: u32) -> Manifest {
    Manifest {
        partition_count: 4,
        version_barrier: Some(VersionBarrier {
            behavior_version: 1,
            format_version: METADATA_FORMAT_VERSION,
            application_version,
            application_version_seal_snapshot: None,
        }),
        ..Manifest::default()
    }
}

fn seal_snapshot_of_partitions(partition_count: u32) -> ApplicationVersionSealSnapshot {
    ApplicationVersionSealSnapshot {
        snapshot: Some(SnapshotReference {
            node_id: "node-a".to_owned(),
            lineage_id: vec![7; 16],
            snapshot_number: 3,
            manifest_key: "snapshot/node-a/3".to_owned(),
        }),
        partition_positions: (0..partition_count)
            .map(|partition| PartitionAppliedPosition {
                partition,
                applied: Some(LogPosition {
                    node_id: "node-a".to_owned(),
                    incarnation: 1,
                    seq: 9,
                }),
                applied_epoch: 1,
            })
            .collect(),
    }
}

#[tokio::test]
async fn only_a_binary_that_writes_the_recorded_version_may_own_the_cluster() {
    let store = InMemoryObjectStore::new();
    let creator = application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=1, 1);
    let manifest = create_initial_manifest(&store, &SystemWallClock, 4, &node(), Some(&creator))
        .await
        .expect("manifest");
    let next_binary = application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=2, 2);
    assert_eq!(
        next_binary
            .check_recorded_version(&manifest)
            .expect("a follower reads version 1"),
        1
    );
    let error = next_binary
        .check_written_version(&manifest)
        .expect_err("an owner must write version 1");
    assert!(
        matches!(
            error,
            MetadataError::ApplicationVersionNotCurrent {
                recorded: 1,
                current_version: 2,
                ..
            }
        ),
        "{error}"
    );
    assert_eq!(
        creator
            .check_written_version(&manifest)
            .expect("the creator writes version 1"),
        1
    );
    let unsupported = application(TEST_APPLICATION_NAME, 0x8000_0001, 2..=2, 2)
        .check_written_version(&manifest)
        .expect_err("version 1 is unsupported");
    assert!(
        matches!(
            unsupported,
            MetadataError::UnsupportedApplicationVersion { recorded: 1, .. }
        ),
        "{unsupported}"
    );
}

#[tokio::test]
async fn the_initial_manifest_records_the_current_application_version() {
    let store = InMemoryObjectStore::new();
    let application = application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=3, 2);
    let manifest =
        create_initial_manifest(&store, &SystemWallClock, 4, &node(), Some(&application))
            .await
            .expect("manifest");
    assert_eq!(
        application
            .check_recorded_version(&manifest)
            .expect("supported"),
        2
    );
    let advanced = update_manifest(&store, &SystemWallClock, |manifest| {
        manifest
            .version_barrier
            .get_or_insert_default()
            .application_version = 4;
        Ok(ManifestChange::Changed)
    })
    .await
    .expect("advance the barrier");
    let error = application
        .check_recorded_version(&advanced)
        .expect_err("version 4 is unsupported");
    assert!(
        matches!(
            error,
            MetadataError::UnsupportedApplicationVersion {
                recorded: 4,
                oldest_supported: 1,
                newest_supported: 3,
                ..
            }
        ),
        "{error}"
    );
}

#[tokio::test]
#[expect(
    clippy::reversed_empty_ranges,
    reason = "an empty range of supported versions is one of the rejected inputs"
)]
async fn startup_rejects_an_embedding_application_with_server_zd_values() {
    for invalid in [
        application("", 0x8000_0001, 1..=1, 1),
        application(TEST_APPLICATION_NAME, 1, 1..=1, 1),
        application(TEST_APPLICATION_NAME, 0x7fff_ffff, 1..=1, 1),
        application(TEST_APPLICATION_NAME, 0x8000_0001, 0..=1, 1),
        application(TEST_APPLICATION_NAME, 0x8000_0001, 2..=1, 2),
        application(TEST_APPLICATION_NAME, 0x8000_0001, 1..=2, 3),
    ] {
        let store = InMemoryObjectStore::new();
        let config = application_config(invalid);
        let created = bootstrap_or_validate(&store, &SystemWallClock, &config).await;
        assert!(
            matches!(created, Err(MetadataError::InvalidConfig { .. })),
            "{config:?}: {created:?}"
        );
        assert!(
            store.get("cluster").await.expect("read").is_none(),
            "{config:?} created a cluster object"
        );
        let read = read_cluster(&store, &config).await;
        assert!(
            matches!(read, Err(MetadataError::InvalidConfig { .. })),
            "{config:?}: {read:?}"
        );
    }
}
