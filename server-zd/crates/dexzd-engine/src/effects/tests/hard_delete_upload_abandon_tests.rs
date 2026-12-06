// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Cleanup of a hard-delete upload batch whose put fails part way.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dexzd_clock::SystemWallClock;
use dexzd_keyspace::{FlowHash, PartitionHasher, RunId, TenantId};
use dexzd_object_store::{
    FaultAction, FaultInjector, InMemoryObjectStore, ObjectStore, ObjectStoreOperation,
    WriteCondition,
};
use dexzd_protocol::dex::{AttributeWrite, Value};
use dexzd_protocol::dexzd::v1::PendingHardDeleteUpload;
use dexzd_storage::LocalReadView;
use uuid::Uuid;

use super::{DurableState, EffectHarness, settings, start_request, string_value};
use crate::effects::hard_delete_objects::remove_one_record_per_key;
use crate::effects::{
    EffectError, EffectsConfig, HardDeleteObjectOwner, HardDeleteObjects, HardDeletePrefixListing,
    HardDeleteUploadLedger, NodeMetaUploadLedger, decode_hard_delete_value,
    encode_hard_delete_value,
};
use crate::engine_id_source::{EngineIdSource, SystemEngineIdSource};

/// Returns scripted hard-delete object IDs, as an ID source that repeats an ID would.
struct ScriptedObjectIdSource {
    object_ids: Mutex<VecDeque<Uuid>>,
}

impl ScriptedObjectIdSource {
    fn new(object_ids: &[Uuid]) -> Self {
        Self {
            object_ids: Mutex::new(object_ids.iter().copied().collect()),
        }
    }
}

impl EngineIdSource for ScriptedObjectIdSource {
    fn command_id(&self) -> Uuid {
        SystemEngineIdSource.command_id()
    }

    fn writer_process_id(&self) -> String {
        SystemEngineIdSource.writer_process_id()
    }

    fn lineage_id(&self) -> Uuid {
        SystemEngineIdSource.lineage_id()
    }

    fn run_id(&self) -> Uuid {
        SystemEngineIdSource.run_id()
    }

    fn channel_message_id(&self) -> Uuid {
        SystemEngineIdSource.channel_message_id()
    }

    fn hard_delete_object_id(&self) -> Uuid {
        self.object_ids
            .lock()
            .expect("lock")
            .pop_front()
            .expect("the test scripts every object ID")
    }

    fn dispatch_task_id(&self) -> Uuid {
        SystemEngineIdSource.dispatch_task_id()
    }

    fn time_travel_staging_id(&self) -> Uuid {
        SystemEngineIdSource.time_travel_staging_id()
    }

    fn store_lineage_id(&self) -> Uuid {
        SystemEngineIdSource.store_lineage_id()
    }

    fn lease_holder_process_id(&self) -> String {
        SystemEngineIdSource.lease_holder_process_id()
    }
}

#[derive(Default)]
struct InMemoryUploadLedger {
    uploads: Mutex<Vec<PendingHardDeleteUpload>>,
}

impl InMemoryUploadLedger {
    fn recorded_keys(&self) -> Vec<String> {
        let uploads = self.uploads.lock().expect("lock");
        uploads
            .iter()
            .map(|upload| upload.object_key.clone())
            .collect()
    }
}

impl HardDeleteUploadLedger for InMemoryUploadLedger {
    fn record_pending_uploads(
        &self,
        uploads: &[PendingHardDeleteUpload],
    ) -> Result<(), EffectError> {
        self.uploads
            .lock()
            .expect("lock")
            .extend_from_slice(uploads);
        Ok(())
    }

    fn clear_pending_uploads(&self, object_keys: &[String]) -> Result<(), EffectError> {
        remove_one_record_per_key(&mut self.uploads.lock().expect("lock"), object_keys);
        Ok(())
    }

    fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError> {
        Ok(self.uploads.lock().expect("lock").clone())
    }
}

/// Writes the put of each key ending with `key_suffix`, then reports an unknown outcome.
struct UnknownPutOutcome {
    key_suffix: String,
}

impl FaultInjector for UnknownPutOutcome {
    fn action(&self, operation: ObjectStoreOperation, key: &str) -> FaultAction {
        if operation == ObjectStoreOperation::Put && key.ends_with(&self.key_suffix) {
            FaultAction::ApplyThenOutcomeUnknown
        } else {
            FaultAction::Proceed
        }
    }
}

const OWNER: HardDeleteObjectOwner = HardDeleteObjectOwner {
    tenant_id: TenantId(1),
    flow_hash: FlowHash(2),
    run_id: RunId([3; 16]),
};

fn object_key(object_id: Uuid) -> String {
    OWNER.object_key(&object_id.hyphenated().to_string())
}

struct UploadFixture {
    store: Arc<InMemoryObjectStore>,
    ledger: Arc<InMemoryUploadLedger>,
    objects: HardDeleteObjects,
}

impl UploadFixture {
    fn new(store: InMemoryObjectStore, object_ids: &[Uuid]) -> Self {
        let store = Arc::new(store);
        let ledger = Arc::new(InMemoryUploadLedger::default());
        let objects = HardDeleteObjects::new(
            Arc::clone(&store) as _,
            Arc::clone(&ledger) as _,
            Arc::new(SystemWallClock),
            PartitionHasher::new(&[7; 16], 16).expect("valid partition hasher"),
            Arc::new(ScriptedObjectIdSource::new(object_ids)),
            HardDeletePrefixListing::default(),
        );
        Self {
            store,
            ledger,
            objects,
        }
    }

    async fn upload(&self, texts: &[&str]) -> Result<Vec<String>, EffectError> {
        let mut writes: Vec<AttributeWrite> = texts
            .iter()
            .enumerate()
            .map(|(index, text)| AttributeWrite {
                key: format!("secret-{index}"),
                value: Some(string_value(text)),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            })
            .collect();
        let uploads = self
            .objects
            .upload_attribute_writes(OWNER, &mut writes)
            .await?;
        let object_ids = uploads
            .references
            .iter()
            .map(|reference| reference.object_id.clone())
            .collect();
        self.objects
            .finish_uploads(uploads, true)
            .await
            .expect("finishing a committed upload succeeds");
        Ok(object_ids)
    }

    async fn stored_value(&self, object_id: Uuid) -> Option<Value> {
        let key = object_key(object_id);
        let content = self.store.get(&key).await.expect("object read succeeds")?;
        Some(decode_hard_delete_value(&key, &content.bytes).expect("the object decodes"))
    }
}

#[tokio::test]
async fn a_create_only_collision_keeps_the_existing_object_and_deletes_this_attempts_writes() {
    let earlier_id = Uuid::now_v7();
    let written_id = Uuid::now_v7();
    let unstarted_id = Uuid::now_v7();
    let fixture = UploadFixture::new(
        InMemoryObjectStore::new(),
        &[earlier_id, written_id, earlier_id, unstarted_id],
    );
    fixture
        .upload(&["earlier"])
        .await
        .expect("the earlier upload succeeds");

    let failure = fixture
        .upload(&["written", "colliding", "unstarted"])
        .await
        .expect_err("the repeated object ID collides");

    assert!(
        matches!(failure, EffectError::InvariantViolation { .. }),
        "{failure:?}"
    );
    assert_eq!(
        fixture.stored_value(earlier_id).await,
        Some(string_value("earlier")),
        "the colliding object belongs to the earlier upload"
    );
    assert_eq!(fixture.stored_value(written_id).await, None);
    assert_eq!(fixture.stored_value(unstarted_id).await, None);
    assert!(fixture.ledger.recorded_keys().is_empty());
}

#[tokio::test]
async fn repeated_collisions_leave_no_records() {
    let earlier_id = Uuid::now_v7();
    let fixture = UploadFixture::new(
        InMemoryObjectStore::new(),
        &[earlier_id, earlier_id, earlier_id, earlier_id],
    );
    fixture
        .upload(&["earlier"])
        .await
        .expect("the earlier upload succeeds");

    for attempt in 0..3 {
        fixture
            .upload(&["colliding"])
            .await
            .expect_err("the repeated object ID collides");

        assert!(fixture.ledger.recorded_keys().is_empty(), "{attempt}");
    }
    assert_eq!(
        fixture.stored_value(earlier_id).await,
        Some(string_value("earlier"))
    );
}

#[tokio::test]
async fn a_repeated_key_whose_first_put_outcome_is_unknown_keeps_one_record() {
    let repeated_id = Uuid::now_v7();
    let repeated_key = object_key(repeated_id);
    let store = InMemoryObjectStore::with_injector(Arc::new(UnknownPutOutcome {
        key_suffix: repeated_key.clone(),
    }));
    let fixture = UploadFixture::new(store, &[repeated_id, repeated_id]);

    fixture
        .upload(&["first", "second"])
        .await
        .expect_err("the first put reports an unknown outcome");

    assert_eq!(
        fixture.stored_value(repeated_id).await,
        Some(string_value("first"))
    );
    assert_eq!(fixture.ledger.recorded_keys(), [repeated_key]);
}

/// Once armed, holds the first delete until the test stops the node.
#[derive(Default)]
struct BlockFirstDelete {
    is_armed: AtomicBool,
    has_started: AtomicBool,
}

impl FaultInjector for BlockFirstDelete {
    fn action(&self, operation: ObjectStoreOperation, _key: &str) -> FaultAction {
        if operation == ObjectStoreOperation::Delete
            && self.is_armed.load(Ordering::SeqCst)
            && !self.has_started.swap(true, Ordering::SeqCst)
        {
            return FaultAction::Delay(Duration::from_secs(24 * 60 * 60));
        }
        FaultAction::Proceed
    }
}

#[tokio::test(start_paused = true)]
async fn a_crash_while_deleting_written_uploads_keeps_the_taken_key_object() {
    let injector = Arc::new(BlockFirstDelete::default());
    let mut durable = DurableState::new();
    durable.objects = Arc::new(InMemoryObjectStore::with_injector(
        Arc::clone(&injector) as _
    ));
    let first = EffectHarness::with_config(durable, EffectsConfig::default());
    first.rebuild_all_partitions().await;
    let run_id = first.start_flow(start_request("order-1"), settings());
    let owner = first
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let (written_id, taken_id) = (Uuid::now_v7(), Uuid::now_v7());
    let [written_key, taken_key] =
        [written_id, taken_id].map(|id| owner.object_key(&id.hyphenated().to_string()));
    first
        .durable
        .objects
        .put(
            &taken_key,
            encode_hard_delete_value(&string_value("existing")),
            WriteCondition::CreateOnly,
        )
        .await
        .expect("an object without a committed reference");
    let objects = node_meta_upload_objects(&first.durable, &[written_id, taken_id]);
    injector.is_armed.store(true, Ordering::SeqCst);

    let upload = tokio::spawn(async move {
        let mut writes = vec![secret_write(0, "written"), secret_write(1, "colliding")];
        objects.upload_attribute_writes(owner, &mut writes).await
    });
    while !injector.has_started.load(Ordering::SeqCst) {
        tokio::task::yield_now().await;
    }
    upload.abort();
    upload
        .await
        .expect_err("the node stops while the written upload's delete runs");
    let durable = first.durable.clone();
    first.shutdown().await;
    assert_eq!(
        pending_upload_keys(&durable),
        std::slice::from_ref(&written_key)
    );
    let second = EffectHarness::with_config(durable.clone(), EffectsConfig::default());
    second.rebuild_all_partitions().await;

    assert!(
        durable
            .objects
            .get(&taken_key)
            .await
            .expect("get")
            .is_some(),
        "recovery leaves the object at the taken key"
    );
    assert!(
        durable
            .objects
            .get(&written_key)
            .await
            .expect("get")
            .is_none(),
        "recovery deletes the written upload"
    );
    assert_eq!(pending_upload_keys(&durable), Vec::<String>::new());
    second.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_collision_followed_by_a_restart_keeps_the_existing_object() {
    let first = EffectHarness::new();
    first.rebuild_all_partitions().await;
    let run_id = first.start_flow(start_request("order-1"), settings());
    let owner = first
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let existing_id = Uuid::now_v7();
    let existing_key = owner.object_key(&existing_id.hyphenated().to_string());
    first
        .durable
        .objects
        .put(
            &existing_key,
            encode_hard_delete_value(&string_value("existing")),
            WriteCondition::CreateOnly,
        )
        .await
        .expect("an object without a committed reference");
    let objects = node_meta_upload_objects(&first.durable, &[existing_id]);

    objects
        .upload_attribute_writes(owner, &mut [secret_write(0, "colliding")])
        .await
        .expect_err("the object ID collides");
    let durable = first.durable.clone();
    first.shutdown().await;
    let second = EffectHarness::with_config(durable.clone(), EffectsConfig::default());
    second.rebuild_all_partitions().await;

    assert!(
        durable
            .objects
            .get(&existing_key)
            .await
            .expect("get")
            .is_some(),
        "recovery leaves the existing object"
    );
    assert_eq!(pending_upload_keys(&durable), Vec::<String>::new());
    second.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_restart_deletes_an_unreferenced_object_of_a_repeated_key_with_an_unknown_outcome() {
    let repeated_id = Uuid::now_v7();
    let mut durable = DurableState::new();
    durable.objects = Arc::new(InMemoryObjectStore::with_injector(Arc::new(
        UnknownPutOutcome {
            key_suffix: repeated_id.hyphenated().to_string(),
        },
    )));
    let first = EffectHarness::with_config(durable, EffectsConfig::default());
    first.rebuild_all_partitions().await;
    let run_id = first.start_flow(start_request("order-1"), settings());
    let owner = first
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let repeated_key = owner.object_key(&repeated_id.hyphenated().to_string());
    let objects = node_meta_upload_objects(&first.durable, &[repeated_id, repeated_id]);
    let mut writes = vec![secret_write(0, "first"), secret_write(1, "second")];

    objects
        .upload_attribute_writes(owner, &mut writes)
        .await
        .expect_err("the first put reports an unknown outcome");
    let durable = first.durable.clone();
    first.shutdown().await;
    assert!(
        durable
            .objects
            .get(&repeated_key)
            .await
            .expect("get")
            .is_some(),
        "the first put wrote its object"
    );
    assert_eq!(
        pending_upload_keys(&durable),
        std::slice::from_ref(&repeated_key)
    );
    let second = EffectHarness::with_config(durable.clone(), EffectsConfig::default());
    second.rebuild_all_partitions().await;

    assert!(
        durable
            .objects
            .get(&repeated_key)
            .await
            .expect("get")
            .is_none(),
        "recovery deletes the unreferenced object"
    );
    assert_eq!(pending_upload_keys(&durable), Vec::<String>::new());
    second.shutdown().await;
}

fn secret_write(index: usize, text: &str) -> AttributeWrite {
    AttributeWrite {
        key: format!("secret-{index}"),
        value: Some(string_value(text)),
        is_hard_delete_on_null: true,
        ..AttributeWrite::default()
    }
}

fn node_meta_ledger(durable: &DurableState) -> Arc<NodeMetaUploadLedger> {
    Arc::new(NodeMetaUploadLedger::new(
        Arc::clone(&durable.local_store) as _,
        Arc::new(Mutex::new(())),
    ))
}

/// Returns hard-delete operations over `durable`'s store and node metadata ledger that use
/// `object_ids`.
fn node_meta_upload_objects(durable: &DurableState, object_ids: &[Uuid]) -> HardDeleteObjects {
    HardDeleteObjects::new(
        Arc::clone(&durable.objects) as _,
        node_meta_ledger(durable),
        Arc::new(SystemWallClock),
        PartitionHasher::new(&[7; 16], 16).expect("valid partition hasher"),
        Arc::new(ScriptedObjectIdSource::new(object_ids)),
        HardDeletePrefixListing::default(),
    )
}

fn pending_upload_keys(durable: &DurableState) -> Vec<String> {
    durable
        .local_store
        .node_meta()
        .expect("read node meta")
        .expect("node meta exists")
        .pending_hard_delete_uploads
        .into_iter()
        .map(|upload| upload.object_key)
        .collect()
}

#[tokio::test]
async fn an_unknown_put_outcome_leaves_its_object_for_pending_upload_recovery() {
    let written_id = Uuid::now_v7();
    let unknown_id = Uuid::now_v7();
    let unstarted_id = Uuid::now_v7();
    let unknown_key = object_key(unknown_id);
    let store = InMemoryObjectStore::with_injector(Arc::new(UnknownPutOutcome {
        key_suffix: unknown_key.clone(),
    }));
    let fixture = UploadFixture::new(store, &[written_id, unknown_id, unstarted_id]);

    let failure = fixture
        .upload(&["written", "unknown", "unstarted"])
        .await
        .expect_err("the second put reports an unknown outcome");

    assert!(
        matches!(failure, EffectError::ObjectStore(_)),
        "{failure:?}"
    );
    assert_eq!(fixture.stored_value(written_id).await, None);
    assert_eq!(
        fixture.stored_value(unknown_id).await,
        Some(string_value("unknown"))
    );
    assert_eq!(fixture.stored_value(unstarted_id).await, None);
    assert_eq!(fixture.ledger.recorded_keys(), [unknown_key]);
}
