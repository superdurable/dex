// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! The inner requests of `AliyunOssObjectStore`: listing version discovery stays as it was, and
//! repeated listings reuse the versions that an unchanged listing shows.

#[expect(
    dead_code,
    reason = "these tests use only part of the shared create-only store"
)]
#[path = "aliyun_oss/create_only_store.rs"]
mod create_only_store;

use std::time::Duration;

use bytes::Bytes;
use dexzd_metrics::NodeMetrics;
use dexzd_object_store::{
    AliyunOssObjectStore, MANIFEST_OBJECT_KEY, ObjectListing, ObjectStore, ObjectStoreOperation,
    STARTUP_PROBE_OBJECT_KEY_PREFIX, VersionDiscovery, WriteCondition, WriteOutcome,
    startup_self_check,
};

use create_only_store::{CreateOnlyStore, TEST_MINIMUM_SUPERSEDED_AGE};

const FLOW_TYPES_PREFIX: &str = "registry/flow-definitions/tenant-a/types/";
const FLOW_TYPES: [&str; 4] = ["flow-a", "flow-b", "flow-c", "flow-d"];

/// LIST, GET, HEAD, PUT, and DELETE requests of two HEAD-probing listings of four Flow types, one
/// deleted, measured before listings reused versions.
const HEAD_PROBING_REPEATED_LISTING_REQUESTS: [u64; 5] = [2, 8, 12, 0, 0];

const OPERATIONS: [ObjectStoreOperation; 5] = [
    ObjectStoreOperation::List,
    ObjectStoreOperation::Get,
    ObjectStoreOperation::Head,
    ObjectStoreOperation::Put,
    ObjectStoreOperation::Delete,
];

/// LIST, GET, HEAD, PUT, and DELETE requests of the workload below, measured on the code before
/// version discovery was configurable.
const LISTING_DISCOVERY_REQUESTS: [u64; 5] = [36, 18, 0, 9, 5];

fn written_etag(outcome: WriteOutcome) -> String {
    match outcome {
        WriteOutcome::Written { etag } => etag,
        WriteOutcome::PreconditionFailed => panic!("the write must succeed"),
    }
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_sends_the_same_inner_requests() {
    let physical = CreateOnlyStore::new();
    let store = AliyunOssObjectStore::new(
        physical.inner(),
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
    );
    assert!(store.get(MANIFEST_OBJECT_KEY).await.expect("get").is_none());
    let mut etag = written_etag(
        store
            .put(
                MANIFEST_OBJECT_KEY,
                Bytes::from_static(b"first"),
                WriteCondition::CreateOnly,
            )
            .await
            .expect("create"),
    );
    for round in 0..4 {
        // Spacing replacements past the age lets reclamation delete superseded versions.
        tokio::time::sleep(TEST_MINIMUM_SUPERSEDED_AGE + Duration::from_secs(1)).await;
        assert!(
            store
                .head(MANIFEST_OBJECT_KEY)
                .await
                .expect("head")
                .is_some()
        );
        etag = written_etag(
            store
                .put(
                    MANIFEST_OBJECT_KEY,
                    Bytes::from(format!("round {round}")),
                    WriteCondition::ReplaceIfEtagMatches { etag },
                )
                .await
                .expect("replace"),
        );
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    assert_eq!(
        store
            .put(
                MANIFEST_OBJECT_KEY,
                Bytes::from_static(b"duplicate"),
                WriteCondition::CreateOnly,
            )
            .await
            .expect("duplicate create"),
        WriteOutcome::PreconditionFailed
    );
    store
        .get(MANIFEST_OBJECT_KEY)
        .await
        .expect("get")
        .expect("the key exists");
    store.list("manifest", None, 10).await.expect("list");
    store.delete(MANIFEST_OBJECT_KEY).await.expect("delete");
    startup_self_check(&store)
        .await
        .expect("the startup self check passes");
    store
        .remove_stale_startup_probes()
        .await
        .expect("the probe sweep runs");
    tokio::time::sleep(Duration::from_secs(1)).await;
    let requests = OPERATIONS.map(|operation| physical.store.call_count(operation, ""));
    assert_eq!(requests, LISTING_DISCOVERY_REQUESTS);
}

fn flow_type_key(flow_type: &str) -> String {
    format!("{FLOW_TYPES_PREFIX}{flow_type}")
}

/// Returns the requests under `prefix` so far, in the order of [`OPERATIONS`].
fn requests_under(physical: &CreateOnlyStore, prefix: &str) -> [u64; 5] {
    OPERATIONS.map(|operation| physical.store.call_count(operation, prefix))
}

/// Returns the requests under `prefix` that `listing` sends, and its result.
async fn list_counting_requests(
    physical: &CreateOnlyStore,
    store: &AliyunOssObjectStore,
    prefix: &str,
) -> ([u64; 5], ObjectListing) {
    let before = requests_under(physical, prefix);
    let listing = store.list(prefix, None, 100).await.expect("list");
    let after = requests_under(physical, prefix);
    let mut sent = [0; 5];
    for (index, count) in sent.iter_mut().enumerate() {
        *count = after[index] - before[index];
    }
    (sent, listing)
}

fn listed_keys(listing: &ObjectListing) -> Vec<String> {
    listing
        .objects
        .iter()
        .map(|object| object.key.clone())
        .collect()
}

/// Creates the four Flow types, deletes `flow-d`, and waits until reclamation is idle.
async fn write_flow_types(store: &AliyunOssObjectStore) -> Vec<String> {
    for flow_type in FLOW_TYPES {
        written_etag(
            store
                .put(
                    &flow_type_key(flow_type),
                    Bytes::from_static(b"definition"),
                    WriteCondition::CreateOnly,
                )
                .await
                .expect("create"),
        );
    }
    store
        .delete(&flow_type_key("flow-d"))
        .await
        .expect("delete");
    tokio::time::sleep(Duration::from_secs(1)).await;
    ["flow-a", "flow-b", "flow-c"].map(flow_type_key).to_vec()
}

#[tokio::test(start_paused = true)]
async fn head_probing_repeated_listings_send_the_same_inner_requests() {
    let physical = CreateOnlyStore::new();
    let store = AliyunOssObjectStore::with_version_discovery(
        physical.inner(),
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
        VersionDiscovery::HeadProbing,
    );
    let visible_keys = write_flow_types(&store).await;
    let (first_requests, first) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    let (second_requests, second) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    assert_eq!(listed_keys(&first), visible_keys);
    assert_eq!(first, second);
    let mut requests = first_requests;
    for (index, count) in requests.iter_mut().enumerate() {
        *count += second_requests[index];
    }
    assert_eq!(requests, HEAD_PROBING_REPEATED_LISTING_REQUESTS);
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_repeats_an_unchanged_listing_with_only_the_physical_listing() {
    let physical = CreateOnlyStore::new();
    let store = AliyunOssObjectStore::new(
        physical.inner(),
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
    );
    let visible_keys = write_flow_types(&store).await;
    // The first listing reads each of the four keys: a one-key listing and a header range read.
    let (first_requests, first) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    assert_eq!(first_requests, [5, 4, 0, 0, 0]);
    assert_eq!(listed_keys(&first), visible_keys);
    let (second_requests, second) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    assert_eq!(second_requests, [1, 0, 0, 0, 0]);
    assert_eq!(second, first);
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_rereads_replaced_and_deleted_keys() {
    let physical = CreateOnlyStore::new();
    let store = AliyunOssObjectStore::new(
        physical.inner(),
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
    );
    write_flow_types(&store).await;
    let (_, first) = list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    let flow_a = flow_type_key("flow-a");
    let old_etag = first.objects[0].etag.clone();
    let new_etag = written_etag(
        store
            .put(
                &flow_a,
                Bytes::from_static(b"replaced definition"),
                WriteCondition::ReplaceIfEtagMatches { etag: old_etag },
            )
            .await
            .expect("replace"),
    );
    store
        .delete(&flow_type_key("flow-b"))
        .await
        .expect("delete");
    tokio::time::sleep(Duration::from_secs(1)).await;
    let (changed_requests, changed) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    assert_eq!(changed_requests, [3, 2, 0, 0, 0]);
    assert_eq!(listed_keys(&changed), [flow_a, flow_type_key("flow-c")]);
    assert_eq!(changed.objects[0].etag, new_etag);
    assert_eq!(changed.objects[0].size, b"replaced definition".len() as u64);
    let (unchanged_requests, unchanged) =
        list_counting_requests(&physical, &store, FLOW_TYPES_PREFIX).await;
    assert_eq!(unchanged_requests, [1, 0, 0, 0, 0]);
    assert_eq!(unchanged, changed);
}

#[tokio::test(start_paused = true)]
async fn listing_discovery_rereads_a_version_recreated_at_the_same_generation() {
    let physical = CreateOnlyStore::new();
    let store = AliyunOssObjectStore::new(
        physical.inner(),
        TEST_MINIMUM_SUPERSEDED_AGE,
        NodeMetrics::unregistered(),
    );
    let probe_key = format!("{STARTUP_PROBE_OBJECT_KEY_PREFIX}listing-reuse");
    let create_probe = || async {
        written_etag(
            store
                .put(
                    &probe_key,
                    Bytes::from_static(b"probe"),
                    WriteCondition::CreateOnly,
                )
                .await
                .expect("create"),
        )
    };
    let first_etag = create_probe().await;
    let (_, first) =
        list_counting_requests(&physical, &store, STARTUP_PROBE_OBJECT_KEY_PREFIX).await;
    assert_eq!(first.objects[0].etag, first_etag);
    // Deleting a probe key removes every version, so the next create is generation 1 again.
    store.delete(&probe_key).await.expect("delete");
    let second_etag = create_probe().await;
    assert_ne!(second_etag, first_etag);
    assert_eq!(physical.generations(&probe_key).await, [1]);
    let (recreated_requests, recreated) =
        list_counting_requests(&physical, &store, STARTUP_PROBE_OBJECT_KEY_PREFIX).await;
    assert_eq!(recreated_requests, [2, 1, 0, 0, 0]);
    assert_eq!(recreated.objects[0].key, probe_key);
    assert_eq!(recreated.objects[0].etag, second_etag);
}
