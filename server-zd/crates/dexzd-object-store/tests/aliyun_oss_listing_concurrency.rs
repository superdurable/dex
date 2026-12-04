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

use std::collections::BTreeSet;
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
    WriteCondition, WriteOutcome,
};

use create_only_store::{CreateOnlyStore, TEST_MINIMUM_SUPERSEDED_AGE};

/// The listing's bound on newest-version reads in flight.
const MAX_CONCURRENT_NEWEST_VERSION_READS: usize = 16;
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
}

/// Leaves the in-flight count when the read finishes or is cancelled.
struct InFlightRead<'gauge> {
    in_flight: &'gauge AtomicUsize,
}

impl Drop for InFlightRead<'_> {
    fn drop(&mut self) {
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}

impl ReadConcurrencyGauge {
    fn new(inner: Arc<dyn ObjectStore>) -> Arc<Self> {
        Arc::new(Self {
            inner,
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            read_logical_keys: Mutex::new(BTreeSet::new()),
        })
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

    /// Records a per-key read of `physical_key` and waits [`PER_KEY_READ_DELAY`].
    async fn enter_read(&self, physical_key: &str) -> Option<InFlightRead<'_>> {
        let logical_key = read_logical_key(physical_key)?;
        self.read_logical_keys
            .lock()
            .expect("gauge lock is not poisoned")
            .insert(logical_key.to_owned());
        let in_flight = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        self.max_in_flight.fetch_max(in_flight, Ordering::SeqCst);
        let read = InFlightRead {
            in_flight: &self.in_flight,
        };
        tokio::time::sleep(PER_KEY_READ_DELAY).await;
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
/// `order`, `order-x`, and `order0` pin key order: `order-x.v/` sorts before `order.v/`.
async fn write_listing_fixture(discovery: VersionDiscovery) -> ListingFixture {
    let physical = CreateOnlyStore::new();
    let writer = versioned_store(physical.inner(), discovery);
    let mut visible_keys = BTreeSet::new();
    let mut versioned_keys = BTreeSet::new();
    for plain_key in ["registry/a-plain", "registry/z-plain"] {
        create(&writer, plain_key).await;
        visible_keys.insert(plain_key.to_owned());
    }
    let flow_types = (0..40)
        .map(|index| (format!("flow-{index:02}"), index % 4 == 1))
        .chain(["order", "order-x", "order0"].map(|flow_type| (flow_type.to_owned(), false)));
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
    let reader = versioned_store(Arc::clone(&gauge) as Arc<dyn ObjectStore>, discovery);
    ListingFixture {
        physical,
        gauge,
        reader,
        visible_keys: visible_keys.into_iter().collect(),
        versioned_keys: versioned_keys.into_iter().collect(),
    }
}

async fn assert_pages_match_sequential_listing(discovery: VersionDiscovery) {
    let fixture = write_listing_fixture(discovery).await;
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
    let max_in_flight = fixture.gauge.max_in_flight();
    assert!(
        (2..=MAX_CONCURRENT_NEWEST_VERSION_READS).contains(&max_in_flight),
        "{max_in_flight} reads were in flight"
    );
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
    // The reader pages on versions it listed before, and a new reader pages on fresh reads.
    assert_pages(&fixture.reader, &fixture.visible_keys).await;
    let fresh_reader = versioned_store(
        Arc::clone(&fixture.gauge) as Arc<dyn ObjectStore>,
        discovery,
    );
    assert_pages(&fresh_reader, &fixture.visible_keys).await;
}

/// Pages through the listing 7 keys at a time and checks it against `visible_keys`.
async fn assert_pages(reader: &AliyunOssObjectStore, visible_keys: &[String]) {
    // 35 visible keys fill 5 pages exactly, so the last full page has no next page.
    let mut paged_keys = Vec::new();
    let mut start_after = None;
    let mut pages = 0;
    loop {
        let page = reader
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
    assert_eq!(paged_keys, visible_keys);
}

async fn assert_full_page_stops_reading(discovery: VersionDiscovery) {
    let fixture = write_listing_fixture(discovery).await;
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
    let fixture = write_listing_fixture(discovery).await;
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

#[tokio::test(start_paused = true)]
async fn listing_discovery_pages_match_sequential_listing() {
    assert_pages_match_sequential_listing(VersionDiscovery::Listing).await;
}

#[tokio::test(start_paused = true)]
async fn head_probing_pages_match_sequential_listing() {
    assert_pages_match_sequential_listing(VersionDiscovery::HeadProbing).await;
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
