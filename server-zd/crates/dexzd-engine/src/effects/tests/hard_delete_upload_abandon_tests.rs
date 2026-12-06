// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Cleanup of a hard-delete upload batch whose put fails part way.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use dexzd_clock::SystemWallClock;
use dexzd_keyspace::{FlowHash, PartitionHasher, RunId, TenantId};
use dexzd_object_store::{
    FaultAction, FaultInjector, InMemoryObjectStore, ObjectStore, ObjectStoreOperation,
};
use dexzd_protocol::dex::{AttributeWrite, Value};
use dexzd_protocol::dexzd::v1::PendingHardDeleteUpload;
use uuid::Uuid;

use super::string_value;
use crate::effects::{
    EffectError, HardDeleteObjectOwner, HardDeleteObjects, HardDeletePrefixListing,
    HardDeleteUploadLedger, decode_hard_delete_value,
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
        self.uploads
            .lock()
            .expect("lock")
            .retain(|upload| !object_keys.contains(&upload.object_key));
        Ok(())
    }

    fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError> {
        Ok(self.uploads.lock().expect("lock").clone())
    }
}

/// Writes the put of one key, then reports an unknown outcome.
struct UnknownPutOutcome {
    object_key: String,
}

impl FaultInjector for UnknownPutOutcome {
    fn action(&self, operation: ObjectStoreOperation, key: &str) -> FaultAction {
        if operation == ObjectStoreOperation::Put && key == self.object_key {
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
    // Recovery keeps the earlier object while committed state references it.
    assert_eq!(fixture.ledger.recorded_keys(), [object_key(earlier_id)]);
}

#[tokio::test]
async fn an_unknown_put_outcome_leaves_its_object_for_pending_upload_recovery() {
    let written_id = Uuid::now_v7();
    let unknown_id = Uuid::now_v7();
    let unstarted_id = Uuid::now_v7();
    let unknown_key = object_key(unknown_id);
    let store = InMemoryObjectStore::with_injector(Arc::new(UnknownPutOutcome {
        object_key: unknown_key.clone(),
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
