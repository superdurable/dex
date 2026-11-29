// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Sealing a test-only embedding application's cluster for its next application version.

use std::sync::Arc;
use std::time::Duration;

use dexzd_clock::SystemWallClock;
use dexzd_cluster_metadata::{APPLICATION_VERSION_SEAL_FORMAT_VERSION, METADATA_FORMAT_VERSION};
use dexzd_cluster_metadata::{ManifestChange, MetadataError, read_node_lease, update_manifest};
use dexzd_engine::{
    ApplicationVersionSeal, ApplicationVersionSealError, ApplicationVersionSealFailure,
    CommitError, CommitUrgency, EngineNode, EngineNodeConfig, EngineStartError,
    ExtensionSubmitError, HotStandbyConfig, HotStandbyState, LocalStoreConfig, NodeAfterFailedSeal,
};
use dexzd_protocol::dexzd::v1::LogPosition;

use crate::fake_embedding_application::{
    FakeApplicationNode, FakeExtensionApplier, FakeOperation, payload, start_fake_application,
    start_fake_application_standby, start_fake_application_standby_with,
    take_over_as_fake_application, try_take_over_as_fake_application,
    versioned_fake_application_config,
};
use crate::harness::TestCluster;
use crate::hot_standby::{
    fast_standby_config, last_log_position, rocksdb_store, set_aside_copies, wait_for_status,
    wait_until_caught_up,
};

/// Holds the seal's lease recheck after its snapshot upload, before the barrier write.
const LEASE_RECHECK_DELAY: Duration = Duration::from_secs(5);

pub(crate) fn version_1_config(cluster: &TestCluster) -> EngineNodeConfig {
    versioned_fake_application_config(cluster, LocalStoreConfig::InMemory, 1..=1, 1)
}

pub(crate) fn version_2_config(cluster: &TestCluster) -> EngineNodeConfig {
    versioned_fake_application_config(cluster, LocalStoreConfig::InMemory, 2..=2, 2)
}

/// A binary that writes version 2 and still applies version 1, so it follows before the seal.
fn version_2_follower_config(
    cluster: &TestCluster,
    local_store: LocalStoreConfig,
) -> EngineNodeConfig {
    let mut config = versioned_fake_application_config(cluster, local_store, 1..=2, 2);
    config.node.incarnation = 2;
    config
}

/// Asserts the manifest still records the batch after `seq`, so the log alone could update a
/// store that applied through `seq`.
async fn assert_log_retains_batch_after(cluster: &TestCluster, incarnation: u32, seq: u64) {
    let manifest = cluster.cluster_manifest().await;
    for partition in &manifest.partitions {
        assert!(
            partition.segments.iter().any(|segment| {
                segment.incarnation == incarnation && segment.start_seq <= seq + 1
            }),
            "partition {} retains no log from seq {}: {:?}",
            partition.partition,
            seq + 1,
            partition.segments
        );
    }
}

pub(crate) async fn start_with_increments(
    cluster: &TestCluster,
    config: &EngineNodeConfig,
    name: &str,
    increments: u64,
) -> FakeApplicationNode {
    let node = start_fake_application(cluster, config)
        .await
        .expect("the fake application starts");
    for _ in 0..increments {
        node.increment(name).await;
    }
    node
}

/// Runs `action` after the seal's snapshot upload, while its lease recheck is held.
///
/// Only the seal reads the lease object while the node serves; renewals write it.
pub(crate) async fn seal_with_action_before_barrier_write<Acted>(
    cluster: &TestCluster,
    seal: impl Future<Output = SealResult>,
    action: impl Future<Output = Acted>,
) -> (SealResult, Acted) {
    cluster
        .faults
        .delay_next_get_of("lease/node-a", LEASE_RECHECK_DELAY);
    let mut seal = std::pin::pin!(seal);
    let acted = tokio::select! {
        result = &mut seal => panic!("the seal ended before its lease recheck: {result:?}"),
        acted = async {
            cluster.faults.wait_until_delayed_operation_entered().await;
            action.await
        } => acted,
    };
    (seal.await, acted)
}

pub(crate) type SealResult = Result<ApplicationVersionSeal, ApplicationVersionSealError>;

/// Asserts the seal stopped the node without moving the barrier, and version 1 serves again.
pub(crate) async fn assert_version_1_serves_after_failed_seal(
    cluster: &TestCluster,
    error: &ApplicationVersionSealError,
    name: &str,
    counter: u64,
) {
    assert!(
        matches!(error.node, NodeAfterFailedSeal::ShutDown { .. }),
        "{error:?}"
    );
    let barrier = cluster
        .cluster_manifest()
        .await
        .version_barrier
        .expect("version barrier");
    assert_eq!(barrier.application_version, 1);
    assert_eq!(barrier.application_version_seal_snapshot, None);
    let restarted = start_fake_application(cluster, &version_1_config(cluster))
        .await
        .expect("version 1 still opens the cluster");
    assert_eq!(restarted.counter(name).await, counter);
    assert_eq!(restarted.increment(name).await, counter + 1);
    restarted.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_seal_lets_only_the_next_version_open_the_cluster_from_its_snapshot_with_no_tail() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "alpha", 3).await;
    let (_, batched) = first
        .submit(FakeOperation::Increment, "alpha", CommitUrgency::Batched)
        .expect("the record is submitted");
    let sealed = first
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");
    batched
        .wait()
        .await
        .expect("a record accepted before the seal commits");
    assert_eq!(
        (sealed.previous_version, sealed.application_version),
        (1, 2)
    );
    assert!(sealed.lease_release.is_ok(), "{sealed:?}");
    let manifest = cluster.cluster_manifest().await;
    let barrier = manifest.version_barrier.as_ref().expect("version barrier");
    assert_eq!(barrier.application_version, 2);
    // Every engine without the seal refuses manifest writes above METADATA_FORMAT_VERSION.
    assert_eq!(
        barrier.format_version,
        APPLICATION_VERSION_SEAL_FORMAT_VERSION
    );
    assert!(barrier.format_version > METADATA_FORMAT_VERSION);
    let seal_snapshot = barrier
        .application_version_seal_snapshot
        .as_ref()
        .expect("the barrier write records the seal snapshot");
    assert_eq!(seal_snapshot.snapshot.as_ref(), Some(&sealed.snapshot));
    assert_eq!(
        seal_snapshot.partition_positions.len(),
        manifest.partitions.len()
    );
    assert!(
        seal_snapshot.partition_positions.iter().all(|position| {
            position
                .applied
                .as_ref()
                .is_some_and(|applied| applied.seq == sealed.sealed_seq)
        }),
        "every partition position is the sealed batch: {seal_snapshot:?}"
    );
    assert!(
        manifest
            .partitions
            .iter()
            .all(|partition| partition.snapshot.as_ref() == Some(&sealed.snapshot)),
        "the barrier write points every partition at the seal snapshot"
    );
    let epoch_after_seal = manifest.nodes["node-a"].epoch;

    let old_binary = start_fake_application(&cluster, &version_1_config(&cluster)).await;
    assert!(
        matches!(
            &old_binary.as_ref().err(),
            Some(EngineStartError::Metadata(
                MetadataError::UnsupportedApplicationVersion { recorded: 2, .. }
            ))
        ),
        "{:?}",
        old_binary.err()
    );
    assert_eq!(
        cluster.cluster_manifest().await.nodes["node-a"].epoch,
        epoch_after_seal,
        "the version 1 binary failed before it took the lease"
    );

    let second = start_fake_application(&cluster, &version_2_config(&cluster))
        .await
        .expect("version 2 opens the sealed cluster");
    assert_eq!(second.node.committer().application_version(), Some(2));
    assert!(
        second.sink.seen().is_empty(),
        "version 2 restores the snapshot and replays no record: {:?}",
        second.sink.seen()
    );
    assert_eq!(second.counter("alpha").await, 4);
    assert_eq!(second.increment("alpha").await, 5);
    let rollback = second
        .node
        .seal_for_application_version(2, 1)
        .await
        .expect_err("an application version never goes down");
    assert!(
        matches!(
            rollback.failure,
            ApplicationVersionSealFailure::InvalidNextVersion {
                expected_version: 2,
                next_version: 1
            }
        ),
        "{rollback:?}"
    );
    expect_serving_node(rollback)
        .shutdown()
        .await
        .expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_stopped_store_behind_the_seal_restores_the_snapshot_on_a_cold_start_of_the_next_version()
{
    let directory = tempfile::tempdir().expect("temporary directory");
    let store_directory = directory.path().join("store");
    let cluster = TestCluster::new();
    let serving = start_with_increments(&cluster, &version_1_config(&cluster), "eta", 2).await;
    let standby = start_fake_application_standby(
        &cluster,
        version_2_follower_config(&cluster, rocksdb_store(&store_directory)),
        fast_standby_config(),
    )
    .expect("the standby starts");
    wait_until_caught_up(&cluster, &standby).await;
    assert!(standby.shutdown().await, "the standby closed its store");
    let (incarnation, applied_seq) = last_log_position(&cluster).await;
    serving.increment("eta").await;
    serving
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");
    assert_log_retains_batch_after(&cluster, incarnation, applied_seq).await;

    let next = start_fake_application(
        &cluster,
        &versioned_fake_application_config(&cluster, rocksdb_store(&store_directory), 2..=2, 2),
    )
    .await
    .expect("version 2 opens the sealed cluster");
    assert!(
        next.sink.seen().is_empty(),
        "version 2 replays no record of version 1: {:?}",
        next.sink.seen()
    );
    assert_eq!(
        set_aside_copies(&store_directory).len(),
        1,
        "the store behind the seal was set aside"
    );
    assert_eq!(next.counter("eta").await, 3);
    next.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_takeover_by_the_next_version_before_the_seal_fails_before_the_lease_and_keeps_following()
{
    let cluster = TestCluster::new();
    let serving = start_with_increments(&cluster, &version_1_config(&cluster), "iota", 1).await;
    let standby_config = version_2_follower_config(&cluster, LocalStoreConfig::InMemory);
    let standby =
        start_fake_application_standby(&cluster, standby_config.clone(), fast_standby_config())
            .expect("the standby starts");
    wait_until_caught_up(&cluster, &standby).await;
    let epoch_before = cluster.cluster_manifest().await.nodes["node-a"].epoch;
    let Err(error) = try_take_over_as_fake_application(&cluster, &standby_config, standby).await
    else {
        panic!("a binary of version 2 does not own a cluster that records version 1");
    };
    assert!(
        matches!(
            &error.error,
            EngineStartError::Metadata(MetadataError::ApplicationVersionNotCurrent {
                recorded: 1,
                current_version: 2,
                ..
            })
        ),
        "{error:?}"
    );
    assert_eq!(
        cluster.cluster_manifest().await.nodes["node-a"].epoch,
        epoch_before,
        "the takeover failed before it took the lease"
    );
    let standby = error.standby.expect("the standby still follows");
    assert_eq!(serving.increment("iota").await, 2);
    serving
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");
    wait_until_caught_up(&cluster, &standby).await;

    let next = take_over_as_fake_application(&cluster, &standby_config, standby).await;
    assert!(
        next.node.is_serving_hot_standby_store(),
        "a standby that applied through the seal serves its own store"
    );
    assert_eq!(next.counter("iota").await, 2);
    assert_eq!(next.increment("iota").await, 3);
    next.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_store_still_behind_the_recorded_seal_after_its_restore_fails_the_start() {
    let shifts: [fn(&mut LogPosition); 2] = [
        |position| position.seq += 1_000,
        // Another node's stream cannot be compared, so it counts as behind.
        |position| position.node_id = "node-b".to_owned(),
    ];
    for shift_sealed_position in shifts {
        let cluster = TestCluster::new();
        let first = start_with_increments(&cluster, &version_1_config(&cluster), "kappa", 1).await;
        first
            .node
            .seal_for_application_version(1, 2)
            .await
            .expect("the seal succeeds");
        update_manifest(
            cluster.object_store.as_ref(),
            &SystemWallClock,
            |manifest| {
                let seal_snapshot = manifest
                    .version_barrier
                    .as_mut()
                    .and_then(|barrier| barrier.application_version_seal_snapshot.as_mut())
                    .expect("the seal recorded its snapshot");
                for position in &mut seal_snapshot.partition_positions {
                    shift_sealed_position(position.applied.as_mut().expect("a sealed position"));
                }
                Ok(ManifestChange::Changed)
            },
        )
        .await
        .expect("the seal positions change");
        let result = start_fake_application(&cluster, &version_2_config(&cluster)).await;
        assert!(
            matches!(
                &result,
                Err(EngineStartError::InvalidMetadata { detail }) if detail.contains("seal")
            ),
            "{:?}",
            result.err()
        );
        let lease = read_node_lease(cluster.object_store.as_ref(), "node-a")
            .await
            .expect("read node lease")
            .expect("the start wrote the lease");
        assert_eq!(
            lease.expires_at_unix_micros,
            i64::MIN,
            "the failed start released the lease"
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_hot_standby_behind_the_seal_restores_the_snapshot_when_it_takes_over() {
    let cluster = TestCluster::new();
    let serving = start_with_increments(&cluster, &version_1_config(&cluster), "theta", 2).await;
    let standby_config = version_2_follower_config(&cluster, LocalStoreConfig::InMemory);
    let standby =
        start_fake_application_standby(&cluster, standby_config.clone(), fast_standby_config())
            .expect("the standby starts");
    wait_until_caught_up(&cluster, &standby).await;
    // Holds the standby's next log read past the takeover; only the standby reads the log.
    cluster
        .faults
        .delay_every_get_under("log/", Duration::from_secs(3_600));
    let (incarnation, applied_seq) = last_log_position(&cluster).await;
    serving.increment("theta").await;
    serving
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");
    assert_log_retains_batch_after(&cluster, incarnation, applied_seq).await;
    cluster.faults.clear();

    let next = take_over_as_fake_application(&cluster, &standby_config, standby).await;
    assert!(
        next.sink.seen().is_empty(),
        "version 2 replays no record of version 1: {:?}",
        next.sink.seen()
    );
    assert!(
        !next.node.is_serving_hot_standby_store(),
        "the takeover restores the snapshot instead of the standby's store"
    );
    assert_eq!(next.counter("theta").await, 3);
    next.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn records_submitted_while_sealing_are_refused_with_a_retryable_error() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "beta", 2).await;
    let committer = first.node.committer().clone();
    let routing_hash = first.routing_hash("beta");
    let seal = first.node.seal_for_application_version(1, 2);
    let submit_during_seal = async {
        committer
            .submit_extension_record(
                routing_hash,
                payload(FakeOperation::Increment, "beta"),
                CommitUrgency::Prompt,
            )
            .map(|_| ())
    };
    let (sealed, refused) =
        seal_with_action_before_barrier_write(&cluster, seal, submit_during_seal).await;
    let Err(ExtensionSubmitError::Commit(CommitError::Unavailable { detail })) = &refused else {
        panic!("a record submitted while sealing is refused as retryable: {refused:?}");
    };
    assert!(detail.contains("sealing"), "{detail}");
    sealed.expect("the seal succeeds");
    let second = start_fake_application(&cluster, &version_2_config(&cluster))
        .await
        .expect("version 2 opens the sealed cluster");
    assert_eq!(
        second.counter("beta").await,
        2,
        "no refused record committed"
    );
    second.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_successor_epoch_during_the_seal_leaves_the_barrier_for_the_previous_version() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "gamma", 2).await;
    let seal = first.node.seal_for_application_version(1, 2);
    let successor_epoch = async {
        dexzd_cluster_metadata::bump_node_epoch(
            cluster.object_store.as_ref(),
            cluster.clock.as_ref(),
            &version_1_config(&cluster).node,
        )
        .await
        .expect("a successor epoch takes ownership")
    };
    let (sealed, _) = seal_with_action_before_barrier_write(&cluster, seal, successor_epoch).await;
    let error = sealed.expect_err("a fenced node does not seal");
    assert!(
        matches!(error.failure, ApplicationVersionSealFailure::Fenced { .. }),
        "{error:?}"
    );
    assert_version_1_serves_after_failed_seal(&cluster, &error, "gamma", 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_lease_lost_during_the_seal_leaves_the_barrier_for_the_previous_version() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "delta", 2).await;
    let seal = first.node.seal_for_application_version(1, 2);
    let lease_takeover = cluster.expire_lease_of("node-a");
    let (sealed, ()) = seal_with_action_before_barrier_write(&cluster, seal, lease_takeover).await;
    let error = sealed.expect_err("a node without its lease does not seal");
    assert!(
        matches!(
            &error.failure,
            ApplicationVersionSealFailure::NodeStopped { detail } if detail.contains("lease")
        ),
        "{error:?}"
    );
    assert_version_1_serves_after_failed_seal(&cluster, &error, "delta", 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_rejected_seal_request_changes_nothing_and_returns_the_serving_node() {
    let cluster = TestCluster::new();
    let mut node = start_with_increments(&cluster, &version_1_config(&cluster), "epsilon", 1)
        .await
        .node;
    let manifest_before = cluster.cluster_manifest().await;
    for (expected_version, next_version) in [(2, 3), (1, 1), (1, 0)] {
        let error = node
            .seal_for_application_version(expected_version, next_version)
            .await
            .expect_err("the seal request is rejected");
        match (expected_version, &error.failure) {
            (
                2,
                ApplicationVersionSealFailure::UnexpectedApplicationVersion {
                    expected: 2,
                    recorded: 1,
                },
            )
            | (1, ApplicationVersionSealFailure::InvalidNextVersion { .. }) => {}
            _ => panic!("unexpected failure for ({expected_version}, {next_version}): {error:?}"),
        }
        node = expect_serving_node(error);
    }
    assert_eq!(cluster.cluster_manifest().await, manifest_before);
    let routing_hash = cluster
        .hasher
        .flow_hash(dexzd_keyspace::TenantId::DEFAULT, "epsilon");
    let (_, ticket) = node
        .committer()
        .submit_extension_record(
            routing_hash,
            payload(FakeOperation::Increment, "epsilon"),
            CommitUrgency::Prompt,
        )
        .expect("the returned node accepts records");
    ticket.wait().await.expect("the record commits");
    node.shutdown().await.expect("lease released");

    let mut server_zd_cluster = TestCluster::new();
    let flow_node = server_zd_cluster.start_in_memory().await;
    assert_eq!(flow_node.node.committer().application_version(), None);
    let error = flow_node
        .node
        .seal_for_application_version(0, 1)
        .await
        .expect_err("a server-zd node does not seal");
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::NotAnEmbeddingApplication
        ),
        "{error:?}"
    );
    expect_serving_node(error)
        .shutdown()
        .await
        .expect("lease released");
}

/// Returns the node of a seal that failed before it refused records.
pub(crate) fn expect_serving_node(error: ApplicationVersionSealError) -> EngineNode {
    match error.node {
        NodeAfterFailedSeal::Serving(node) => node,
        NodeAfterFailedSeal::ShutDown { lease_release } => {
            panic!(
                "the seal shut the node down after {}: {lease_release:?}",
                error.failure
            )
        }
    }
}

#[tokio::test(start_paused = true)]
async fn a_hot_standby_of_the_previous_version_applies_no_record_after_the_seal() {
    let cluster = TestCluster::new();
    let serving = start_with_increments(&cluster, &version_1_config(&cluster), "zeta", 2).await;
    let mut standby_config = version_1_config(&cluster);
    standby_config.node.incarnation = 2;
    // Far beyond the test, so only the standby's own epoch check can see the new barrier.
    let slow_refresh = HotStandbyConfig {
        manifest_refresh_interval: Duration::from_secs(3_600),
        stalled_seq_deletion_check_after: Duration::from_secs(7_200),
        ..fast_standby_config()
    };
    let standby_applier = Arc::new(FakeExtensionApplier::default());
    let standby = start_fake_application_standby_with(
        &cluster,
        standby_config,
        slow_refresh,
        standby_applier.clone(),
    )
    .expect("the standby starts");
    serving.increment("zeta").await;
    // Replay checks may apply each record twice.
    wait_for_status(
        &standby,
        "the standby applies the version 1 records",
        |_| {
            standby_applier
                .applied_epochs
                .lock()
                .expect("applied epochs lock")
                .len()
                >= 3
        },
    )
    .await;
    serving
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");

    let next = start_with_increments(&cluster, &version_2_config(&cluster), "zeta", 2).await;
    let next_epoch = next.node.node_epoch();
    let alerting = wait_for_status(&standby, "the standby reports the new barrier", |status| {
        status
            .last_error
            .as_deref()
            .is_some_and(|error| error.contains("records version 2"))
    })
    .await;
    assert_ne!(alerting.state, HotStandbyState::Failed, "{alerting:?}");
    assert_ne!(alerting.state, HotStandbyState::Following, "{alerting:?}");
    tokio::time::sleep(Duration::from_secs(10)).await;
    let applied_epochs = standby_applier
        .applied_epochs
        .lock()
        .expect("applied epochs lock")
        .clone();
    assert!(
        applied_epochs.iter().all(|epoch| *epoch < next_epoch),
        "the standby applied a version 2 record: {applied_epochs:?}, version 2 epoch {next_epoch}"
    );
    assert_eq!(next.counter("zeta").await, 5);
    next.node.shutdown().await.expect("lease released");
    standby.shutdown().await;
}
