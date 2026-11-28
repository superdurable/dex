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

use dexzd_cluster_metadata::MetadataError;
use dexzd_engine::{
    ApplicationVersionSeal, ApplicationVersionSealError, ApplicationVersionSealFailure,
    CommitError, CommitUrgency, EngineNodeConfig, EngineStartError, ExtensionSubmitError,
    HotStandbyConfig, HotStandbyState, LocalStoreConfig,
};

use crate::fake_embedding_application::{
    FakeApplicationNode, FakeExtensionApplier, FakeOperation, payload, start_fake_application,
    start_fake_application_standby_with, versioned_fake_application_config,
};
use crate::harness::TestCluster;
use crate::hot_standby::{fast_standby_config, wait_for_status};

/// Holds the seal's lease recheck after its snapshot upload, before the barrier write.
const LEASE_RECHECK_DELAY: Duration = Duration::from_secs(5);

fn version_1_config(cluster: &TestCluster) -> EngineNodeConfig {
    versioned_fake_application_config(cluster, LocalStoreConfig::InMemory, 1..=1, 1)
}

fn version_2_config(cluster: &TestCluster) -> EngineNodeConfig {
    versioned_fake_application_config(cluster, LocalStoreConfig::InMemory, 2..=2, 2)
}

async fn recorded_application_version(cluster: &TestCluster) -> u32 {
    cluster
        .cluster_manifest()
        .await
        .version_barrier
        .expect("version barrier")
        .application_version
}

async fn start_with_increments(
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
async fn seal_with_action_before_barrier_write<Acted>(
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

type SealResult = Result<ApplicationVersionSeal, ApplicationVersionSealError>;

/// Asserts the seal stopped the node without moving the barrier, and version 1 serves again.
async fn assert_version_1_serves_after_failed_seal(
    cluster: &TestCluster,
    error: &ApplicationVersionSealError,
    name: &str,
    counter: u64,
) {
    assert!(error.node.is_none(), "{error:?}");
    assert!(error.lease_release.is_some(), "{error:?}");
    assert_eq!(recorded_application_version(cluster).await, 1);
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
    assert_eq!(
        manifest
            .version_barrier
            .as_ref()
            .expect("version barrier")
            .application_version,
        2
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
    assert!(
        second.sink.seen().is_empty(),
        "version 2 restores the snapshot and replays no record: {:?}",
        second.sink.seen()
    );
    assert_eq!(second.counter("alpha").await, 4);
    assert_eq!(second.increment("alpha").await, 5);
    second.node.shutdown().await.expect("lease released");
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
        assert!(error.lease_release.is_none(), "{error:?}");
        node = error.node.expect("the node still serves");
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
    error
        .node
        .expect("the server-zd node still serves")
        .shutdown()
        .await
        .expect("lease released");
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
