// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use dexzd_clock::WallClock;
use dexzd_cluster_metadata::{
    AttributeIndexCapacity, AttributeIndexDeclaration, ClusterConfig, LeaseAcquisitionDelay,
    LeaseConfig, LeaseHandle, LeaseReleaseError, LeaseStatus, MAX_METADATA_FORMAT_VERSION,
    ManifestChange, MetadataError, NodeConfig, acquire_lease, bootstrap_or_validate,
    bump_node_epoch, create_initial_manifest, raise_version_barrier, read_attribute_index_registry,
    read_manifest, register_attribute_indexes, update_manifest, update_partition_snapshot,
    validate_attribute_index_capacity,
};
use dexzd_object_store::{
    ByteRange, ObjectContent, ObjectListing, ObjectMetadata, ObjectStore, ObjectStoreError,
    ObjectStoreErrorKind, ObjectStoreOperation, ObjectStoreResult, WriteCondition, WriteOutcome,
};
use dexzd_protocol::dex::IndexType;
use dexzd_protocol::dexzd::v1::{
    ClusterObject, ControllerLease, Manifest, NodeLease, SnapshotReference,
};
use prost::Message;
use tokio::sync::{Barrier, Notify};
use tokio::time::Instant;

#[derive(Default)]
struct MemoryStore {
    objects: Mutex<BTreeMap<String, (Bytes, String)>>,
    next_etag: AtomicU64,
    unknown_next_manifest_write: AtomicBool,
    unknown_next_create_key: Mutex<Option<&'static str>>,
    block_next_lease_renewal: AtomicBool,
    block_lease_renewals: AtomicBool,
    fail_next_lease_renewal: AtomicBool,
    fail_lease_renewals: AtomicBool,
    hang_after_next_lease_renewal_write: AtomicBool,
    unknown_after_next_lease_renewal_write: AtomicBool,
    pause_next_lease_release: AtomicBool,
    release_started: Notify,
    continue_release: Notify,
    unknown_next_release_before_write: AtomicBool,
    unknown_next_release_after_write: AtomicBool,
    reject_next_lease_release: AtomicBool,
    reject_next_manifest_write: AtomicBool,
    block_next_manifest_write: AtomicBool,
    manifest_write_blocked: Notify,
    manifest_read_barrier: Mutex<Option<(Arc<Barrier>, usize)>>,
    registry_read_barrier: Mutex<Option<(Arc<Barrier>, usize)>>,
    lease_read_instants: Mutex<Vec<Instant>>,
    lease_renewal_write_delay: Mutex<Option<Duration>>,
    lease_renewal_write_count: AtomicU64,
}

impl MemoryStore {
    fn object_count(&self) -> usize {
        self.objects.lock().expect("test store mutex").len()
    }
}

#[async_trait]
impl ObjectStore for MemoryStore {
    async fn put(
        &self,
        key: &str,
        body: Bytes,
        condition: WriteCondition,
    ) -> ObjectStoreResult<WriteOutcome> {
        let is_lease_release = key.starts_with("lease/")
            && NodeLease::decode(body.clone())
                .is_ok_and(|lease| lease.expires_at_unix_micros == i64::MIN);
        let is_lease_renewal = key.starts_with("lease/")
            && !is_lease_release
            && matches!(condition, WriteCondition::ReplaceIfEtagMatches { .. });
        let renewal_write_delay = *self
            .lease_renewal_write_delay
            .lock()
            .expect("test store mutex");
        if is_lease_renewal && let Some(delay) = renewal_write_delay {
            self.lease_renewal_write_count
                .fetch_add(1, Ordering::SeqCst);
            // A slow host or disk: the write lands only after the delay.
            tokio::time::sleep(delay).await;
        }
        if key.starts_with("lease/")
            && !is_lease_release
            && matches!(condition, WriteCondition::ReplaceIfEtagMatches { .. })
            && self
                .hang_after_next_lease_renewal_write
                .swap(false, Ordering::SeqCst)
        {
            // The write lands, but its response never arrives.
            let landed = self.put(key, body, condition).await;
            assert!(matches!(landed, Ok(WriteOutcome::Written { .. })));
            return std::future::pending().await;
        }
        if key.starts_with("lease/")
            && !is_lease_release
            && matches!(condition, WriteCondition::ReplaceIfEtagMatches { .. })
            && self
                .unknown_after_next_lease_renewal_write
                .swap(false, Ordering::SeqCst)
        {
            let landed = self.put(key, body, condition).await;
            assert!(matches!(landed, Ok(WriteOutcome::Written { .. })));
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::OutcomeUnknown,
                "injected lost renewal response after write",
            ));
        }
        if is_lease_release && self.pause_next_lease_release.swap(false, Ordering::SeqCst) {
            self.release_started.notify_one();
            self.continue_release.notified().await;
        }
        if is_lease_release && self.reject_next_lease_release.swap(false, Ordering::SeqCst) {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::Transient,
                "injected lease release rejection",
            ));
        }
        if key == "manifest"
            && self
                .reject_next_manifest_write
                .swap(false, Ordering::SeqCst)
        {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::Transient,
                "injected manifest write rejection",
            ));
        }
        if key == "manifest" && self.block_next_manifest_write.swap(false, Ordering::SeqCst) {
            self.manifest_write_blocked.notify_one();
            return std::future::pending().await;
        }
        if is_lease_release
            && self
                .unknown_next_release_before_write
                .swap(false, Ordering::SeqCst)
        {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::OutcomeUnknown,
                "injected lost release response without write",
            ));
        }
        if matches!(&condition, WriteCondition::CreateOnly) {
            let mut unknown_key = self
                .unknown_next_create_key
                .lock()
                .expect("test store mutex");
            if unknown_key
                .as_ref()
                .is_some_and(|unknown_key| *unknown_key == key)
            {
                *unknown_key = None;
                return Err(ObjectStoreError::new(
                    ObjectStoreOperation::Put,
                    key,
                    ObjectStoreErrorKind::OutcomeUnknown,
                    "injected lost response without write",
                ));
            }
        }
        if key.starts_with("lease/")
            && matches!(&condition, WriteCondition::ReplaceIfEtagMatches { .. })
            && (self.block_next_lease_renewal.swap(false, Ordering::SeqCst)
                || self.block_lease_renewals.load(Ordering::SeqCst))
        {
            return std::future::pending().await;
        }
        if key.starts_with("lease/")
            && matches!(condition, WriteCondition::ReplaceIfEtagMatches { .. })
            && (self.fail_next_lease_renewal.swap(false, Ordering::SeqCst)
                || self.fail_lease_renewals.load(Ordering::SeqCst))
        {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::Transient,
                "injected lease renewal failure",
            ));
        }
        let mut objects = self.objects.lock().expect("test store mutex");
        let existing = objects.get(key);
        let matches_condition = match condition {
            WriteCondition::Unconditional => true,
            WriteCondition::CreateOnly => existing.is_none(),
            WriteCondition::ReplaceIfEtagMatches { etag } => {
                existing.is_some_and(|(_, current_etag)| *current_etag == etag)
            }
        };
        if !matches_condition {
            return Ok(WriteOutcome::PreconditionFailed);
        }
        let etag = self.next_etag.fetch_add(1, Ordering::SeqCst).to_string();
        objects.insert(key.to_owned(), (body, etag.clone()));
        if is_lease_release
            && self
                .unknown_next_release_after_write
                .swap(false, Ordering::SeqCst)
        {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::OutcomeUnknown,
                "injected lost release response after write",
            ));
        }
        if key == "manifest"
            && self
                .unknown_next_manifest_write
                .swap(false, Ordering::SeqCst)
        {
            return Err(ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::OutcomeUnknown,
                "injected lost response after write",
            ));
        }
        Ok(WriteOutcome::Written { etag })
    }

    async fn put_file(
        &self,
        key: &str,
        path: &Path,
        condition: WriteCondition,
    ) -> ObjectStoreResult<WriteOutcome> {
        let body = tokio::fs::read(path).await.map_err(|error| {
            ObjectStoreError::new(
                ObjectStoreOperation::Put,
                key,
                ObjectStoreErrorKind::Permanent,
                error.to_string(),
            )
        })?;
        self.put(key, Bytes::from(body), condition).await
    }

    async fn get(&self, key: &str) -> ObjectStoreResult<Option<ObjectContent>> {
        if key.starts_with("lease/") {
            self.lease_read_instants
                .lock()
                .expect("test store mutex")
                .push(Instant::now());
        }
        let content =
            self.objects
                .lock()
                .expect("test store mutex")
                .get(key)
                .map(|(body, etag)| ObjectContent {
                    bytes: body.clone(),
                    etag: etag.clone(),
                    object_size: body.len() as u64,
                });
        if key == "manifest" || key == "registry/attribute-indexes" {
            let barrier = {
                let pending_barrier = if key == "manifest" {
                    &self.manifest_read_barrier
                } else {
                    &self.registry_read_barrier
                };
                let mut pending = pending_barrier.lock().expect("test store mutex");
                if let Some((barrier, remaining)) = pending.as_mut() {
                    let barrier = Arc::clone(barrier);
                    *remaining -= 1;
                    if *remaining == 0 {
                        drop(pending.take());
                    }
                    Some(barrier)
                } else {
                    None
                }
            };
            if let Some(barrier) = barrier {
                barrier.wait().await;
            }
        }
        Ok(content)
    }

    async fn get_range(
        &self,
        key: &str,
        range: ByteRange,
    ) -> ObjectStoreResult<Option<ObjectContent>> {
        Ok(self.get(key).await?.map(|mut content| {
            let start = (range.start as usize).min(content.bytes.len());
            let end = (range.end_inclusive as usize)
                .saturating_add(1)
                .min(content.bytes.len());
            content.bytes = content.bytes.slice(start..end.max(start));
            content
        }))
    }

    async fn get_to_file(&self, key: &str, path: &Path) -> ObjectStoreResult<Option<u64>> {
        let Some(content) = self.get(key).await? else {
            return Ok(None);
        };
        tokio::fs::write(path, &content.bytes)
            .await
            .map_err(|error| {
                ObjectStoreError::new(
                    ObjectStoreOperation::Get,
                    key,
                    ObjectStoreErrorKind::Permanent,
                    error.to_string(),
                )
            })?;
        Ok(Some(content.object_size))
    }

    async fn head(&self, key: &str) -> ObjectStoreResult<Option<ObjectMetadata>> {
        Ok(self.get(key).await?.map(|content| ObjectMetadata {
            key: key.to_owned(),
            size: content.object_size,
            etag: content.etag,
            last_modified_unix_micros: None,
        }))
    }

    async fn delete(&self, key: &str) -> ObjectStoreResult<()> {
        self.objects.lock().expect("test store mutex").remove(key);
        Ok(())
    }

    async fn delete_many(&self, keys: &[String]) -> ObjectStoreResult<()> {
        for key in keys {
            self.delete(key).await?;
        }
        Ok(())
    }

    async fn list(
        &self,
        prefix: &str,
        start_after: Option<&str>,
        max_keys: u32,
    ) -> ObjectStoreResult<ObjectListing> {
        let objects = self.objects.lock().expect("test store mutex");
        let matching: Vec<_> = objects
            .iter()
            .filter(|(key, _)| {
                key.starts_with(prefix) && start_after.is_none_or(|after| key.as_str() > after)
            })
            .take(max_keys as usize)
            .map(|(key, (body, etag))| ObjectMetadata {
                key: key.clone(),
                size: body.len() as u64,
                etag: etag.clone(),
                last_modified_unix_micros: None,
            })
            .collect();
        Ok(ObjectListing {
            objects: matching,
            next_start_after: None,
        })
    }
}

struct TestClock {
    start: Instant,
    unix_micros: i64,
    offset_micros: AtomicI64,
}

impl Default for TestClock {
    fn default() -> Self {
        Self {
            start: Instant::now(),
            unix_micros: 1_800_000_000_000_000,
            offset_micros: AtomicI64::new(0),
        }
    }
}

impl WallClock for TestClock {
    fn now_unix_micros(&self) -> i64 {
        self.unix_micros
            + self.start.elapsed().as_micros() as i64
            + self.offset_micros.load(Ordering::SeqCst)
    }
}

fn node() -> NodeConfig {
    NodeConfig {
        node_id: "node-a".to_owned(),
        incarnation: 1,
        internal_address: "127.0.0.1:9000".to_owned(),
    }
}

#[tokio::test(start_paused = true)]
async fn first_bootstrap_and_second_node_validate_immutable_cluster() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    let first = bootstrap_or_validate(&store, &clock, &ClusterConfig::default())
        .await
        .unwrap();
    let second = bootstrap_or_validate(&store, &clock, &ClusterConfig::default())
        .await
        .unwrap();
    assert_eq!(first.cluster, second.cluster);
    assert_eq!(first.partition_hasher.partition_count(), 1024);
    assert_eq!(first.cluster.partition_hash_key.len(), 16);
    assert_eq!(store.object_count(), 1);
    let error = bootstrap_or_validate(
        &store,
        &clock,
        &ClusterConfig {
            partition_count: 512,
            ..ClusterConfig::default()
        },
    )
    .await
    .unwrap_err();
    assert!(matches!(
        error,
        MetadataError::PartitionCountMismatch {
            configured: 512,
            stored: 1024,
        }
    ));
    let message = error.to_string();
    assert!(
        message.contains("configured 512") && message.contains("records 1024"),
        "{message}"
    );
    let mut stored =
        ClusterObject::decode(store.get("cluster").await.unwrap().unwrap().bytes).unwrap();
    stored.partition_hash_algorithm = 0;
    store
        .put(
            "cluster",
            Bytes::from(stored.encode_to_vec()),
            WriteCondition::Unconditional,
        )
        .await
        .unwrap();
    assert!(matches!(
        bootstrap_or_validate(&store, &clock, &ClusterConfig::default()).await,
        Err(MetadataError::ClusterMismatch {
            field: "partition hash algorithm",
            ..
        })
    ));
    stored.partition_hash_algorithm = first.cluster.partition_hash_algorithm;
    stored.key_layout_version += 1;
    store
        .put(
            "cluster",
            Bytes::from(stored.encode_to_vec()),
            WriteCondition::Unconditional,
        )
        .await
        .unwrap();
    assert!(matches!(
        bootstrap_or_validate(&store, &clock, &ClusterConfig::default()).await,
        Err(MetadataError::ClusterMismatch {
            field: "key layout version",
            ..
        })
    ));
}

#[tokio::test(start_paused = true)]
async fn rejected_node_ids_never_enter_manifest_or_lease_keys() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    let invalid_node = NodeConfig {
        node_id: "Node_A".to_owned(),
        ..node()
    };
    assert!(matches!(
        create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &invalid_node, None).await,
        Err(MetadataError::InvalidNodeIdentifier(_))
    ));
    assert!(matches!(
        bump_node_epoch(store.as_ref(), clock.as_ref(), &invalid_node).await,
        Err(MetadataError::InvalidNodeIdentifier(_))
    ));
    assert!(matches!(
        acquire_lease(store.clone(), clock, &invalid_node, &LeaseConfig::default()).await,
        Err(MetadataError::InvalidNodeIdentifier(_))
    ));
    assert_eq!(store.object_count(), 0);
}

#[tokio::test(start_paused = true)]
async fn create_only_retries_when_unknown_write_did_not_land() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    *store.unknown_next_create_key.lock().unwrap() = Some("cluster");
    let cluster = bootstrap_or_validate(&store, &clock, &ClusterConfig::default())
        .await
        .unwrap();
    assert_eq!(cluster.partition_hasher.partition_count(), 1024);
    *store.unknown_next_create_key.lock().unwrap() = Some("manifest");
    let manifest = create_initial_manifest(&store, &clock, 2, &node(), None)
        .await
        .unwrap();
    assert_eq!(manifest.version, 1);
    assert_eq!(store.object_count(), 2);
}

#[tokio::test(start_paused = true)]
async fn concurrent_manifest_edits_both_apply_with_increasing_versions() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    let initial = create_initial_manifest(store.as_ref(), clock.as_ref(), 4, &node(), None)
        .await
        .unwrap();
    *store.manifest_read_barrier.lock().unwrap() = Some((Arc::new(Barrier::new(2)), 2));
    assert_eq!(initial.version, 1);
    assert_eq!(initial.partitions.len(), 4);
    assert!(
        initial
            .partitions
            .iter()
            .all(|partition| partition.owner_node_id == "node-a" && partition.segments[0].is_open)
    );
    let first_store = Arc::clone(&store);
    let first_clock = Arc::clone(&clock);
    let first = tokio::spawn(async move {
        update_manifest(first_store.as_ref(), first_clock.as_ref(), |manifest| {
            manifest.nodes.get_mut("node-a").unwrap().internal_address =
                "127.0.0.1:9001".to_owned();
            Ok(ManifestChange::Changed)
        })
        .await
    });
    let second_store = Arc::clone(&store);
    let second_clock = Arc::clone(&clock);
    let second = tokio::spawn(async move {
        update_manifest(second_store.as_ref(), second_clock.as_ref(), |manifest| {
            manifest.controller_lease = Some(ControllerLease {
                node_id: "node-a".to_owned(),
                expires_at_unix_micros: 100,
            });
            Ok(ManifestChange::Changed)
        })
        .await
    });
    let first_result = first.await.unwrap().unwrap();
    let second_result = second.await.unwrap().unwrap();
    assert_ne!(first_result.version, second_result.version);
    let final_manifest = read_manifest(store.as_ref()).await.unwrap().unwrap();
    assert_eq!(final_manifest.version, 3);
    assert_eq!(
        final_manifest.nodes["node-a"].internal_address,
        "127.0.0.1:9001"
    );
    assert!(final_manifest.controller_lease.is_some());
    let epoch = bump_node_epoch(store.as_ref(), clock.as_ref(), &node())
        .await
        .unwrap();
    assert_eq!(epoch, 1);
    assert!(
        read_manifest(store.as_ref())
            .await
            .unwrap()
            .unwrap()
            .partitions
            .iter()
            .all(|partition| partition.owner_epoch == 1)
    );
}

#[tokio::test(start_paused = true)]
async fn manifest_write_with_unknown_outcome_is_applied_once() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    create_initial_manifest(&store, &clock, 2, &node(), None)
        .await
        .unwrap();
    store
        .unknown_next_manifest_write
        .store(true, Ordering::SeqCst);
    let result = update_manifest(&store, &clock, |manifest: &mut Manifest| {
        manifest.nodes.get_mut("node-a").unwrap().internal_address = "new-address".to_owned();
        Ok(ManifestChange::Changed)
    })
    .await
    .unwrap();
    assert_eq!(result.version, 2);
    assert_eq!(read_manifest(&store).await.unwrap().unwrap().version, 2);
}

#[tokio::test(start_paused = true)]
async fn snapshot_and_version_barrier_updates_reject_unsupported_versions() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    create_initial_manifest(&store, &clock, 2, &node(), None)
        .await
        .unwrap();
    let snapshot = SnapshotReference {
        node_id: "node-a".to_owned(),
        lineage_id: vec![7; 16],
        snapshot_number: 1,
        manifest_key: "snapshot/node-a/manifest/1".to_owned(),
    };
    let updated = update_partition_snapshot(&store, &clock, 0, snapshot.clone())
        .await
        .unwrap();
    assert_eq!(updated.version, 2);
    assert_eq!(
        update_partition_snapshot(&store, &clock, 0, snapshot)
            .await
            .unwrap()
            .version,
        2
    );
    assert_eq!(
        raise_version_barrier(&store, &clock, 1, 1)
            .await
            .unwrap()
            .version,
        2
    );
    assert!(matches!(
        raise_version_barrier(&store, &clock, 2, 1).await,
        Err(MetadataError::UnsupportedVersionBarrier { .. })
    ));
    let mut future_manifest = read_manifest(&store).await.unwrap().unwrap();
    future_manifest
        .version_barrier
        .as_mut()
        .unwrap()
        .format_version = MAX_METADATA_FORMAT_VERSION + 1;
    store
        .put(
            "manifest",
            Bytes::from(future_manifest.encode_to_vec()),
            WriteCondition::Unconditional,
        )
        .await
        .unwrap();
    assert!(matches!(
        update_manifest(&store, &clock, |_| Ok(ManifestChange::Changed)).await,
        Err(MetadataError::UnsupportedVersionBarrier { .. })
    ));
}

#[tokio::test(start_paused = true)]
async fn lease_acquires_renews_and_rejects_second_process_with_same_node_id() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let first = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    assert_eq!(first.epoch(), 1);
    let mut status = first.subscribe();
    let first_deadline = match *status.borrow() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(_) => panic!("expected valid lease"),
    };
    assert!(matches!(
        acquire_lease(store.clone(), clock.clone(), &node(), &config).await,
        Err(MetadataError::LeaseHeld { .. })
    ));
    assert_eq!(
        read_manifest(store.as_ref()).await.unwrap().unwrap().nodes["node-a"].epoch,
        1
    );
    tokio::time::advance(Duration::from_secs(4)).await;
    status.changed().await.unwrap();
    let second_deadline = match *status.borrow() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(_) => panic!("expected renewal"),
    };
    assert!(second_deadline > first_deadline);
    first.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_proven_stopped_holder_is_taken_over_at_once_with_a_raised_epoch() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let crashed_holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    assert_eq!(crashed_holder.epoch(), 1);
    // Dropping the handle leaves the lease held until expiry, like a crash.
    drop(crashed_holder);
    let config = LeaseConfig {
        fail_fast: true,
        should_take_over_held_lease: true,
        ..LeaseConfig::default()
    };
    let started = Instant::now();
    let successor = acquire_lease(store.clone(), clock, &node(), &config)
        .await
        .unwrap();
    assert_eq!(Instant::now(), started, "the takeover waits for no expiry");
    assert_eq!(successor.epoch(), 2);
    assert_eq!(
        read_manifest(store.as_ref()).await.unwrap().unwrap().nodes["node-a"].epoch,
        2
    );
    assert!(matches!(
        *successor.subscribe().borrow(),
        LeaseStatus::ValidUntil(_)
    ));
    successor.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_takeover_after_expiry_and_grace() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let first = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    drop(first);
    tokio::time::advance(Duration::from_secs(12)).await;
    let second = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    assert_eq!(second.epoch(), 2);
    assert!(matches!(
        *second.subscribe().borrow(),
        LeaseStatus::ValidUntil(_)
    ));
    second.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_waiter_acquires_only_after_expiry_and_grace() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let first = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    drop(first);
    let second_store = Arc::clone(&store);
    let second_clock = Arc::clone(&clock);
    let waiter = tokio::spawn(async move {
        acquire_lease(second_store, second_clock, &node(), &LeaseConfig::default()).await
    });
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(10)).await;
    assert!(!waiter.is_finished());
    tokio::time::advance(Duration::from_secs(1)).await;
    let second = waiter.await.unwrap().unwrap();
    second.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_waiter_takes_a_released_lease_within_the_poll_interval() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    let waiter_store = Arc::clone(&store);
    let waiter_clock = Arc::clone(&clock);
    let waiter = tokio::spawn(async move {
        acquire_lease(waiter_store, waiter_clock, &node(), &LeaseConfig::default()).await
    });
    tokio::task::yield_now().await;
    tokio::time::advance(Duration::from_secs(2)).await;
    tokio::task::yield_now().await;
    assert!(!waiter.is_finished());
    holder.shutdown().await.unwrap();
    let released_at = Instant::now();
    let successor = waiter.await.unwrap().unwrap();
    // The lease would expire 8 seconds later; the waiter must not wait for that.
    assert!(
        released_at.elapsed() <= Duration::from_secs(1),
        "took the released lease after {:?}",
        released_at.elapsed()
    );
    assert_eq!(successor.epoch(), 2);
    successor.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_waiter_jitters_its_reads_within_the_poll_interval() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    store
        .lease_read_instants
        .lock()
        .expect("test store mutex")
        .clear();
    let waiter_store = Arc::clone(&store);
    let waiter_clock = Arc::clone(&clock);
    let waiter = tokio::spawn(async move {
        acquire_lease(waiter_store, waiter_clock, &node(), &LeaseConfig::default()).await
    });
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert!(!waiter.is_finished());
    let reads = store
        .lease_read_instants
        .lock()
        .expect("test store mutex")
        .clone();
    let gaps: Vec<Duration> = reads.windows(2).map(|pair| pair[1] - pair[0]).collect();
    assert!(gaps.len() >= 7, "{gaps:?}");
    assert!(
        gaps.iter()
            .all(|gap| *gap >= Duration::from_millis(500) && *gap <= Duration::from_secs(1)),
        "{gaps:?}"
    );
    assert!(gaps.iter().any(|gap| *gap != gaps[0]), "{gaps:?}");
    holder.shutdown().await.unwrap();
    waiter.await.unwrap().unwrap().shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_waiter_reads_a_held_lease_within_the_configured_poll_limit() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    store
        .lease_read_instants
        .lock()
        .expect("test store mutex")
        .clear();
    let waiter_store = Arc::clone(&store);
    let waiter_clock = Arc::clone(&clock);
    let waiter = tokio::spawn(async move {
        let config = LeaseConfig {
            held_lease_poll_limit: Duration::from_millis(250),
            ..LeaseConfig::default()
        };
        acquire_lease(waiter_store, waiter_clock, &node(), &config).await
    });
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(!waiter.is_finished());
    let reads = store
        .lease_read_instants
        .lock()
        .expect("test store mutex")
        .clone();
    let gaps: Vec<Duration> = reads.windows(2).map(|pair| pair[1] - pair[0]).collect();
    assert!(gaps.len() >= 11, "{gaps:?}");
    assert!(
        gaps.iter()
            .all(|gap| *gap >= Duration::from_millis(125) && *gap <= Duration::from_millis(250)),
        "{gaps:?}"
    );
    holder.shutdown().await.unwrap();
    waiter.await.unwrap().unwrap().shutdown().await.unwrap();
}

/// Waits a fixed time before writing an available lease.
#[derive(Debug)]
struct FixedAcquisitionDelay(Duration);

impl LeaseAcquisitionDelay for FixedAcquisitionDelay {
    fn delay_before_acquiring(&self) -> Duration {
        self.0
    }
}

#[tokio::test(start_paused = true)]
async fn a_delayed_waiter_leaves_each_released_lease_to_a_readier_process_first() {
    const ACQUISITION_DELAY: Duration = Duration::from_secs(2);
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    let delayed_store = Arc::clone(&store);
    let delayed_clock = Arc::clone(&clock);
    let delayed_waiter = tokio::spawn(async move {
        let config = LeaseConfig {
            acquisition_delay: Some(Arc::new(FixedAcquisitionDelay(ACQUISITION_DELAY))),
            ..LeaseConfig::default()
        };
        acquire_lease(delayed_store, delayed_clock, &node(), &config).await
    });
    let prompt_store = Arc::clone(&store);
    let prompt_clock = Arc::clone(&clock);
    let prompt_waiter = tokio::spawn(async move {
        acquire_lease(prompt_store, prompt_clock, &node(), &LeaseConfig::default()).await
    });
    tokio::time::sleep(Duration::from_secs(2)).await;
    holder.shutdown().await.unwrap();
    // Each waiter reads within its one-second poll; only the prompt one writes at once.
    let prompt = prompt_waiter.await.unwrap().unwrap();
    assert_eq!(prompt.epoch(), 2);
    tokio::time::sleep(ACQUISITION_DELAY * 2).await;
    assert!(!delayed_waiter.is_finished());
    prompt.shutdown().await.unwrap();
    let released_at = Instant::now();
    let delayed = delayed_waiter.await.unwrap().unwrap();
    // A new released version is delayed again before the write.
    assert!(
        released_at.elapsed() >= ACQUISITION_DELAY
            && released_at.elapsed() <= ACQUISITION_DELAY + Duration::from_secs(1),
        "took the released lease after {:?}",
        released_at.elapsed()
    );
    assert_eq!(delayed.epoch(), 3);
    delayed.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_waiter_polling_a_short_lease_still_waits_out_the_grace() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        duration: Duration::from_millis(900),
        takeover_grace: Duration::from_millis(600),
        fail_fast: false,
        should_take_over_held_lease: false,
        ..LeaseConfig::default()
    };
    let crashed = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    drop(crashed);
    let started_at = Instant::now();
    let successor = acquire_lease(store, clock, &node(), &config).await.unwrap();
    // Polls every 300 ms; none of them may take the lease before expiry plus grace.
    assert!(
        started_at.elapsed() >= Duration::from_millis(1_500),
        "took the expired lease after {:?}",
        started_at.elapsed()
    );
    assert!(started_at.elapsed() < Duration::from_millis(1_800));
    successor.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn lease_release_allows_immediate_reacquire() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let first = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    let first_epoch = first.epoch();
    let original = store.get("lease/node-a").await.unwrap().unwrap();
    let original_lease = NodeLease::decode(original.bytes).unwrap();
    first.shutdown().await.unwrap();
    let released = store.get("lease/node-a").await.unwrap().unwrap();
    let released_lease = NodeLease::decode(released.bytes).unwrap();
    assert_eq!(released_lease.expires_at_unix_micros, i64::MIN);
    assert_eq!(released_lease.version, original_lease.version + 1);
    assert_eq!(
        released_lease.holder_process_id,
        original_lease.holder_process_id
    );
    let second = acquire_lease(store, clock, &node(), &config).await.unwrap();
    assert_eq!(second.epoch(), first_epoch + 1);
    second.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn release_after_takeover_preserves_new_holder() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let old_holder = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    clock.offset_micros.store(12_000_000, Ordering::SeqCst);
    let new_holder = acquire_lease(store.clone(), clock, &node(), &config)
        .await
        .unwrap();
    let before = store.get("lease/node-a").await.unwrap().unwrap();
    old_holder.shutdown().await.unwrap();
    let after = store.get("lease/node-a").await.unwrap().unwrap();
    assert_eq!(after.etag, before.etag);
    assert_eq!(after.bytes, before.bytes);
    assert!(matches!(
        *new_holder.subscribe().borrow(),
        LeaseStatus::ValidUntil(_)
    ));
    new_holder.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn release_conflict_preserves_a_concurrent_new_holder() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let old_holder = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    let mut old_status = old_holder.subscribe();
    store.pause_next_lease_release.store(true, Ordering::SeqCst);
    let shutdown = tokio::spawn(old_holder.shutdown());
    old_status.changed().await.unwrap();
    assert!(matches!(&*old_status.borrow(), LeaseStatus::Lost(_)));
    store.release_started.notified().await;
    clock.offset_micros.store(12_000_000, Ordering::SeqCst);
    let new_holder = acquire_lease(store.clone(), clock, &node(), &config)
        .await
        .unwrap();
    let before = store.get("lease/node-a").await.unwrap().unwrap();
    store.continue_release.notify_one();
    shutdown.await.unwrap().unwrap();
    let after = store.get("lease/node-a").await.unwrap().unwrap();
    assert_eq!(after.etag, before.etag);
    assert_eq!(after.bytes, before.bytes);
    new_holder.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn subscribers_see_loss_before_a_blocked_release_times_out() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = holder.subscribe();
    let before = store.get("lease/node-a").await.unwrap().unwrap();
    store.block_next_lease_renewal.store(true, Ordering::SeqCst);
    let shutdown = tokio::spawn(holder.shutdown());
    status.changed().await.unwrap();
    assert!(matches!(&*status.borrow(), LeaseStatus::Lost(_)));
    assert!(!shutdown.is_finished());
    tokio::time::advance(Duration::from_secs(11)).await;
    assert!(matches!(
        shutdown.await.unwrap(),
        Err(LeaseReleaseError::TimedOut { budget, .. }) if budget == LeaseHandle::RELEASE_BUDGET
    ));
    let after = store.get("lease/node-a").await.unwrap().unwrap();
    assert_eq!(after.etag, before.etag);
    assert_eq!(after.bytes, before.bytes);
}

#[tokio::test(start_paused = true)]
async fn a_rejected_release_is_reported_and_the_lease_stays_held() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let holder = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    store
        .reject_next_lease_release
        .store(true, Ordering::SeqCst);
    assert!(matches!(
        holder.shutdown().await,
        Err(LeaseReleaseError::Rejected {
            source: MetadataError::Store(_),
            ..
        })
    ));
    assert!(matches!(
        acquire_lease(store, clock, &node(), &config).await,
        Err(MetadataError::LeaseHeld { .. })
    ));
}

#[tokio::test(start_paused = true)]
async fn a_failed_epoch_update_releases_the_written_lease() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    store
        .reject_next_manifest_write
        .store(true, Ordering::SeqCst);
    assert!(matches!(
        acquire_lease(store.clone(), clock.clone(), &node(), &config).await,
        Err(MetadataError::Store(_))
    ));
    let released = store.get("lease/node-a").await.unwrap().unwrap();
    assert_eq!(
        NodeLease::decode(released.bytes)
            .unwrap()
            .expires_at_unix_micros,
        i64::MIN
    );
    let successor = acquire_lease(store, clock, &node(), &config).await.unwrap();
    assert_eq!(successor.epoch(), 1);
    successor.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_cancelled_acquisition_releases_the_written_lease() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    store
        .block_next_manifest_write
        .store(true, Ordering::SeqCst);
    let acquisition_store = Arc::clone(&store);
    let acquisition_clock = Arc::clone(&clock);
    let acquisition_config = config.clone();
    let acquisition = tokio::spawn(async move {
        acquire_lease(
            acquisition_store,
            acquisition_clock,
            &node(),
            &acquisition_config,
        )
        .await
    });
    store.manifest_write_blocked.notified().await;
    acquisition.abort();
    assert!(matches!(acquisition.await, Err(error) if error.is_cancelled()));
    // Far below the ten-second lease, so only the release can free it.
    tokio::time::timeout(Duration::from_secs(1), async {
        loop {
            let current = store.get("lease/node-a").await.unwrap().unwrap();
            if NodeLease::decode(current.bytes)
                .unwrap()
                .expires_at_unix_micros
                == i64::MIN
            {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the cancelled acquisition releases its lease");
    let successor = acquire_lease(store, clock, &node(), &config).await.unwrap();
    assert_eq!(successor.epoch(), 1);
    successor.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn release_handles_unknown_outcomes_with_and_without_a_write() {
    for was_written in [true, false] {
        let store = Arc::new(MemoryStore::default());
        let clock = Arc::new(TestClock::default());
        create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
            .await
            .unwrap();
        let holder = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
            .await
            .unwrap();
        let before = store.get("lease/node-a").await.unwrap().unwrap();
        if was_written {
            store
                .unknown_next_release_after_write
                .store(true, Ordering::SeqCst);
        } else {
            store
                .unknown_next_release_before_write
                .store(true, Ordering::SeqCst);
        }
        holder.shutdown().await.unwrap();
        let after = store.get("lease/node-a").await.unwrap().unwrap();
        let released = NodeLease::decode(after.bytes).unwrap();
        assert_eq!(released.expires_at_unix_micros, i64::MIN);
        assert_ne!(after.etag, before.etag);
    }
}

#[tokio::test(start_paused = true)]
async fn waiter_stays_pending_while_holder_renews() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(
        store.clone(),
        clock.clone(),
        &node(),
        &LeaseConfig::default(),
    )
    .await
    .unwrap();
    let waiter =
        tokio::spawn(
            async move { acquire_lease(store, clock, &node(), &LeaseConfig::default()).await },
        );
    tokio::task::yield_now().await;
    for _ in 0..6 {
        tokio::time::advance(Duration::from_secs(4)).await;
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished());
    }
    holder.shutdown().await.unwrap();
    waiter.abort();
    assert!(matches!(waiter.await, Err(error) if error.is_cancelled()));
}

#[tokio::test(start_paused = true)]
async fn old_holder_reports_loss_after_takeover() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        fail_fast: true,
        ..LeaseConfig::default()
    };
    let old_holder = acquire_lease(store.clone(), clock.clone(), &node(), &config)
        .await
        .unwrap();
    let mut old_status = old_holder.subscribe();
    clock.offset_micros.store(12_000_000, Ordering::SeqCst);
    let new_holder = acquire_lease(store, clock, &node(), &config).await.unwrap();
    assert_eq!(new_holder.epoch(), old_holder.epoch() + 1);
    tokio::time::advance(Duration::from_secs(4)).await;
    old_status.changed().await.unwrap();
    assert!(
        matches!(&*old_status.borrow(), LeaseStatus::Lost(detail) if detail.contains("precondition failed") && !detail.contains("retries"))
    );
    old_holder.shutdown().await.unwrap();
    new_holder.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn hung_renewal_attempts_time_out_retry_and_report_loss_before_the_local_deadline() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let holder = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = holder.subscribe();
    let validity_deadline = holder.validity_deadline();
    let armed_deadline = validity_deadline
        .armed_deadline()
        .expect("an acquired lease arms its deadline");
    store.block_lease_renewals.store(true, Ordering::SeqCst);
    tokio::time::advance(Duration::from_secs(4)).await;
    assert!(matches!(*status.borrow(), LeaseStatus::ValidUntil(_)));
    // Auto-advance steps through each attempt timeout; a single large advance would skip them.
    tokio::time::timeout(Duration::from_secs(6), status.changed())
        .await
        .expect("the loss is reported before the local deadline")
        .unwrap();
    assert!(tokio::time::Instant::now().into_std() < armed_deadline);
    assert!(matches!(
        &*status.borrow(),
        LeaseStatus::Lost(detail) if detail.contains("renewal exceeded local lease deadline")
    ));
    assert_eq!(validity_deadline.armed_deadline(), Some(armed_deadline));
    assert!(
        !validity_deadline.is_valid_at(tokio::time::Instant::now().into_std()),
        "a lost lease is invalid before its deadline, though the deadline stays armed"
    );
    assert_eq!(
        holder
            .authorization()
            .validity_at(tokio::time::Instant::now().into_std()),
        dexzd_cluster_metadata::LeaseValidity::Revoked
    );
    store.block_lease_renewals.store(false, Ordering::SeqCst);
    holder.shutdown().await.unwrap();
    assert_eq!(validity_deadline.armed_deadline(), None);
}

/// A renewal write that a busy development host takes 15 s to finish.
const SLOW_RENEWAL_WRITE: Duration = Duration::from_secs(15);

#[tokio::test(start_paused = true)]
async fn a_thirty_second_lease_with_derived_attempts_loses_slow_renewals() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        duration: Duration::from_secs(30),
        ..LeaseConfig::default()
    };
    assert_eq!(
        config.effective_renewal_attempt_timeout(),
        Duration::from_secs(5)
    );
    let holder = acquire_lease(store.clone(), clock, &node(), &config)
        .await
        .unwrap();
    let mut status = holder.subscribe();
    assert!(matches!(
        *status.borrow_and_update(),
        LeaseStatus::ValidUntil(_)
    ));
    *store.lease_renewal_write_delay.lock().unwrap() = Some(SLOW_RENEWAL_WRITE);
    // 5 s attempts are cut off, and the last one gets under 10 s of the remaining validity.
    tokio::time::timeout(Duration::from_secs(31), status.changed())
        .await
        .expect("the loss is reported before the lease ends")
        .unwrap();
    assert!(matches!(
        &*status.borrow(),
        LeaseStatus::Lost(detail) if detail.contains("renewal exceeded local lease deadline")
    ));
    *store.lease_renewal_write_delay.lock().unwrap() = None;
    holder.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_ninety_second_lease_with_twenty_second_attempts_keeps_slow_renewals() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let config = LeaseConfig {
        duration: Duration::from_secs(90),
        renewal_attempt_timeout: Some(Duration::from_secs(20)),
        ..LeaseConfig::default()
    };
    let holder = acquire_lease(store.clone(), clock, &node(), &config)
        .await
        .unwrap();
    let mut status = holder.subscribe();
    let mut previous_deadline = match *status.borrow_and_update() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(ref detail) => panic!("expected a valid lease: {detail}"),
    };
    *store.lease_renewal_write_delay.lock().unwrap() = Some(SLOW_RENEWAL_WRITE);
    let renewal_count = 5;
    for _ in 0..renewal_count {
        // Renewal starts 30 s after the last one was sent and takes 15 s.
        tokio::time::timeout(Duration::from_secs(46), status.changed())
            .await
            .expect("each slow renewal completes")
            .unwrap();
        let renewed_deadline = match *status.borrow_and_update() {
            LeaseStatus::ValidUntil(deadline) => deadline,
            LeaseStatus::Lost(ref detail) => panic!("a slow renewal lost the lease: {detail}"),
        };
        assert!(renewed_deadline >= previous_deadline + Duration::from_secs(30));
        previous_deadline = renewed_deadline;
    }
    // Every renewal finished in its first attempt; none was cut off and retried.
    assert_eq!(
        store.lease_renewal_write_count.load(Ordering::SeqCst),
        renewal_count
    );
    *store.lease_renewal_write_delay.lock().unwrap() = None;
    holder.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn one_transient_renewal_failure_is_retried_without_losing_the_lease() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let handle = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = handle.subscribe();
    let first_deadline = handle
        .validity_deadline()
        .armed_deadline()
        .expect("an acquired lease arms its deadline");
    store.fail_next_lease_renewal.store(true, Ordering::SeqCst);
    tokio::time::advance(Duration::from_secs(4)).await;
    status.changed().await.unwrap();
    assert!(matches!(*status.borrow(), LeaseStatus::ValidUntil(_)));
    let renewed_deadline = handle
        .validity_deadline()
        .armed_deadline()
        .expect("a renewed lease stays armed");
    assert!(renewed_deadline > first_deadline);
    handle.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_timed_out_renewal_that_landed_is_adopted_on_the_retry() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let handle = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = handle.subscribe();
    let first_deadline = match *status.borrow_and_update() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(_) => panic!("expected a valid lease"),
    };
    store
        .hang_after_next_lease_renewal_write
        .store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(6), status.changed())
        .await
        .expect("the retry confirms the landed renewal before the deadline")
        .unwrap();
    let renewed_deadline = match *status.borrow() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(ref detail) => panic!("the landed renewal was lost: {detail}"),
    };
    // Validity counts from the timed-out attempt sent at 3.3 s, not from the retry after 5 s.
    let renewal_interval = LeaseConfig::default().duration / 3;
    assert!(renewed_deadline >= first_deadline + renewal_interval);
    assert!(renewed_deadline < first_deadline + renewal_interval + Duration::from_millis(100));
    handle.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn a_renewal_with_an_unknown_outcome_that_landed_is_confirmed_by_a_read() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let handle = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = handle.subscribe();
    let first_deadline = match *status.borrow_and_update() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(_) => panic!("expected a valid lease"),
    };
    store
        .unknown_after_next_lease_renewal_write
        .store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(4), status.changed())
        .await
        .expect("the read confirms the renewal")
        .unwrap();
    let renewed_deadline = match *status.borrow() {
        LeaseStatus::ValidUntil(deadline) => deadline,
        LeaseStatus::Lost(ref detail) => panic!("the landed renewal was lost: {detail}"),
    };
    // Confirmed by the same attempt, so validity counts from its send time with no retry.
    let renewal_interval = LeaseConfig::default().duration / 3;
    assert!(renewed_deadline >= first_deadline + renewal_interval);
    assert!(renewed_deadline < first_deadline + renewal_interval + Duration::from_millis(100));
    handle.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn persistent_renewal_failures_report_loss_before_the_local_deadline() {
    let store = Arc::new(MemoryStore::default());
    let clock = Arc::new(TestClock::default());
    create_initial_manifest(store.as_ref(), clock.as_ref(), 2, &node(), None)
        .await
        .unwrap();
    let handle = acquire_lease(store.clone(), clock, &node(), &LeaseConfig::default())
        .await
        .unwrap();
    let mut status = handle.subscribe();
    let armed_deadline = handle
        .validity_deadline()
        .armed_deadline()
        .expect("an acquired lease arms its deadline");
    store.fail_lease_renewals.store(true, Ordering::SeqCst);
    tokio::time::timeout(Duration::from_secs(10), status.changed())
        .await
        .expect("the loss is reported before the local deadline")
        .unwrap();
    assert!(tokio::time::Instant::now().into_std() < armed_deadline);
    assert!(matches!(
        &*status.borrow(),
        LeaseStatus::Lost(detail)
            if detail.contains("retries ran out")
                && detail.contains("injected lease renewal failure")
    ));
    store.fail_lease_renewals.store(false, Ordering::SeqCst);
    handle.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn registry_adds_keys_and_rejects_type_conflicts_without_noop_writes() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    let declaration = AttributeIndexDeclaration {
        index_key: "status".to_owned(),
        index_type: 1,
    };
    let first =
        register_attribute_indexes(&store, &clock, 7, std::slice::from_ref(&declaration), None)
            .await
            .unwrap();
    assert_eq!(first.version, 1);
    let write_count = store.next_etag.load(Ordering::SeqCst);
    let second = register_attribute_indexes(&store, &clock, 7, &[declaration], None)
        .await
        .unwrap();
    assert_eq!(second.version, 1);
    assert_eq!(store.next_etag.load(Ordering::SeqCst), write_count);
    assert_eq!(
        read_attribute_index_registry(&store)
            .await
            .unwrap()
            .registrations
            .len(),
        1
    );
    let conflicting = AttributeIndexDeclaration {
        index_key: "status".to_owned(),
        index_type: 2,
    };
    assert!(matches!(
        register_attribute_indexes(&store, &clock, 7, &[conflicting], None).await,
        Err(MetadataError::AttributeIndexConflict { .. })
    ));
    let fresh_store = MemoryStore::default();
    assert!(matches!(
        register_attribute_indexes(
            &fresh_store,
            &clock,
            7,
            &[
                AttributeIndexDeclaration {
                    index_key: "status".to_owned(),
                    index_type: 1
                },
                AttributeIndexDeclaration {
                    index_key: "status".to_owned(),
                    index_type: 2
                },
            ],
            None,
        )
        .await,
        Err(MetadataError::AttributeIndexConflict { .. })
    ));
    assert_eq!(fresh_store.object_count(), 0);
}

#[tokio::test]
async fn registry_capacity_is_per_type_and_tenant_and_preserves_objects_on_rejection() {
    use dexzd_protocol::dex::IndexType;

    let capacity = AttributeIndexCapacity::postgres();
    let store = MemoryStore::default();
    let clock = TestClock::default();
    for (index_type, limit) in [
        (IndexType::Keyword, 10),
        (IndexType::Int, 3),
        (IndexType::Double, 3),
        (IndexType::Bool, 3),
        (IndexType::Datetime, 3),
        (IndexType::KeywordArray, 3),
        (IndexType::Text, 3),
    ] {
        let declarations: Vec<_> = (0..limit)
            .map(|index| AttributeIndexDeclaration {
                index_key: format!("{index_type:?}-{index}"),
                index_type: index_type as i32,
            })
            .collect();
        let registry =
            register_attribute_indexes(&store, &clock, 7, &declarations, Some(&capacity))
                .await
                .unwrap();
        let before = store
            .get("registry/attribute-indexes")
            .await
            .unwrap()
            .unwrap();
        let write_count = store.next_etag.load(Ordering::SeqCst);
        let duplicate =
            register_attribute_indexes(&store, &clock, 7, &declarations, Some(&capacity))
                .await
                .unwrap();
        assert_eq!(duplicate, registry);
        assert_eq!(store.next_etag.load(Ordering::SeqCst), write_count);
        let additional = AttributeIndexDeclaration {
            index_key: format!("{index_type:?}-extra"),
            index_type: index_type as i32,
        };
        let error = register_attribute_indexes(
            &store,
            &clock,
            7,
            std::slice::from_ref(&additional),
            Some(&capacity),
        )
        .await
        .unwrap_err();
        match error {
            MetadataError::AttributeIndexCapacityExceeded {
                tenant_id,
                index_type: rejected_type,
                limit: rejected_limit,
                registered_keys,
                rejected_keys,
            } => {
                assert_eq!(tenant_id, 7);
                assert_eq!(rejected_type, index_type);
                assert_eq!(rejected_limit, limit);
                assert_eq!(rejected_keys, vec![additional.index_key.clone()]);
                assert_eq!(
                    registered_keys,
                    declarations
                        .iter()
                        .map(|declaration| declaration.index_key.clone())
                        .collect::<Vec<_>>()
                );
            }
            other => panic!("unexpected error: {other}"),
        }
        let after = store
            .get("registry/attribute-indexes")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(before.bytes, after.bytes);
        assert_eq!(before.etag, after.etag);
        assert_eq!(store.next_etag.load(Ordering::SeqCst), write_count);
        register_attribute_indexes(&store, &clock, 8, &[additional], Some(&capacity))
            .await
            .unwrap();
    }
    validate_attribute_index_capacity(
        &read_attribute_index_registry(&store).await.unwrap(),
        &capacity,
    )
    .unwrap();
}

#[tokio::test]
async fn registry_without_capacity_allows_existing_behavior_and_startup_detects_overflow() {
    let capacity = AttributeIndexCapacity::postgres();
    let store = MemoryStore::default();
    let clock = TestClock::default();
    let declarations: Vec<_> = (0..11)
        .map(|index| AttributeIndexDeclaration {
            index_key: format!("key-{index}"),
            index_type: 1,
        })
        .collect();
    validate_attribute_index_capacity(&Default::default(), &capacity).unwrap();
    let registry = register_attribute_indexes(&store, &clock, 7, &declarations, None)
        .await
        .unwrap();
    assert!(
        matches!(validate_attribute_index_capacity(&registry, &capacity),
        Err(MetadataError::AttributeIndexCapacityExceeded { tenant_id: 7, index_type: dexzd_protocol::dex::IndexType::Keyword, limit: 10, registered_keys, rejected_keys }) if registered_keys.len() == 11 && rejected_keys.is_empty())
    );
    let mut duplicate_registry = registry;
    duplicate_registry.registrations.truncate(10);
    duplicate_registry
        .registrations
        .push(duplicate_registry.registrations[0].clone());
    validate_attribute_index_capacity(&duplicate_registry, &capacity).unwrap();
}

#[tokio::test]
async fn concurrent_registry_cas_never_exceeds_capacity() {
    let capacity = AttributeIndexCapacity::postgres();
    let store = MemoryStore::default();
    let clock = TestClock::default();
    let declarations: Vec<_> = (0..9)
        .map(|index| AttributeIndexDeclaration {
            index_key: format!("key-{index}"),
            index_type: 1,
        })
        .collect();
    register_attribute_indexes(&store, &clock, 7, &declarations, Some(&capacity))
        .await
        .unwrap();
    *store.registry_read_barrier.lock().unwrap() = Some((Arc::new(Barrier::new(2)), 2));
    let first = [AttributeIndexDeclaration {
        index_key: "first".to_owned(),
        index_type: 1,
    }];
    let second = [AttributeIndexDeclaration {
        index_key: "second".to_owned(),
        index_type: 1,
    }];
    let (first, second) = tokio::join!(
        register_attribute_indexes(&store, &clock, 7, &first, Some(&capacity)),
        register_attribute_indexes(&store, &clock, 7, &second, Some(&capacity)),
    );
    assert_eq!(usize::from(first.is_ok()) + usize::from(second.is_ok()), 1);
    let error = first.err().or_else(|| second.err()).unwrap();
    assert!(matches!(
        error,
        MetadataError::AttributeIndexCapacityExceeded { limit: 10, .. }
    ));
    let registry = read_attribute_index_registry(&store).await.unwrap();
    assert_eq!(registry.registrations.len(), 10);
    assert_eq!(registry.version, 2);
}

#[tokio::test]
async fn registration_only_checks_new_types_for_the_requesting_tenant() {
    use dexzd_protocol::dex::IndexType;

    let store = MemoryStore::default();
    let clock = TestClock::default();
    let capacity = AttributeIndexCapacity::postgres();
    let declarations: Vec<_> = (0..11)
        .map(|index| AttributeIndexDeclaration {
            index_key: format!("private-key-{index}"),
            index_type: IndexType::Keyword as i32,
        })
        .collect();
    let registry = register_attribute_indexes(&store, &clock, 7, &declarations, None)
        .await
        .unwrap();
    let repeated = register_attribute_indexes(&store, &clock, 7, &declarations, Some(&capacity))
        .await
        .unwrap();
    assert_eq!(repeated, registry);
    let new_keyword = AttributeIndexDeclaration {
        index_key: "new-keyword".to_owned(),
        index_type: IndexType::Keyword as i32,
    };
    register_attribute_indexes(
        &store,
        &clock,
        8,
        std::slice::from_ref(&new_keyword),
        Some(&capacity),
    )
    .await
    .unwrap();
    let int_key = AttributeIndexDeclaration {
        index_key: "new-int".to_owned(),
        index_type: IndexType::Int as i32,
    };
    register_attribute_indexes(
        &store,
        &clock,
        7,
        std::slice::from_ref(&int_key),
        Some(&capacity),
    )
    .await
    .unwrap();
    let mut request = declarations.clone();
    request.extend([new_keyword.clone(), new_keyword.clone(), int_key]);
    let error = register_attribute_indexes(&store, &clock, 7, &request, Some(&capacity))
        .await
        .unwrap_err();
    match error {
        MetadataError::AttributeIndexCapacityExceeded {
            tenant_id,
            index_type,
            registered_keys,
            rejected_keys,
            ..
        } => {
            assert_eq!(tenant_id, 7);
            assert_eq!(index_type, IndexType::Keyword);
            assert_eq!(registered_keys.len(), 11);
            assert_eq!(rejected_keys, vec![new_keyword.index_key]);
        }
        other => panic!("unexpected error: {other}"),
    }
    let overflow: Vec<_> = (0..11)
        .map(|index| AttributeIndexDeclaration {
            index_key: format!("tenant-b-{index}"),
            index_type: IndexType::Keyword as i32,
        })
        .collect();
    let error = register_attribute_indexes(&store, &clock, 8, &overflow, Some(&capacity))
        .await
        .unwrap_err();
    let message = error.to_string();
    assert!(message.contains("tenant 8"));
    assert!(!message.contains("tenant 7"));
    assert!(!message.contains("private-key"));
}

#[tokio::test]
async fn startup_capacity_check_rejects_unknown_stored_index_types() {
    let store = MemoryStore::default();
    let registry = register_attribute_indexes(
        &store,
        &TestClock::default(),
        7,
        &[AttributeIndexDeclaration {
            index_key: "unknown".to_owned(),
            index_type: i32::MAX,
        }],
        None,
    )
    .await
    .unwrap();
    let error = validate_attribute_index_capacity(&registry, &AttributeIndexCapacity::postgres())
        .unwrap_err();
    assert!(matches!(
        error,
        MetadataError::InvalidMetadata {
            key: "registry/attribute-indexes",
            ..
        }
    ));
    assert!(error.to_string().contains("stored type 2147483647"));
}

#[tokio::test]
async fn system_search_fields_do_not_consume_attribute_index_capacity() {
    let store = MemoryStore::default();
    let clock = TestClock::default();
    let capacity = AttributeIndexCapacity::postgres();
    let mut declarations = vec![
        AttributeIndexDeclaration {
            index_key: "DexWorkQueuePermissions".into(),
            index_type: IndexType::KeywordArray as i32,
        },
        AttributeIndexDeclaration {
            index_key: "ActiveStepTypes".into(),
            index_type: IndexType::KeywordArray as i32,
        },
    ];
    declarations.extend((0..3).map(|position| AttributeIndexDeclaration {
        index_key: format!("application_tags_{position}"),
        index_type: IndexType::KeywordArray as i32,
    }));
    let registry = register_attribute_indexes(&store, &clock, 7, &declarations, Some(&capacity))
        .await
        .unwrap();
    validate_attribute_index_capacity(&registry, &capacity).unwrap();
    let error = register_attribute_indexes(
        &store,
        &clock,
        7,
        &[AttributeIndexDeclaration {
            index_key: "application_tags_overflow".into(),
            index_type: IndexType::KeywordArray as i32,
        }],
        Some(&capacity),
    )
    .await
    .unwrap_err();
    match error {
        MetadataError::AttributeIndexCapacityExceeded {
            registered_keys, ..
        } => {
            assert_eq!(registered_keys.len(), 3);
            assert!(
                registered_keys
                    .iter()
                    .all(|key| key.starts_with("application_tags_"))
            );
        }
        error => panic!("unexpected registration error: {error}"),
    }
}
