// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Listings of `AliyunOssObjectStore` read newest versions concurrently, with sequential results.

#[expect(
    dead_code,
    reason = "these tests use only part of the shared create-only store"
)]
#[path = "aliyun_oss/create_only_store.rs"]
mod create_only_store;

use std::collections::{BTreeMap, BTreeSet};
use std::num::NonZeroU32;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use bytes::Bytes;
use dexzd_metrics::NodeMetrics;
use dexzd_object_store::{
    AliyunOssObjectStore, ByteRange, FaultAction, ObjectContent, ObjectListing, ObjectMetadata,
    ObjectStore, ObjectStoreErrorKind, ObjectStoreOperation, ObjectStoreResult, VersionDiscovery,
    VersionedObjectStoreConfig, WriteCondition, WriteOutcome,
};

use create_only_store::{CreateOnlyStore, TEST_MINIMUM_SUPERSEDED_AGE};

/// The listing's bound on newest-version reads in flight.
const DEFAULT_MAX_CONCURRENT_VERSION_READS: usize = 16;
const FLOW_TYPES_PREFIX: &str = "registry/flow-definitions/tenant-a/types/";
const LISTED_PREFIX: &str = "registry/";
/// The delay of every per-key read, so concurrent reads overlap on the paused clock.
const PER_KEY_READ_DELAY: Duration = Duration::from_millis(20);

fn flow_type_key(flow_type: &str) -> String {
    format!("{FLOW_TYPES_PREFIX}{flow_type}")
}

/// Returns the logical key a per-key read touches, or `None` for a listing of many keys.
fn read_logical_key(physical_key: &str) -> Option<&str> {
    physical_key
        .find(".v/")
        .map(|separator| &physical_key[..separator])
}

/// Counts per-key reads of the versioned layer in flight, delaying each one.
struct ReadConcurrencyGauge {
    inner: Arc<dyn ObjectStore>,
    in_flight: AtomicUsize,
    max_in_flight: AtomicUsize,
    read_logical_keys: Mutex<BTreeSet<String>>,
    /// Per-key read delays that replace [`PER_KEY_READ_DELAY`].
    read_delays: Mutex<BTreeMap<String, Duration>>,
    /// Logical keys of finished or cancelled per-key reads, in finishing order.
    finished_logical_keys: Mutex<Vec<String>>,
}

/// Leaves the in-flight count when the read finishes or is cancelled.
struct InFlightRead<'gauge> {
    gauge: &'gauge ReadConcurrencyGauge,
    logical_key: String,
}

impl Drop for InFlightRead<'_> {
    fn drop(&mut self) {
        self.gauge.in_flight.fetch_sub(1, Ordering::SeqCst);
        self.gauge
            .finished_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .push(std::mem::take(&mut self.logical_key));
    }
}

impl ReadConcurrencyGauge {
    fn new(inner: Arc<dyn ObjectStore>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            read_logical_keys: Mutex::new(BTreeSet::new()),
            read_delays: Mutex::new(BTreeMap::new()),
            finished_logical_keys: Mutex::new(Vec::new()),
        })
    }

    /// Delays every per-key read of `logical_key` by `delay`.
    fn set_read_delay(&self, logical_key: &str, delay: Duration) {
        self.read_delays
            .lock()
            .expect("gauge lock is not poisoned")
            .insert(logical_key.to_owned(), delay);
    }

    /// Returns where the last per-key read of `logical_key` finished among all finished reads.
    fn last_finish_position(&self, logical_key: &str) -> Option<usize> {
        self.finished_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .iter()
            .rposition(|finished_key| finished_key == logical_key)
    }

    /// Forgets the reads seen so far.
    fn reset(&self) {
        self.max_in_flight.store(0, Ordering::SeqCst);
        self.read_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .clear();
    }

    fn max_in_flight(&self) -> usize {
        self.max_in_flight.load(Ordering::SeqCst)
    }

    fn read_logical_keys(&self) -> BTreeSet<String> {
        self.read_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .clone()
    }

    /// Records a per-key read of `physical_key` and waits its read delay.
    async fn enter_read(&self, physical_key: &str) -> Option<InFlightRead<'_>> {
        let logical_key = read_logical_key(physical_key)?;
        self.read_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .insert(logical_key.to_owned());
        let delay = self
            .read_delays
            .lock()
            .expect("gauge lock is not poisoned")
            .get(logical_key)
            .copied()
            .unwrap_or(PER_KEY_READ_DELAY);
        let in_flight = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_in_flight.fetch_max(in_flight, Ordering::SeqCst);
        let read = InFlightRead {
            gauge: self,
            logical_key: logical_key.to_owned(),
        };
        tokio::time::sleep(delay).await;
        Some(read)
    }
}

#[async_trait]
impl ObjectStore for ReadConcurrencyGauge {
    async fn put(
        &self,
        key: &str,
        body: Bytes,
        condition: WriteCondition,
    ) -> ObjectStoreResult<WriteOutcome> {
        self.inner.put(key, body, condition).await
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
        let _read = self.enter_read(key).await;
        self.inner.get(key).await
    }

    async fn get_range(
        &self,
        key: &str,
        range: ByteRange,
    ) -> ObjectStoreResult<Option<ObjectContent>> {
        let _read = self.enter_read(key).await;
        self.inner.get_range(key, range).await
    }

    async fn get_to_file(&self, key: &str, path: &Path) -> ObjectStoreResult<Option<u64>> {
        self.inner.get_to_file(key, path).await
    }

    async fn head(&self, key: &str) -> ObjectStoreResult<Option<ObjectMetadata>> {
        let _read = self.enter_read(key).await;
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
        let _read = self.enter_read(prefix).await;
        self.inner.list(prefix, start_after, max_keys).await
    }

    fn supports_replace_if_etag_matches_on_every_key(&self) -> bool {
        self.inner.supports_replace_if_etag_matches_on_every_key()
    }
}

/// A writer and a separate reader over one physical store; the reader has no generation hints.
struct ListingFixture {
    physical: CreateOnlyStore,
    gauge: Arc<ReadConcurrencyGauge>,
    reader: AliyunOssObjectStore,
    /// Visible logical keys in key order.
    visible_keys: Vec<String>,
    /// Logical keys with versions, visible or deleted, in key order.
    versioned_keys: Vec<String>,
}

fn versioned_store(
    inner: Arc<dyn ObjectStore>,
    discovery: VersionDiscovery,
) -> AliyunOssObjectStore {
    AliyunOssObjectStore::with_version_discovery(
        inner,
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
        discovery,
    )
}

async fn create(store: &dyn ObjectStore, key: &str) {
    let outcome = store
        .put(key, Bytes::from(key.to_owned()), WriteCondition::CreateOnly)
        .await
        .expect("create");
    assert!(matches!(outcome, WriteOutcome::Written { .. }));
}

/// Writes 43 Flow definition keys, deletes 10 of them, and adds two plain keys around them.
///
/// Physical version keys sort order-x before order; logical keys sort order first.
async fn write_listing_fixture(config: VersionedObjectStoreConfig) -> ListingFixture {
    let flow_types = (0..40)
        .map(|index| (format!("flow-{index:02}"), index % 4 == 1))
        .chain(["order", "order-x", "order0"].map(|flow_type| (flow_type.to_owned(), false)));
    write_flow_types(
        config,
        &["registry/a-plain", "registry/z-plain"],
        flow_types,
    )
    .await
}

/// Writes `plain_keys` and one Flow definition key per Flow type, deleting the flagged ones.
async fn write_flow_types(
    config: VersionedObjectStoreConfig,
    plain_keys: &[&str],
    flow_types: impl IntoIterator<Item = (String, bool)>,
) -> ListingFixture {
    let physical = CreateOnlyStore::new();
    let writer = versioned_store(physical.inner(), config.version_discovery);
    let mut visible_keys = BTreeSet::new();
    let mut versioned_keys = BTreeSet::new();
    for plain_key in plain_keys {
        create(&writer, plain_key).await;
        visible_keys.insert((*plain_key).to_owned());
    }
    for (flow_type, is_deleted) in flow_types {
        let key = flow_type_key(&flow_type);
        create(&writer, &key).await;
        versioned_keys.insert(key.clone());
        if is_deleted {
            writer.delete(&key).await.expect("delete");
        } else {
            visible_keys.insert(key);
        }
    }
    let gauge = ReadConcurrencyGauge::new(physical.inner());
    let reader = AliyunOssObjectStore::with_versioned_store_config(
        Arc::clone(&gauge) as Arc<dyn ObjectStore>,
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
        config,
    );
    ListingFixture {
        physical,
        gauge,
        reader,
        visible_keys: visible_keys.into_iter().collect(),
        versioned_keys: versioned_keys.into_iter().collect(),
    }
}

async fn assert_pages_match_sequential_listing(
    config: VersionedObjectStoreConfig,
    expected_max_in_flight: usize,
) {
    let fixture = write_listing_fixture(config).await;
    assert_eq!(fixture.visible_keys.len(), 35);
    let listing = fixture
        .reader
        .list(LISTED_PREFIX, None, 1000)
        .await
        .expect("list");
    let listed_keys: Vec<&str> = listing
        .objects
        .iter()
        .map(|object| object.key.as_str())
        .collect();
    assert_eq!(listed_keys, fixture.visible_keys);
    assert_eq!(listing.next_start_after, None);
    assert_eq!(fixture.gauge.max_in_flight(), expected_max_in_flight);
    for object in &listing.objects {
        let head = fixture
            .reader
            .head(&object.key)
            .await
            .expect("head")
            .expect("a listed key exists");
        assert_eq!(head.etag, object.etag, "{}", object.key);
        assert_eq!(head.size, object.size, "{}", object.key);
    }

    // 35 visible keys fill 5 pages exactly, so the last full page has no next page.
    let mut paged_keys = Vec::new();
    let mut start_after = None;
    let mut pages = 0;
    loop {
        let page = fixture
            .reader
            .list(LISTED_PREFIX, start_after.as_deref(), 7)
            .await
            .expect("list a page");
        pages += 1;
        assert_eq!(page.objects.len(), 7);
        let last_key = page.objects.last().map(|object| object.key.clone());
        paged_keys.extend(page.objects.into_iter().map(|object| object.key));
        match page.next_start_after {
            Some(next) => {
                assert_eq!(Some(&next), last_key.as_ref());
                start_after = Some(next);
            }
            None => break,
        }
    }
    assert_eq!(pages, 5);
    assert_eq!(paged_keys, fixture.visible_keys);
}

async fn assert_full_page_stops_reading(discovery: VersionDiscovery) {
    let fixture = write_listing_fixture(VersionedObjectStoreConfig::new(discovery)).await;
    fixture.gauge.reset();
    let page = fixture
        .reader
        .list(LISTED_PREFIX, None, 5)
        .await
        .expect("list");
    let page_keys: Vec<&str> = page
        .objects
        .iter()
        .map(|object| object.key.as_str())
        .collect();
    assert_eq!(page_keys, fixture.visible_keys[..5]);
    assert_eq!(
        page.next_start_after.as_ref(),
        Some(&fixture.visible_keys[4])
    );
    // A sequential listing reads every versioned key up to the sixth visible key.
    let sixth_visible_key = &fixture.visible_keys[5];
    let expected_reads: BTreeSet<String> = fixture
        .versioned_keys
        .iter()
        .filter(|key| *key <= sixth_visible_key)
        .cloned()
        .collect();
    assert_eq!(expected_reads.len(), 7);
    assert_eq!(fixture.gauge.read_logical_keys(), expected_reads);
}

async fn assert_error_ends_listing(discovery: VersionDiscovery) {
    let fixture = write_listing_fixture(VersionedObjectStoreConfig::new(discovery)).await;
    let failing_key = flow_type_key("flow-10");
    fixture.physical.faults.inject(
        ObjectStoreOperation::List,
        &format!("{failing_key}.v/"),
        0,
        1,
        FaultAction::FailBeforeEffect,
    );
    // A page that ends before the failing key never reads it.
    fixture
        .reader
        .list(LISTED_PREFIX, None, 5)
        .await
        .expect("the first page ends before the failing key");
    let error = fixture
        .reader
        .list(LISTED_PREFIX, None, 1000)
        .await
        .expect_err("the failing key ends the listing");
    assert_eq!(error.key, failing_key);
    assert_eq!(error.kind, ObjectStoreErrorKind::Transient);
    assert_eq!(error.operation, ObjectStoreOperation::List);
}

async fn assert_earliest_key_error_wins(discovery: VersionDiscovery) {
    let fixture = write_listing_fixture(VersionedObjectStoreConfig::new(discovery)).await;
    let earlier_key = flow_type_key("flow-02");
    let later_key = flow_type_key("flow-03");
    for failing_key in [&earlier_key, &later_key] {
        fixture.physical.faults.inject(
            ObjectStoreOperation::List,
            &format!("{failing_key}.v/"),
            0,
            1,
            FaultAction::FailBeforeEffect,
        );
    }
    // The earlier key fails long after the later key's failure has finished.
    fixture
        .gauge
        .set_read_delay(&earlier_key, Duration::from_secs(1));
    let error = fixture
        .reader
        .list(LISTED_PREFIX, None, 1000)
        .await
        .expect_err("both failing keys are read");
    let later_finish = fixture
        .gauge
        .last_finish_position(&later_key)
        .expect("the later key was read");
    let earlier_finish = fixture
        .gauge
        .last_finish_position(&earlier_key)
        .expect("the earlier key was read");
    assert!(later_finish < earlier_finish);
    assert_eq!(error.key, earlier_key);
    assert_eq!(error.kind, ObjectStoreErrorKind::Transient);
}

async fn assert_single_visible_key_before_hidden_keys_has_no_next_page(
    discovery: VersionDiscovery,
) {
    let flow_types = [
        ("alpha", false),
        ("beta", true),
        ("delta", true),
        ("gamma", true),
    ]
    .map(|(flow_type, is_deleted)| (flow_type.to_owned(), is_deleted));
    let fixture =
        write_flow_types(VersionedObjectStoreConfig::new(discovery), &[], flow_types).await;
    let page = fixture
        .reader
        .list(FLOW_TYPES_PREFIX, None, 1)
        .await
        .expect("list");
    let page_keys: Vec<&str> = page
        .objects
        .iter()
        .map(|object| object.key.as_str())
        .collect();
    assert_eq!(page_keys, [flow_type_key("alpha")]);
    assert_eq!(page.next_start_after, None);
    let versioned_keys: BTreeSet<String> = fixture.versioned_keys.into_iter().collect();
    assert_eq!(fixture.gauge.read_logical_keys(), versioned_keys);
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_pages_match_sequential_listing() {
    let config = VersionedObjectStoreConfig {
        version_discovery: VersionDiscovery::Listing,
        max_concurrent_version_reads: NonZeroU32::new(4).expect("positive limit"),
    };
    assert_pages_match_sequential_listing(config, 4).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_pages_match_sequential_listing() {
    let config = VersionedObjectStoreConfig::new(VersionDiscovery::HeadProbing);
    assert_pages_match_sequential_listing(config, DEFAULT_MAX_CONCURRENT_VERSION_READS).await;
}

#[tokio::test(start_paused = true)]
async fn read_limit_one_lists_sequentially() {
    for version_discovery in [VersionDiscovery::Listing, VersionDiscovery::HeadProbing] {
        let config = VersionedObjectStoreConfig {
            version_discovery,
            max_concurrent_version_reads: NonZeroU32::MIN,
        };
        assert_pages_match_sequential_listing(config, 1).await;
    }
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_full_page_stops_reading() {
    assert_full_page_stops_reading(VersionDiscovery::Listing).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_full_page_stops_reading() {
    assert_full_page_stops_reading(VersionDiscovery::HeadProbing).await;
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_error_ends_listing() {
    assert_error_ends_listing(VersionDiscovery::Listing).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_error_ends_listing() {
    assert_error_ends_listing(VersionDiscovery::HeadProbing).await;
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_earliest_key_error_wins() {
    assert_earliest_key_error_wins(VersionDiscovery::Listing).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_earliest_key_error_wins() {
    assert_earliest_key_error_wins(VersionDiscovery::HeadProbing).await;
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_single_visible_key_before_hidden_keys_has_no_next_page() {
    assert_single_visible_key_before_hidden_keys_has_no_next_page(VersionDiscovery::Listing).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_single_visible_key_before_hidden_keys_has_no_next_page() {
    assert_single_visible_key_before_hidden_keys_has_no_next_page(VersionDiscovery::HeadProbing)
        .await;
}
