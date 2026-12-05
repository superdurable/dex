// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Flow definition uploads, reads, and listings over `AliyunOssObjectStore`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::time::Duration;

use dexzd_api::{FlowDefinitions, FlowDefinitionsConfig};
use dexzd_clock::WallClock;
use dexzd_keyspace::TenantId;
use dexzd_object_store::{
    AliyunOssObjectStore, FaultAction, FaultInjector, InMemoryObjectStore,
    InMemoryObjectStoreOptions, ObjectStore, ObjectStoreOperation, VersionDiscovery,
};
use dexzd_protocol::dex::{
    FlowDefinition, FlowDefinitionUpload, FlowDefinitionUploadOutcome, GetFlowDefinitionsRequest,
    ListFlowDefinitionsRequest, UploadFlowDefinitionsRequest,
};

const TYPES_PREFIX: &str = "registry/flow-definitions/0/types/";
const SUPERSEDED_AGE_BEFORE_RECLAMATION: Duration = Duration::from_secs(60);

/// The physical store's clock, which tests move forward to make versions reclaimable.
struct StoreClock(AtomicI64);

impl StoreClock {
    fn advance(&self, duration: Duration) {
        let micros = i64::try_from(duration.as_micros()).expect("the advance fits in i64");
        self.0.fetch_add(micros, Ordering::SeqCst);
    }
}

impl WallClock for StoreClock {
    fn now_unix_micros(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

struct FixedWallClock;

impl WallClock for FixedWallClock {
    fn now_unix_micros(&self) -> i64 {
        1_800_000_000_000_000
    }
}

/// Delays every physical call a few pseudo-random milliseconds, so racing uploads interleave.
struct InterleavingDelays(AtomicU64);

impl FaultInjector for InterleavingDelays {
    fn action(&self, _operation: ObjectStoreOperation, _key: &str) -> FaultAction {
        let call = self.0.fetch_add(1, Ordering::SeqCst);
        FaultAction::Delay(Duration::from_millis(call.wrapping_mul(2_654_435_761) % 17))
    }
}

fn physical_store(injector: Option<Arc<dyn FaultInjector>>) -> Arc<InMemoryObjectStore> {
    Arc::new(InMemoryObjectStore::with_options(
        InMemoryObjectStoreOptions {
            injector,
            clock: None,
            rejects_replace_if_etag_matches: true,
        },
    ))
}

fn flow_definitions(physical: &Arc<InMemoryObjectStore>) -> FlowDefinitions {
    flow_definitions_over(versioned_store(physical, VersionDiscovery::Listing))
}

fn versioned_store(
    physical: &Arc<InMemoryObjectStore>,
    version_discovery: VersionDiscovery,
) -> Arc<dyn ObjectStore> {
    Arc::new(AliyunOssObjectStore::with_version_discovery(
        Arc::clone(physical) as Arc<dyn ObjectStore>,
        SUPERSEDED_AGE_BEFORE_RECLAMATION,
        dexzd_metrics::NodeMetrics::unregistered(),
        version_discovery,
    ))
}

fn flow_definitions_over(adapter: Arc<dyn ObjectStore>) -> FlowDefinitions {
    FlowDefinitions::new(
        adapter,
        Arc::new(FixedWallClock),
        &FlowDefinitionsConfig::default(),
    )
}

fn document(flow_type: &str, revision: u32) -> Vec<u8> {
    format!(r#"{{"schemaVersion":"2.0","flow":{{"name":"{flow_type}"}},"revision":{revision}}}"#)
        .into_bytes()
}

fn upload(flow_type: &str, revision: u32, generated_at_seconds: i64) -> FlowDefinitionUpload {
    FlowDefinitionUpload {
        flow_type: flow_type.to_owned(),
        content: document(flow_type, revision),
        generated_at: Some(prost_types::Timestamp {
            seconds: generated_at_seconds,
            nanos: 0,
        }),
    }
}

fn request(definitions: Vec<FlowDefinitionUpload>, force: bool) -> UploadFlowDefinitionsRequest {
    UploadFlowDefinitionsRequest {
        definitions,
        uploader: "rust-test/1.0".to_owned(),
        force,
    }
}

async fn upload_outcome(
    definitions: &FlowDefinitions,
    upload: FlowDefinitionUpload,
    force: bool,
) -> FlowDefinitionUploadOutcome {
    definitions
        .upload_flow_definitions(TenantId::DEFAULT, request(vec![upload], force))
        .await
        .expect("the upload succeeds")
        .results[0]
        .outcome()
}

async fn stored_content(definitions: &FlowDefinitions, flow_type: &str) -> Vec<u8> {
    definitions
        .get_flow_definitions(
            TenantId::DEFAULT,
            GetFlowDefinitionsRequest {
                flow_types: vec![flow_type.to_owned()],
            },
        )
        .await
        .expect("the Get succeeds")
        .definitions[0]
        .content
        .clone()
}

async fn listed_flow_types(definitions: &FlowDefinitions, page_size: i32) -> Vec<String> {
    let mut listed = Vec::new();
    let mut next_page_token = String::new();
    loop {
        let page = definitions
            .list_flow_definitions(
                TenantId::DEFAULT,
                ListFlowDefinitionsRequest {
                    page_size,
                    next_page_token,
                },
            )
            .await
            .expect("the listing succeeds");
        listed.extend(page.flow_types);
        if page.next_page_token.is_empty() {
            return listed;
        }
        next_page_token = page.next_page_token;
    }
}

#[tokio::test]
async fn uploads_replace_definitions_whose_flow_types_contain_dots() {
    let physical = physical_store(None);
    let definitions = flow_definitions(&physical);
    for flow_type in ["Order_Flow-v1.2", "ends.v", "v", "a/b"] {
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 1, 100), false).await,
            FlowDefinitionUploadOutcome::Created
        );
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 1, 50), false).await,
            FlowDefinitionUploadOutcome::Unchanged
        );
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 2, 99), false).await,
            FlowDefinitionUploadOutcome::KeptExisting
        );
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 2, 101), false).await,
            FlowDefinitionUploadOutcome::Replaced
        );
        assert_eq!(
            stored_content(&definitions, flow_type).await,
            document(flow_type, 2)
        );
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 3, 10), true).await,
            FlowDefinitionUploadOutcome::Replaced
        );
        assert_eq!(
            stored_content(&definitions, flow_type).await,
            document(flow_type, 3)
        );
    }
    let physical_listing = physical
        .list(&format!("{TYPES_PREFIX}Order_Flow-v1.2.v/"), None, 10)
        .await
        .expect("the physical listing succeeds");
    assert_eq!(physical_listing.objects.len(), 3, "each write is a version");
    let mut listed = listed_flow_types(&definitions, 3).await;
    listed.sort();
    assert_eq!(listed, ["Order_Flow-v1.2", "a/b", "ends.v", "v"]);
}

#[tokio::test]
async fn listed_and_read_revisions_name_the_newest_version() {
    let physical = physical_store(None);
    let definitions = flow_definitions(&physical);
    for flow_type in ["Alpha", "Beta.v"] {
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 1, 100), false).await,
            FlowDefinitionUploadOutcome::Created
        );
    }
    let first = listed_revisions(&definitions, 1).await;
    assert_eq!(
        first.keys().map(String::as_str).collect::<Vec<_>>(),
        ["Alpha", "Beta.v"]
    );
    assert_eq!(read_revision(&definitions, "Alpha").await, first["Alpha"]);
    assert_eq!(listed_revisions(&definitions, 1000).await, first);

    for (unwritten, force, outcome) in [
        (
            upload("Alpha", 1, 200),
            true,
            FlowDefinitionUploadOutcome::Unchanged,
        ),
        (
            upload("Alpha", 2, 50),
            false,
            FlowDefinitionUploadOutcome::KeptExisting,
        ),
    ] {
        assert_eq!(
            upload_outcome(&definitions, unwritten, force).await,
            outcome
        );
    }
    assert_eq!(listed_revisions(&definitions, 1).await, first);

    let mut previous = first;
    for (replacement, force) in [
        (upload("Alpha", 2, 101), false),
        (upload("Alpha", 1, 10), true),
    ] {
        assert_eq!(
            upload_outcome(&definitions, replacement, force).await,
            FlowDefinitionUploadOutcome::Replaced
        );
        let current = listed_revisions(&definitions, 1).await;
        assert_ne!(current["Alpha"], previous["Alpha"]);
        assert_eq!(current["Beta.v"], previous["Beta.v"]);
        assert_eq!(read_revision(&definitions, "Alpha").await, current["Alpha"]);
        previous = current;
    }

    let adapter = versioned_store(&physical, VersionDiscovery::Listing);
    adapter
        .delete(&format!("{TYPES_PREFIX}Alpha"))
        .await
        .expect("the delete writes a tombstone");
    assert!(
        !listed_revisions(&definitions, 1)
            .await
            .contains_key("Alpha")
    );
    assert!(read_definitions(&definitions, "Alpha").await.is_empty());
    assert_eq!(
        upload_outcome(&definitions, upload("Alpha", 1, 100), false).await,
        FlowDefinitionUploadOutcome::Created
    );
    let recreated = listed_revisions(&definitions, 1).await;
    assert_ne!(recreated["Alpha"], previous["Alpha"]);
    assert_eq!(
        read_revision(&definitions, "Alpha").await,
        recreated["Alpha"]
    );

    let restarted = flow_definitions_over(adapter);
    assert_eq!(listed_revisions(&restarted, 1000).await, recreated);
    assert_eq!(
        read_revision(&restarted, "Beta.v").await,
        recreated["Beta.v"]
    );
}

#[tokio::test]
async fn head_probing_lists_the_newest_revision_of_a_key_that_a_stale_listing_shows() {
    let physical = Arc::new(InMemoryObjectStore::with_options_and_stale_listings(
        InMemoryObjectStoreOptions {
            injector: None,
            clock: None,
            rejects_replace_if_etag_matches: true,
        },
        Duration::MAX,
    ));
    let definitions =
        flow_definitions_over(versioned_store(&physical, VersionDiscovery::HeadProbing));
    assert_eq!(
        upload_outcome(&definitions, upload("Alpha", 1, 100), false).await,
        FlowDefinitionUploadOutcome::Created
    );
    let first = listed_revisions(&definitions, 1000).await;
    assert_eq!(
        first.keys().map(String::as_str).collect::<Vec<_>>(),
        ["Alpha"]
    );
    assert_eq!(read_revision(&definitions, "Alpha").await, first["Alpha"]);

    assert_eq!(
        upload_outcome(&definitions, upload("Alpha", 2, 101), false).await,
        FlowDefinitionUploadOutcome::Replaced
    );
    assert_eq!(
        upload_outcome(&definitions, upload("Beta", 1, 100), false).await,
        FlowDefinitionUploadOutcome::Created
    );
    // The repeated listing still names only the first version of Alpha and misses Beta.
    let stale = listed_revisions(&definitions, 1000).await;
    assert_eq!(
        stale.keys().map(String::as_str).collect::<Vec<_>>(),
        ["Alpha"]
    );
    assert_ne!(stale["Alpha"], first["Alpha"]);
    assert_eq!(read_revision(&definitions, "Alpha").await, stale["Alpha"]);
    let beta_revision = read_revision(&definitions, "Beta").await;
    assert!(!beta_revision.is_empty());

    physical.expire_stale_listings();
    let converged = listed_revisions(&definitions, 1).await;
    assert_eq!(converged["Alpha"], stale["Alpha"]);
    assert_eq!(converged["Beta"], beta_revision);

    let restarted =
        flow_definitions_over(versioned_store(&physical, VersionDiscovery::HeadProbing));
    assert_eq!(listed_revisions(&restarted, 1000).await, converged);
}

#[tokio::test(start_paused = true)]
async fn a_definition_recreated_after_reclamation_gets_a_revision_it_never_had() {
    let store_clock = Arc::new(StoreClock(AtomicI64::new(1_800_000_000_000_000)));
    let physical = Arc::new(InMemoryObjectStore::with_options(
        InMemoryObjectStoreOptions {
            injector: None,
            clock: Some(Arc::clone(&store_clock) as Arc<dyn WallClock>),
            rejects_replace_if_etag_matches: true,
        },
    ));
    let adapter = versioned_store(&physical, VersionDiscovery::Listing);
    let definitions = flow_definitions_over(Arc::clone(&adapter));
    let mut historical_revisions = BTreeSet::new();
    for (written, force, outcome) in [
        (
            upload("Alpha", 1, 100),
            false,
            FlowDefinitionUploadOutcome::Created,
        ),
        (
            upload("Alpha", 2, 101),
            false,
            FlowDefinitionUploadOutcome::Replaced,
        ),
        (
            upload("Alpha", 1, 10),
            true,
            FlowDefinitionUploadOutcome::Replaced,
        ),
    ] {
        store_clock.advance(SUPERSEDED_AGE_BEFORE_RECLAMATION + Duration::from_secs(1));
        assert_eq!(upload_outcome(&definitions, written, force).await, outcome);
        assert!(historical_revisions.insert(read_revision(&definitions, "Alpha").await));
    }

    store_clock.advance(SUPERSEDED_AGE_BEFORE_RECLAMATION + Duration::from_secs(1));
    adapter
        .delete(&format!("{TYPES_PREFIX}Alpha"))
        .await
        .expect("the delete writes a tombstone");
    // The tombstone is generation 4, so reclamation deletes generations 1 and 2.
    let reclaimed_keys =
        [1, 2].map(|generation| format!("{TYPES_PREFIX}Alpha.v/{:020}", u64::MAX - generation));
    for _ in 0..1000 {
        let mut remaining = 0;
        for key in &reclaimed_keys {
            if physical.head(key).await.expect("head").is_some() {
                remaining += 1;
            }
        }
        if remaining == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for key in &reclaimed_keys {
        assert!(
            physical.head(key).await.expect("head").is_none(),
            "{key} is reclaimed"
        );
    }
    assert!(read_definitions(&definitions, "Alpha").await.is_empty());

    assert_eq!(
        upload_outcome(&definitions, upload("Alpha", 3, 200), false).await,
        FlowDefinitionUploadOutcome::Created
    );
    let recreated = listed_revisions(&definitions, 1000).await["Alpha"].clone();
    assert!(
        !historical_revisions.contains(&recreated),
        "{recreated} is new"
    );
    let reopened = flow_definitions_over(versioned_store(&physical, VersionDiscovery::Listing));
    let reread = read_definitions(&reopened, "Alpha").await;
    assert_eq!(reread[0].content, document("Alpha", 3));
    assert_eq!(reread[0].info.as_ref().expect("info").revision, recreated);
}

/// Lists every Flow type, checking that `revisions` follows `flow_types` and nothing repeats.
async fn listed_revisions(
    definitions: &FlowDefinitions,
    page_size: i32,
) -> BTreeMap<String, String> {
    let mut revisions = BTreeMap::new();
    let mut next_page_token = String::new();
    loop {
        let page = definitions
            .list_flow_definitions(
                TenantId::DEFAULT,
                ListFlowDefinitionsRequest {
                    page_size,
                    next_page_token,
                },
            )
            .await
            .expect("the listing succeeds");
        assert_eq!(page.revisions.len(), page.flow_types.len());
        for (flow_type, listed) in page.flow_types.iter().zip(page.revisions) {
            assert_eq!(&listed.flow_type, flow_type);
            assert!(!listed.revision.is_empty(), "{flow_type} has a revision");
            assert!(
                revisions
                    .insert(listed.flow_type, listed.revision)
                    .is_none(),
                "{flow_type} is listed once"
            );
        }
        if page.next_page_token.is_empty() {
            return revisions;
        }
        next_page_token = page.next_page_token;
    }
}

async fn read_revision(definitions: &FlowDefinitions, flow_type: &str) -> String {
    read_definitions(definitions, flow_type).await[0]
        .info
        .as_ref()
        .expect("a stored definition has info")
        .revision
        .clone()
}

async fn read_definitions(definitions: &FlowDefinitions, flow_type: &str) -> Vec<FlowDefinition> {
    definitions
        .get_flow_definitions(
            TenantId::DEFAULT,
            GetFlowDefinitionsRequest {
                flow_types: vec![flow_type.to_owned()],
            },
        )
        .await
        .expect("the Get succeeds")
        .definitions
}

#[tokio::test]
async fn many_definitions_list_across_pages() {
    let physical = physical_store(None);
    let definitions = flow_definitions(&physical);
    let mut expected = Vec::new();
    for batch in 0..6 {
        let uploads: Vec<FlowDefinitionUpload> = (0..40)
            .map(|index| {
                let flow_type = format!("Flow.{batch}.{index}");
                expected.push(flow_type.clone());
                upload(&flow_type, 1, 1)
            })
            .collect();
        definitions
            .upload_flow_definitions(TenantId::DEFAULT, request(uploads, false))
            .await
            .expect("the upload succeeds");
    }
    expected.sort();
    let mut listed = listed_flow_types(&definitions, 17).await;
    listed.sort();
    assert_eq!(listed, expected);
}

#[tokio::test(start_paused = true)]
async fn racing_uploads_keep_the_newest_document() {
    let physical = physical_store(Some(Arc::new(InterleavingDelays(AtomicU64::new(0)))));
    let definitions = Arc::new(flow_definitions(&physical));
    let mut uploads = Vec::new();
    for revision in 1..=6 {
        let definitions = Arc::clone(&definitions);
        let racing_upload = tokio::spawn(async move {
            definitions
                .upload_flow_definitions(
                    TenantId::DEFAULT,
                    request(
                        vec![upload("Race.Flow", revision, i64::from(revision))],
                        false,
                    ),
                )
                .await
        });
        uploads.push(racing_upload);
    }
    for racing_upload in uploads {
        racing_upload
            .await
            .expect("the upload task finishes")
            .expect("the upload succeeds");
    }
    assert_eq!(
        stored_content(&definitions, "Race.Flow").await,
        document("Race.Flow", 6)
    );
}

#[tokio::test]
async fn percent_encoded_flow_types_never_alias_a_version_prefix() {
    let physical = physical_store(None);
    let definitions = flow_definitions(&physical);
    let flow_types = ["a.v/b", "a%2Fb", ".", "..", "中文.v/类型", "name%252F"];
    for flow_type in flow_types {
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 1, 100), false).await,
            FlowDefinitionUploadOutcome::Created
        );
        assert_eq!(
            upload_outcome(&definitions, upload(flow_type, 2, 101), false).await,
            FlowDefinitionUploadOutcome::Replaced
        );
        assert_eq!(
            stored_content(&definitions, flow_type).await,
            document(flow_type, 2)
        );
    }
    let mut listed = listed_flow_types(&definitions, 1).await;
    listed.sort();
    let mut expected = flow_types.map(str::to_owned).to_vec();
    expected.sort();
    assert_eq!(listed, expected);
}
