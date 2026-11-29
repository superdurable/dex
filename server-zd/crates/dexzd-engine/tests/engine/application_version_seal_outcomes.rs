// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! How an application version seal reports refused records, drain and lease failures, and a
//! barrier write whose outcome it cannot prove.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use dexzd_clock::{SystemWallClock, WallClock};
use dexzd_cluster_metadata::{
    ManifestChange, MetadataError, NodeConfig, bump_node_epoch, update_manifest,
};
use dexzd_engine::{
    ApplicationVersionSealError, ApplicationVersionSealFailure, CommitError, CommitUrgency,
    EngineStartError, ExtensionSubmitError, NodeAfterFailedSeal,
};
use dexzd_object_store::{
    ByteRange, InMemoryObjectStore, MANIFEST_OBJECT_KEY, ObjectContent, ObjectListing,
    ObjectMetadata, ObjectStore, ObjectStoreError, ObjectStoreErrorKind, ObjectStoreOperation,
    ObjectStoreResult, WriteCondition, WriteOutcome, node_lease_object_key,
};
use dexzd_protocol::dexzd::v1::{Manifest, NodeLease, VersionBarrier};
use prost::Message;

use crate::application_version_seal::{
    assert_version_1_serves_after_failed_seal, expect_serving_node, start_with_increments,
    version_1_config, version_2_config,
};
use crate::fake_embedding_application::{
    FakeOperation, payload, start_fake_application, start_fake_application_on,
};
use crate::harness::{SwitchableFaults, TestClock, TestCluster};

/// Holds the log write of a record accepted before the seal while the seal drains.
const ACCEPTED_BATCH_DELAY: Duration = Duration::from_secs(5);

/// Holds the seal's barrier write past the node lease.
const BARRIER_WRITE_DELAY: Duration = Duration::from_secs(30);

/// What [`SealBarrierWriteStore`] does to the first manifest write that records version 2.
#[derive(Clone, Copy)]
enum SealBarrierWriteFault {
    /// Applies the write, raises the node epoch as a successor would, then reports an unknown
    /// outcome.
    ApplyThenSuccessorEpochThenOutcomeUnknown,
    /// Raises the node epoch as a successor would, then sends the write, which then conflicts.
    SuccessorEpochBeforeWrite,
    /// Fails lease renewals and holds the write past the lease, then applies it.
    HoldPastTheLease,
    /// Moves the wall clock past the lease, lets a successor process take the lease before it
    /// raises the epoch, then applies the write.
    SuccessorLeaseBeforeTheWriteLands,
    /// Fails the write permanently without applying it.
    FailWithoutApplying,
}

/// How far the wall clock jumps, past the node lease's expiry.
const WALL_CLOCK_JUMP_MICROS: i64 = 60_000_000;

/// Wraps the cluster's store and injects one fault into the seal's barrier write.
struct SealBarrierWriteStore {
    inner: Arc<InMemoryObjectStore>,
    faults: Arc<SwitchableFaults>,
    clock: Arc<TestClock>,
    node: NodeConfig,
    fault: SealBarrierWriteFault,
    has_fired: AtomicBool,
}

impl SealBarrierWriteStore {
    fn new(cluster: &TestCluster, fault: SealBarrierWriteFault) -> Arc<Self> {
        Arc::new(Self {
            inner: cluster.object_store.clone(),
            faults: cluster.faults.clone(),
            clock: cluster.clock.clone(),
            node: version_1_config(cluster).node,
            fault,
            has_fired: AtomicBool::new(false),
        })
    }

    fn is_first_barrier_write(&self, key: &str, body: &Bytes) -> bool {
        key == MANIFEST_OBJECT_KEY
            && Manifest::decode(body.clone())
                .ok()
                .and_then(|manifest| manifest.version_barrier)
                .is_some_and(|barrier| barrier.application_version == 2)
            && !self.has_fired.swap(true, Ordering::SeqCst)
    }

    async fn raise_node_epoch(&self) {
        bump_node_epoch(self.inner.as_ref(), self.clock.as_ref(), &self.node)
            .await
            .expect("a successor epoch takes ownership");
    }

    /// Writes the lease as a successor's acquisition does: a new holder, still the old epoch.
    async fn take_lease_as_successor(&self) {
        let key = node_lease_object_key(&self.node.node_id);
        let current = self
            .inner
            .get(&key)
            .await
            .expect("read the lease")
            .expect("the lease exists");
        let mut lease = NodeLease::decode(current.bytes).expect("decode the lease");
        lease.holder_process_id = "successor-process".to_owned();
        lease.expires_at_unix_micros = self.clock.now_unix_micros() + lease.duration_micros;
        lease.version += 1;
        let outcome = self
            .inner
            .put(
                &key,
                Bytes::from(lease.encode_to_vec()),
                WriteCondition::ReplaceIfEtagMatches { etag: current.etag },
            )
            .await
            .expect("the successor writes the lease");
        assert!(
            matches!(outcome, WriteOutcome::Written { .. }),
            "{outcome:?}"
        );
    }
}

#[async_trait]
impl ObjectStore for SealBarrierWriteStore {
    async fn put(
        &self,
        key: &str,
        body: Bytes,
        condition: WriteCondition,
    ) -> ObjectStoreResult<WriteOutcome> {
        if !self.is_first_barrier_write(key, &body) {
            return self.inner.put(key, body, condition).await;
        }
        match self.fault {
            SealBarrierWriteFault::ApplyThenSuccessorEpochThenOutcomeUnknown => {
                self.inner.put(key, body, condition).await?;
                self.raise_node_epoch().await;
                Err(ObjectStoreError::new(
                    ObjectStoreOperation::Put,
                    key,
                    ObjectStoreErrorKind::OutcomeUnknown,
                    "the barrier write timed out after it landed",
                ))
            }
            SealBarrierWriteFault::SuccessorEpochBeforeWrite => {
                self.raise_node_epoch().await;
                self.inner.put(key, body, condition).await
            }
            SealBarrierWriteFault::HoldPastTheLease => {
                self.faults.fail_puts_under("lease/");
                tokio::time::sleep(BARRIER_WRITE_DELAY).await;
                self.faults.clear();
                self.inner.put(key, body, condition).await
            }
            SealBarrierWriteFault::SuccessorLeaseBeforeTheWriteLands => {
                self.clock.shift(WALL_CLOCK_JUMP_MICROS);
                self.take_lease_as_successor().await;
                self.inner.put(key, body, condition).await
            }
            SealBarrierWriteFault::FailWithoutApplying => Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::Permanent,
                "the barrier write was refused",
            )),
        }
    }

    async fn put_file(
        &self,
        key: &str,
        path: &Path,
        condition: WriteCondition,
    ) -> ObjectStoreResult<WriteOutcome> {
        self.inner.put_file(key, path, condition).await
    }

    async fn get(&self, key: &str) -> ObjectStoreResult<Option<ObjectContent>> {
        self.inner.get(key).await
    }

    async fn get_range(
        &self,
        key: &str,
        range: ByteRange,
    ) -> ObjectStoreResult<Option<ObjectContent>> {
        self.inner.get_range(key, range).await
    }

    async fn get_to_file(&self, key: &str, path: &Path) -> ObjectStoreResult<Option<u64>> {
        self.inner.get_to_file(key, path).await
    }

    async fn head(&self, key: &str) -> ObjectStoreResult<Option<ObjectMetadata>> {
        self.inner.head(key).await
    }

    async fn delete(&self, key: &str) -> ObjectStoreResult<()> {
        self.inner.delete(key).await
    }

    async fn delete_many(&self, keys: &[String]) -> ObjectStoreResult<()> {
        self.inner.delete_many(keys).await
    }

    async fn list(
        &self,
        prefix: &str,
        start_after: Option<&str>,
        max_keys: u32,
    ) -> ObjectStoreResult<ObjectListing> {
        self.inner.list(prefix, start_after, max_keys).await
    }

    fn supports_replace_if_etag_matches_on_every_key(&self) -> bool {
        self.inner.supports_replace_if_etag_matches_on_every_key()
    }
}

/// Seals a version 1 node of `name` with `increments` on `store` and returns the failure.
async fn seal_on_store(
    cluster: &TestCluster,
    store: Arc<SealBarrierWriteStore>,
    name: &str,
    increments: u64,
) -> ApplicationVersionSealError {
    let node = start_fake_application_on(cluster, &version_1_config(cluster), store)
        .await
        .expect("the fake application starts");
    for _ in 0..increments {
        node.increment(name).await;
    }
    node.node
        .seal_for_application_version(1, 2)
        .await
        .expect_err("the seal cannot prove its barrier write")
}

/// Asserts the barrier records the seal, and version 2 opens the cluster with `counter`.
async fn assert_version_2_serves_the_landed_seal(cluster: &TestCluster, name: &str, counter: u64) {
    let barrier = recorded_barrier(cluster).await;
    assert_eq!(barrier.application_version, 2);
    assert!(barrier.application_version_seal_snapshot.is_some());
    let next = start_fake_application(cluster, &version_2_config(cluster))
        .await
        .expect("version 2 opens the sealed cluster");
    assert_eq!(next.counter(name).await, counter);
    next.node.shutdown().await.expect("lease released");
}

async fn recorded_barrier(cluster: &TestCluster) -> VersionBarrier {
    cluster
        .cluster_manifest()
        .await
        .version_barrier
        .expect("version barrier")
}

#[tokio::test(start_paused = true)]
async fn a_record_submitted_while_the_seal_drains_is_refused_and_the_accepted_one_commits() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "lambda", 1).await;
    let committer = first.node.committer().clone();
    let routing_hash = first.routing_hash("lambda");
    cluster
        .faults
        .delay_next_put_under("log/", ACCEPTED_BATCH_DELAY);
    let (_, accepted) = first
        .submit(FakeOperation::Increment, "lambda", CommitUrgency::Prompt)
        .expect("the record is accepted");
    cluster.faults.wait_until_delayed_operation_entered().await;
    let started = tokio::time::Instant::now();
    let seal = first.node.seal_for_application_version(1, 2);
    let submit_until_refused = async {
        let mut accepted_before_refusal = Vec::new();
        loop {
            match committer.submit_extension_record(
                routing_hash,
                payload(FakeOperation::Increment, "lambda"),
                CommitUrgency::Prompt,
            ) {
                Ok((_, ticket)) => accepted_before_refusal.push(ticket),
                Err(refused) => return (refused, accepted_before_refusal, started.elapsed()),
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    };
    let (sealed, (refused, accepted_before_refusal, refused_after)) =
        tokio::join!(seal, submit_until_refused);
    let ExtensionSubmitError::Commit(CommitError::Unavailable { detail }) = &refused else {
        panic!("a record submitted while sealing is refused as retryable: {refused:?}");
    };
    assert!(detail.contains("sealing"), "{detail}");
    assert!(
        refused_after < ACCEPTED_BATCH_DELAY,
        "the refusal came before the drain ended, after {refused_after:?}"
    );
    sealed.expect("the seal succeeds");
    accepted
        .wait()
        .await
        .expect("the record accepted before the seal commits");
    let accepted_count = u64::try_from(accepted_before_refusal.len()).expect("count fits u64");
    for ticket in accepted_before_refusal {
        ticket
            .wait()
            .await
            .expect("a record accepted before the refusal commits");
    }
    let second = start_fake_application(&cluster, &version_2_config(&cluster))
        .await
        .expect("version 2 opens the sealed cluster");
    assert_eq!(
        second.counter("lambda").await,
        2 + accepted_count,
        "the snapshot holds every accepted record and no refused one"
    );
    second.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_seal_whose_accepted_records_do_not_apply_in_time_leaves_the_barrier() {
    let cluster = TestCluster::new();
    let mut config = version_1_config(&cluster);
    // The held batch outlasts the drain budget but not the node's batch write deadline.
    config.commit.batch_write_deadline = Duration::from_secs(120);
    let first = start_with_increments(&cluster, &config, "nu", 1).await;
    cluster
        .faults
        .delay_next_put_under("log/", Duration::from_secs(60));
    let (_, _accepted) = first
        .submit(FakeOperation::Increment, "nu", CommitUrgency::Prompt)
        .expect("the record is accepted");
    cluster.faults.wait_until_delayed_operation_entered().await;
    let error = first
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect_err("the drain times out");
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::DrainTimedOut { pending_records: 1 }
        ),
        "{error:?}"
    );
    assert!(matches!(error.node, NodeAfterFailedSeal::ShutDown { .. }));
    let barrier = recorded_barrier(&cluster).await;
    assert_eq!(barrier.application_version, 1);
    assert_eq!(barrier.application_version_seal_snapshot, None);
    let restarted = start_fake_application(&cluster, &version_1_config(&cluster))
        .await
        .expect("version 1 still opens the cluster");
    let counter = restarted.counter("nu").await;
    assert!(
        (1..=2).contains(&counter),
        "the held record committed or not: {counter}"
    );
    assert_eq!(restarted.increment("nu").await, counter + 1);
    restarted.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_seal_on_a_halted_partition_refuses_nothing_and_returns_the_node() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "xi", 1).await;
    let (_, halting) = first
        .submit(FakeOperation::Halt, "xi", CommitUrgency::Prompt)
        .expect("the record is submitted");
    halting.wait().await.expect_err("the halted frame fails");
    let error = first
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect_err("a halted partition is not sealed");
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::PartitionHalted { .. }
        ),
        "{error:?}"
    );
    expect_serving_node(error)
        .shutdown()
        .await
        .expect("lease released");
    assert_eq!(recorded_barrier(&cluster).await.application_version, 1);
}

#[tokio::test(start_paused = true)]
async fn a_seal_of_a_cluster_without_records_records_a_position_for_every_partition() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "omicron", 0).await;
    first
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("every start routes a batch, so every partition has a seal position");
    let manifest = cluster.cluster_manifest().await;
    let seal_snapshot = manifest
        .version_barrier
        .and_then(|barrier| barrier.application_version_seal_snapshot)
        .expect("the seal recorded its snapshot");
    dexzd_cluster_metadata::validate_application_version_seal_snapshot(
        &seal_snapshot,
        manifest.partition_count,
    )
    .expect("one applied position per partition");
}

#[tokio::test(start_paused = true)]
async fn a_lease_deadline_passed_before_the_seal_shuts_the_node_down() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "pi", 1).await;
    // Failing renewals cannot re-arm the deadline that the test moves.
    cluster.faults.fail_puts_under("lease/");
    first
        .lease_validity_deadline
        .arm_until(tokio::time::Instant::now().into_std());
    let error = first
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect_err("a node past its lease deadline does not seal");
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::LeaseValidityExpired
        ),
        "{error:?}"
    );
    cluster.faults.clear();
    assert_version_1_serves_after_failed_seal(&cluster, &error, "pi", 1).await;
}

#[tokio::test(start_paused = true)]
async fn a_lease_deadline_passed_after_the_seal_snapshot_rejects_the_barrier_write() {
    let cluster = TestCluster::new();
    let first = start_with_increments(&cluster, &version_1_config(&cluster), "rho", 1).await;
    let lease_validity_deadline = first.lease_validity_deadline.clone();
    // Holds the lease recheck after the snapshot upload; only the seal reads the lease object.
    cluster
        .faults
        .delay_next_get_of("lease/node-a", Duration::from_millis(1));
    let mut seal = std::pin::pin!(first.node.seal_for_application_version(1, 2));
    tokio::select! {
        result = &mut seal => panic!("the seal ended before its lease recheck: {result:?}"),
        () = cluster.faults.wait_until_delayed_operation_entered() => {}
    }
    cluster.faults.fail_puts_under("lease/");
    lease_validity_deadline.arm_until(tokio::time::Instant::now().into_std());
    let error = seal.await.expect_err("the barrier write is rejected");
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::LeaseValidityExpired
        ),
        "{error:?}"
    );
    cluster.faults.clear();
    assert_version_1_serves_after_failed_seal(&cluster, &error, "rho", 1).await;
}

#[tokio::test(start_paused = true)]
async fn a_barrier_write_that_landed_before_a_successor_epoch_is_not_a_definite_failure() {
    let cluster = TestCluster::new();
    let store = SealBarrierWriteStore::new(
        &cluster,
        SealBarrierWriteFault::ApplyThenSuccessorEpochThenOutcomeUnknown,
    );
    let error = seal_on_store(&cluster, store, "sigma", 2).await;
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown { .. }
        ),
        "the landed write may not be reported as fenced: {error:?}"
    );
    assert_version_2_serves_the_landed_seal(&cluster, "sigma", 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_barrier_write_that_a_successor_epoch_rules_out_is_a_definite_failure() {
    let cluster = TestCluster::new();
    let store =
        SealBarrierWriteStore::new(&cluster, SealBarrierWriteFault::SuccessorEpochBeforeWrite);
    let error = seal_on_store(&cluster, store, "tau", 2).await;
    assert!(
        matches!(error.failure, ApplicationVersionSealFailure::Fenced { .. }),
        "{error:?}"
    );
    assert_version_1_serves_after_failed_seal(&cluster, &error, "tau", 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_barrier_write_that_lands_after_the_lease_lapsed_is_not_reported_as_sealed() {
    let cluster = TestCluster::new();
    let store = SealBarrierWriteStore::new(&cluster, SealBarrierWriteFault::HoldPastTheLease);
    let error = seal_on_store(&cluster, store, "upsilon", 2).await;
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown { .. }
        ),
        "a write that landed after the lease lapsed is not Ok: {error:?}"
    );
    assert_version_2_serves_the_landed_seal(&cluster, "upsilon", 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_manifest_whose_seal_snapshot_lacks_a_partition_position_fails_the_start() {
    let edits: [fn(&mut Vec<dexzd_protocol::dexzd::v1::PartitionAppliedPosition>); 3] = [
        Vec::clear,
        |positions| {
            positions.pop();
        },
        |positions| positions[0].applied = None,
    ];
    for edit_positions in edits {
        let cluster = TestCluster::new();
        start_with_increments(&cluster, &version_1_config(&cluster), "phi", 1)
            .await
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
                edit_positions(&mut seal_snapshot.partition_positions);
                Ok(ManifestChange::Changed)
            },
        )
        .await
        .expect("the seal positions change");
        let result = start_fake_application(&cluster, &version_2_config(&cluster)).await;
        assert!(
            matches!(
                &result,
                Err(EngineStartError::Metadata(
                    MetadataError::InvalidMetadata { .. }
                ))
            ),
            "{:?}",
            result.err()
        );
    }
}

#[tokio::test(start_paused = true)]
async fn a_sealed_manifest_format_without_its_seal_snapshot_fails_the_start() {
    let cluster = TestCluster::new();
    start_with_increments(&cluster, &version_1_config(&cluster), "chi", 1)
        .await
        .node
        .seal_for_application_version(1, 2)
        .await
        .expect("the seal succeeds");
    update_manifest(
        cluster.object_store.as_ref(),
        &SystemWallClock,
        |manifest| {
            let barrier = manifest
                .version_barrier
                .as_mut()
                .expect("the seal wrote a version barrier");
            barrier.application_version_seal_snapshot = None;
            Ok(ManifestChange::Changed)
        },
    )
    .await
    .expect("the seal snapshot is removed");
    assert_eq!(
        recorded_barrier(&cluster).await.format_version,
        dexzd_cluster_metadata::APPLICATION_VERSION_SEAL_FORMAT_VERSION
    );
    let result = start_fake_application(&cluster, &version_2_config(&cluster)).await;
    assert!(
        matches!(
            &result,
            Err(EngineStartError::Metadata(
                MetadataError::InvalidMetadata { .. }
            ))
        ),
        "{:?}",
        result.err()
    );
}

#[tokio::test(start_paused = true)]
async fn a_barrier_write_that_lands_after_a_successor_took_the_lease_is_not_reported_as_sealed() {
    let cluster = TestCluster::new();
    let store = SealBarrierWriteStore::new(
        &cluster,
        SealBarrierWriteFault::SuccessorLeaseBeforeTheWriteLands,
    );
    let error = seal_on_store(&cluster, store, "psi", 2).await;
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown { .. }
        ),
        "a write that landed while another process held the lease is not Ok: {error:?}"
    );
    assert!(matches!(error.node, NodeAfterFailedSeal::ShutDown { .. }));
    let barrier = recorded_barrier(&cluster).await;
    assert_eq!(barrier.application_version, 2, "the write landed");
}

#[tokio::test(start_paused = true)]
async fn a_failed_barrier_write_that_no_newer_manifest_rules_out_is_not_a_definite_failure() {
    let cluster = TestCluster::new();
    let store = SealBarrierWriteStore::new(&cluster, SealBarrierWriteFault::FailWithoutApplying);
    let error = seal_on_store(&cluster, store, "omega", 2).await;
    assert!(
        matches!(
            error.failure,
            ApplicationVersionSealFailure::BarrierWriteOutcomeUnknown { .. }
        ),
        "only a newer manifest proves that the write never lands: {error:?}"
    );
    assert_eq!(recorded_barrier(&cluster).await.application_version, 1);
}
