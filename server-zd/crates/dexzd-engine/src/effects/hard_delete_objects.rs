// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Hard-delete Attribute objects: uploads before a command is proposed, reads at dispatch,
//! deletion after a committed overwrite, and cleanup of uploads whose command never committed.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use dexzd_apply::FlowStateReader;
use dexzd_clock::WallClock;
use dexzd_keyspace::row_keys::{hard_delete_current_key, hard_delete_pending_key};
use dexzd_keyspace::{
    ColumnFamily, FlowHash, PartitionHasher, PartitionId, RunId, RunTable, TenantId,
    run_table_prefix,
};
use dexzd_object_store::{
    ListingConsistency, ObjectStore, TENCENT_COS_STALE_LISTING_BOUND, WriteCondition, WriteOutcome,
};
use dexzd_protocol::dex::{AttributeWrite, Value, value};
use dexzd_protocol::dexzd::v1::{
    HardDeleteObjectRecord, HardDeleteObjectReference, OutboxRecord, PendingHardDeleteUpload,
    outbox_record,
};
use dexzd_storage::{LocalStore, WriteBatch};
use futures::future::BoxFuture;
use prost::Message;

use crate::blocking_work::BlockingWorkFailure;
use crate::effects::state_reads::{
    RunLocation, SCAN_PAGE_ROWS, decode_row, key_successor, prefix_successor, scan_all,
};
use crate::effects::{EffectContext, EffectError};
use crate::engine_id_source::EngineIdSource;
use crate::flow_coordination::{
    FlowAddress, HardDeleteReadError, HardDeleteUploadError, HardDeleteUploadOutcome,
    HardDeleteUploads as FlowCoordinationHardDeleteUploads, HardDeleteValueReader,
    HardDeleteValueUploader,
};

/// Key prefix of every hard-delete object, relative to the hard-delete object store.
pub const HARD_DELETE_OBJECT_KEY_PREFIX: &str = "hard-delete/";

/// Largest number of keys in one object storage batch delete.
const DELETE_BATCH_KEYS: usize = 1000;

/// The run that owns hard-delete objects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct HardDeleteObjectOwner {
    /// Tenant of the run's Flow.
    pub tenant_id: TenantId,
    /// Keyed hash of the run's Flow.
    pub flow_hash: FlowHash,
    /// The run.
    pub run_id: RunId,
}

impl HardDeleteObjectOwner {
    /// Returns `hard-delete/<tenant:016x>/<flow_hash:016x>/<run_id>/`, the prefix of every object
    /// of the run.
    pub fn object_key_prefix(&self) -> String {
        format!(
            "{HARD_DELETE_OBJECT_KEY_PREFIX}{:016x}/{:016x}/{}/",
            self.tenant_id.0, self.flow_hash.0, self.run_id
        )
    }

    /// Returns the object key of `object_id`.
    pub fn object_key(&self, object_id: &str) -> String {
        format!("{}{object_id}", self.object_key_prefix())
    }

    /// Parses an object key into its owner and object ID; `None` when it is not a hard-delete
    /// object key.
    pub fn parse_object_key(key: &str) -> Option<(Self, String)> {
        let rest = key.strip_prefix(HARD_DELETE_OBJECT_KEY_PREFIX)?;
        let mut parts = rest.splitn(4, '/');
        let tenant_id = u64::from_str_radix(parts.next()?, 16).ok()?;
        let flow_hash = u64::from_str_radix(parts.next()?, 16).ok()?;
        let run_id = parts.next()?.parse().ok()?;
        let object_id = parts.next().filter(|object_id| !object_id.is_empty())?;
        Some((
            Self {
                tenant_id: TenantId(tenant_id),
                flow_hash: FlowHash(flow_hash),
                run_id,
            },
            object_id.to_owned(),
        ))
    }
}

/// Encodes a hard-delete Attribute value as its object body: the protobuf `dex.Value`.
pub fn encode_hard_delete_value(value: &Value) -> Bytes {
    Bytes::from(value.encode_to_vec())
}

/// Decodes an object body written by [`encode_hard_delete_value`].
pub fn decode_hard_delete_value(object_key: &str, body: &[u8]) -> Result<Value, EffectError> {
    Value::decode(body).map_err(|error| EffectError::CorruptState {
        table: "hard-delete object",
        key: object_key.to_owned(),
        detail: error.to_string(),
    })
}

/// Records hard-delete uploads whose command may not have committed, so that a restart can
/// delete the orphans.
pub trait HardDeleteUploadLedger: Send + Sync + 'static {
    /// Durably records uploads before they start.
    fn record_pending_uploads(
        &self,
        uploads: &[PendingHardDeleteUpload],
    ) -> Result<(), EffectError>;
    /// Removes records once their command committed or their objects were deleted.
    ///
    /// Removes one record per entry of `object_keys`, so a key listed twice removes two records
    /// and another upload's record of the same key stays.
    fn clear_pending_uploads(&self, object_keys: &[String]) -> Result<(), EffectError>;
    /// Returns every recorded upload.
    fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError>;
}

/// [`HardDeleteUploadLedger`] stored in the local store's node metadata row.
pub struct NodeMetaUploadLedger {
    store: Arc<dyn LocalStore + Send + Sync>,
    node_meta_lock: Arc<Mutex<()>>,
}

impl NodeMetaUploadLedger {
    /// Creates a ledger over `store`, which must already hold a node metadata row.
    ///
    /// `node_meta_lock` must be held by every other read-modify-write of the node metadata
    /// row, such as the snapshot service's, or one writer loses the other's update.
    pub fn new(store: Arc<dyn LocalStore + Send + Sync>, node_meta_lock: Arc<Mutex<()>>) -> Self {
        Self {
            store,
            node_meta_lock,
        }
    }

    fn update(
        &self,
        change: impl FnOnce(&mut Vec<PendingHardDeleteUpload>),
    ) -> Result<(), EffectError> {
        // Runs on runtime workers; safe because no holder keeps this lock across uploads or block_on.
        let _guard = self.node_meta_lock.lock().expect("node meta lock poisoned");
        let mut meta = self
            .store
            .node_meta()?
            .ok_or_else(|| EffectError::CorruptState {
                table: "NodeMeta",
                key: "node".to_owned(),
                detail: "node metadata row is missing".to_owned(),
            })?;
        change(&mut meta.pending_hard_delete_uploads);
        let mut batch = WriteBatch::new();
        batch.put_node_meta(&meta);
        Ok(self.store.write(batch)?)
    }
}

impl HardDeleteUploadLedger for NodeMetaUploadLedger {
    fn record_pending_uploads(
        &self,
        uploads: &[PendingHardDeleteUpload],
    ) -> Result<(), EffectError> {
        self.update(|pending| pending.extend_from_slice(uploads))
    }

    fn clear_pending_uploads(&self, object_keys: &[String]) -> Result<(), EffectError> {
        self.update(|pending| remove_one_record_per_key(pending, object_keys))
    }

    fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError> {
        Ok(self
            .store
            .node_meta()?
            .map(|meta| meta.pending_hard_delete_uploads)
            .unwrap_or_default())
    }
}

/// Removes the newest record of each entry of `object_keys` from `pending`; a missing key
/// removes nothing.
pub(crate) fn remove_one_record_per_key(
    pending: &mut Vec<PendingHardDeleteUpload>,
    object_keys: &[String],
) {
    for object_key in object_keys {
        if let Some(position) = pending
            .iter()
            .rposition(|upload| &upload.object_key == object_key)
        {
            pending.remove(position);
        }
    }
}

/// Objects uploaded for one command; finish them with [`HardDeleteObjects::finish_uploads`].
#[derive(Debug, Default, Clone, PartialEq)]
#[must_use = "uploads must be finished after the command commits or is rejected"]
pub struct HardDeleteUploads {
    /// References to put into the command, one per uploaded write.
    pub references: Vec<HardDeleteObjectReference>,
    object_keys: Vec<String>,
}

impl HardDeleteUploads {
    /// Returns true when the command had no hard-delete value to upload.
    pub fn is_empty(&self) -> bool {
        self.object_keys.is_empty()
    }
}

/// What a failed hard-delete upload put left at its key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FailedUploadPut {
    /// A create-only put found the key taken, so this upload wrote nothing.
    WroteNothing,
    /// The put may have written; its object and record stay for recovery.
    Unresolved,
}

/// How a run purge confirms that the hard-delete object store holds no object of the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HardDeletePrefixListing {
    /// Whether a listing of the hard-delete object store shows every object written before it
    /// started. Defaults to [`ListingConsistency::Strong`], where one empty listing of the run's
    /// prefix ends a purge's deletion.
    ///
    /// With [`ListingConsistency::Eventual`], a purge first deletes the objects that committed
    /// state references by key. Only two empty listings of the run's prefix, started at least
    /// [`Self::empty_listing_confirmation_delay`] apart, end its deletion.
    pub listing_consistency: ListingConsistency,
    /// Defaults to [`TENCENT_COS_STALE_LISTING_BOUND`], 5 seconds. With an eventual listing,
    /// how long a purge waits after an empty listing of the run's prefix before it lists again.
    /// It must exceed how long a listing may repeat an earlier listing of its prefix.
    pub empty_listing_confirmation_delay: Duration,
}

impl Default for HardDeletePrefixListing {
    fn default() -> Self {
        Self {
            listing_consistency: ListingConsistency::Strong,
            empty_listing_confirmation_delay: TENCENT_COS_STALE_LISTING_BOUND,
        }
    }
}

/// Hard-delete object storage operations shared by the effect runner and the client API path.
#[derive(Clone)]
pub struct HardDeleteObjects {
    store: Arc<dyn ObjectStore>,
    ledger: Arc<dyn HardDeleteUploadLedger>,
    clock: Arc<dyn WallClock>,
    hasher: PartitionHasher,
    id_source: Arc<dyn EngineIdSource>,
    prefix_listing: HardDeletePrefixListing,
}

impl HardDeleteObjects {
    /// Creates the operations over the hard-delete object store, which may be another bucket
    /// or prefix than the log.
    ///
    /// `prefix_listing` describes listings of that store, which a run purge relies on.
    pub fn new(
        store: Arc<dyn ObjectStore>,
        ledger: Arc<dyn HardDeleteUploadLedger>,
        clock: Arc<dyn WallClock>,
        hasher: PartitionHasher,
        id_source: Arc<dyn EngineIdSource>,
        prefix_listing: HardDeletePrefixListing,
    ) -> Self {
        Self {
            store,
            ledger,
            clock,
            hasher,
            id_source,
            prefix_listing,
        }
    }

    /// Returns how a run purge confirms that the run's prefix holds no object.
    pub(crate) fn prefix_listing(&self) -> HardDeletePrefixListing {
        self.prefix_listing
    }

    /// Returns the owner of `flow`'s run `run_id`.
    pub fn owner_of(&self, flow: &FlowAddress, run_id: RunId) -> HardDeleteObjectOwner {
        HardDeleteObjectOwner {
            tenant_id: flow.tenant_id,
            flow_hash: self.hasher.flow_hash(flow.tenant_id, &flow.flow_id),
            run_id,
        }
    }

    /// Uploads every non-null hard-delete Attribute value in `writes` as a new object and
    /// replaces it with [`hard_delete_placeholder_value`] so the value never enters the log.
    ///
    /// Returns the references to put into the command. The uploads are recorded in the ledger
    /// before they start; call [`Self::finish_uploads`] once the command's outcome is known.
    /// On error `writes` is unchanged, so the caller may retry.
    pub async fn upload_attribute_writes(
        &self,
        owner: HardDeleteObjectOwner,
        writes: &mut [AttributeWrite],
    ) -> Result<HardDeleteUploads, EffectError> {
        let mut planned = Vec::new();
        for (write_index, write) in writes.iter().enumerate() {
            let Some(is_string_value) = hard_delete_value_kind(write) else {
                continue;
            };
            let object_id = self
                .id_source
                .hard_delete_object_id()
                .hyphenated()
                .to_string();
            planned.push((write_index, object_id, is_string_value));
        }
        if planned.is_empty() {
            return Ok(HardDeleteUploads::default());
        }
        let uploaded_at_unix_micros = self.clock.now_unix_micros();
        let records: Vec<PendingHardDeleteUpload> = planned
            .iter()
            .map(|(_, object_id, _)| PendingHardDeleteUpload {
                object_key: owner.object_key(object_id),
                uploaded_at_unix_micros,
            })
            .collect();
        self.ledger.record_pending_uploads(&records)?;
        let mut uploads = HardDeleteUploads {
            references: Vec::with_capacity(planned.len()),
            object_keys: records
                .into_iter()
                .map(|record| record.object_key)
                .collect(),
        };
        let planned_uploads = planned.into_iter().zip(uploads.object_keys.clone());
        for (upload_index, ((write_index, object_id, is_string_value), object_key)) in
            planned_uploads.enumerate()
        {
            let value = writes[write_index].value.clone().unwrap_or_default();
            let body = encode_hard_delete_value(&value);
            let size_bytes = body.len() as u64;
            let failure = match self
                .store
                .put(&object_key, body, WriteCondition::CreateOnly)
                .await
            {
                Ok(WriteOutcome::Written { .. }) => None,
                Ok(WriteOutcome::PreconditionFailed) => Some((
                    EffectError::InvariantViolation {
                        detail: format!("hard-delete object {object_key} already exists"),
                    },
                    FailedUploadPut::WroteNothing,
                )),
                // Some stores report a write they applied as a transient or permanent error.
                Err(error) => Some((EffectError::ObjectStore(error), FailedUploadPut::Unresolved)),
            };
            if let Some((failure, failed_put)) = failure {
                self.abandon_uploads(&uploads.object_keys, upload_index, failed_put)
                    .await;
                return Err(failure);
            }
            uploads.references.push(HardDeleteObjectReference {
                write_index: u32::try_from(write_index).map_err(|_| {
                    EffectError::InvariantViolation {
                        detail: "attribute write index exceeds u32".to_owned(),
                    }
                })?,
                object_id,
                size_bytes,
                is_string_value,
            });
        }
        for reference in &uploads.references {
            writes[reference.write_index as usize].value = Some(hard_delete_placeholder_value());
        }
        Ok(uploads)
    }

    /// Finishes uploads once their command's outcome is known: deletes the objects when the
    /// command was rejected or never committed, then clears the ledger records.
    pub async fn finish_uploads(
        &self,
        uploads: HardDeleteUploads,
        is_committed: bool,
    ) -> Result<(), EffectError> {
        if uploads.is_empty() {
            return Ok(());
        }
        if !is_committed {
            self.delete_keys(&uploads.object_keys).await?;
        }
        self.ledger.clear_pending_uploads(&uploads.object_keys)
    }

    /// Reads the current content of a hard-delete object, or `None` when it was deleted.
    pub async fn read_value(
        &self,
        owner: HardDeleteObjectOwner,
        object_id: &str,
    ) -> Result<Option<Value>, EffectError> {
        let key = owner.object_key(object_id);
        let Some(content) = self.store.get(&key).await? else {
            return Ok(None);
        };
        decode_hard_delete_value(&key, &content.bytes).map(Some)
    }

    /// Deletes objects of one run. Deleting a missing object succeeds.
    pub(crate) async fn delete_objects(
        &self,
        owner: HardDeleteObjectOwner,
        object_ids: &[String],
    ) -> Result<(), EffectError> {
        let keys: Vec<String> = object_ids
            .iter()
            .map(|object_id| owner.object_key(object_id))
            .collect();
        self.delete_keys(&keys).await
    }

    /// Deletes the objects that one listing of the run's prefix shows, including orphans of lost
    /// local state.
    ///
    /// Returns the deleted keys; none when the listing was empty.
    pub(crate) async fn delete_listed_run_objects(
        &self,
        owner: HardDeleteObjectOwner,
    ) -> Result<Vec<String>, EffectError> {
        let prefix = owner.object_key_prefix();
        // Deleted keys disappear from the listing, so every page starts from the prefix.
        let listing = self
            .store
            .list(&prefix, None, DELETE_BATCH_KEYS as u32)
            .await?;
        let keys: Vec<String> = listing
            .objects
            .into_iter()
            .map(|object| object.key)
            .collect();
        if !keys.is_empty() {
            self.store.delete_many(&keys).await?;
        }
        Ok(keys)
    }

    /// Returns the uploads recorded in the ledger.
    pub(crate) fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError> {
        self.ledger.pending_uploads()
    }

    /// Deletes `uploads` (recorded before this node started) of runs in `partition` that
    /// committed state does not reference.
    pub(crate) async fn recover_pending_uploads(
        &self,
        partition: PartitionId,
        uploads: &[PendingHardDeleteUpload],
        reader: Box<dyn FlowStateReader + Send>,
    ) -> Result<(), EffectError> {
        let mut finished_keys = Vec::new();
        let mut orphan_keys = Vec::new();
        for upload in uploads.iter().cloned() {
            let Some((owner, object_id)) =
                HardDeleteObjectOwner::parse_object_key(&upload.object_key)
            else {
                tracing::warn!(object_key = %upload.object_key, "ignoring malformed pending hard-delete upload");
                finished_keys.push(upload.object_key);
                continue;
            };
            if self.hasher.partition_of(owner.flow_hash) != partition {
                continue;
            }
            let run = RunLocation {
                flow_hash: owner.flow_hash,
                run_id: owner.run_id,
            };
            if !is_object_referenced(reader.as_ref(), run, &object_id)? {
                orphan_keys.push(upload.object_key.clone());
            }
            finished_keys.push(upload.object_key);
        }
        drop(reader);
        if finished_keys.is_empty() {
            return Ok(());
        }
        self.delete_keys(&orphan_keys).await?;
        for object_key in &orphan_keys {
            tracing::info!(%object_key, "deleted orphan hard-delete upload");
        }
        self.ledger.clear_pending_uploads(&finished_keys)
    }

    async fn delete_keys(&self, keys: &[String]) -> Result<(), EffectError> {
        for chunk in keys.chunks(DELETE_BATCH_KEYS) {
            self.store.delete_many(chunk).await?;
        }
        Ok(())
    }

    /// Clears one record for each upload of this batch that wrote nothing, then deletes the
    /// objects written before upload `failed_upload` failed and clears their records. An
    /// unresolved failed upload keeps its record for recovery.
    async fn abandon_uploads(
        &self,
        object_keys: &[String],
        failed_upload: usize,
        failed_put: FailedUploadPut,
    ) {
        let written_keys = &object_keys[..failed_upload];
        let first_unwritten_upload = match failed_put {
            FailedUploadPut::WroteNothing => failed_upload,
            FailedUploadPut::Unresolved => failed_upload + 1,
        };
        // Settled before the delete, so a crash during it cannot leave a taken key's record.
        self.clear_abandoned_records(
            object_keys
                .get(first_unwritten_upload..)
                .unwrap_or_default(),
        );
        // The ledger keeps the records when this fails, so recovery deletes the objects later.
        match self.delete_keys(written_keys).await {
            Ok(()) => self.clear_abandoned_records(written_keys),
            Err(error) => tracing::warn!(%error, "deleting abandoned hard-delete uploads failed"),
        }
    }

    /// Clears one ledger record per entry of `object_keys`; a failure only logs.
    fn clear_abandoned_records(&self, object_keys: &[String]) {
        if object_keys.is_empty() {
            return;
        }
        if let Err(error) = self.ledger.clear_pending_uploads(object_keys) {
            tracing::warn!(%error, "clearing abandoned hard-delete uploads failed");
        }
    }
}

impl HardDeleteValueReader for HardDeleteObjects {
    fn read_hard_delete_value<'a>(
        &'a self,
        flow: &'a FlowAddress,
        run_id: RunId,
        object: &'a HardDeleteObjectReference,
    ) -> BoxFuture<'a, Result<Option<Value>, HardDeleteReadError>> {
        Box::pin(async move {
            self.read_value(self.owner_of(flow, run_id), &object.object_id)
                .await
                .map_err(|error| HardDeleteReadError {
                    object_id: object.object_id.clone(),
                    detail: error.to_string(),
                })
        })
    }
}

impl HardDeleteValueUploader for HardDeleteObjects {
    fn upload_hard_delete_values<'a>(
        &'a self,
        flow: &'a FlowAddress,
        run_id: RunId,
        writes: &'a mut [AttributeWrite],
    ) -> BoxFuture<'a, Result<FlowCoordinationHardDeleteUploads, HardDeleteUploadError>> {
        Box::pin(async move {
            let uploads = self
                .upload_attribute_writes(self.owner_of(flow, run_id), writes)
                .await
                .map_err(|error| HardDeleteUploadError {
                    detail: error.to_string(),
                })?;
            Ok(FlowCoordinationHardDeleteUploads {
                references: uploads.references,
                object_keys: uploads.object_keys,
            })
        })
    }

    fn finish_hard_delete_uploads(
        &self,
        uploads: FlowCoordinationHardDeleteUploads,
        outcome: HardDeleteUploadOutcome,
    ) -> BoxFuture<'_, Result<(), HardDeleteUploadError>> {
        Box::pin(async move {
            let is_committed = match outcome {
                HardDeleteUploadOutcome::Committed => true,
                HardDeleteUploadOutcome::NotCommitted => false,
                // Recovery resolves these from committed state and the pending-upload records.
                HardDeleteUploadOutcome::Unknown => return Ok(()),
            };
            let uploads = HardDeleteUploads {
                references: uploads.references,
                object_keys: uploads.object_keys,
            };
            self.finish_uploads(uploads, is_committed)
                .await
                .map_err(|error| HardDeleteUploadError {
                    detail: error.to_string(),
                })
        })
    }
}

/// The value that replaces an uploaded hard-delete value in a proposed command: a `Value`
/// without a kind. Apply reads the value from the command's [`HardDeleteObjectReference`].
pub fn hard_delete_placeholder_value() -> Value {
    Value { kind: None }
}

/// Returns `Some(is_string_value)` when the write stores a hard-delete string or object.
fn hard_delete_value_kind(write: &AttributeWrite) -> Option<bool> {
    if !write.is_hard_delete_on_null {
        return None;
    }
    match write.value.as_ref()?.kind.as_ref()? {
        value::Kind::StringValue(_) => Some(true),
        value::Kind::ObjValue(_) => Some(false),
        _ => None,
    }
}

/// Returns true when the run's hard-delete object table refers to `object_id`.
fn is_object_referenced(
    reader: &dyn FlowStateReader,
    run: RunLocation,
    object_id: &str,
) -> Result<bool, EffectError> {
    let prefix = run_table_prefix(run.flow_hash, run.run_id, RunTable::HardDeleteObject);
    for (key, value) in scan_all(reader, ColumnFamily::Flow, &prefix)? {
        let record: HardDeleteObjectRecord = decode_row("HardDeleteObject", &key, &value)?;
        if record
            .object
            .is_some_and(|object| object.object_id == object_id)
        {
            return Ok(true);
        }
    }
    let prefix = run_table_prefix(run.flow_hash, run.run_id, RunTable::Outbox);
    for (key, value) in scan_all(reader, ColumnFamily::Flow, &prefix)? {
        let record: OutboxRecord = decode_row("Outbox", &key, &value)?;
        if let Some(outbox_record::Payload::ChildStart(start)) = record.payload
            && start
                .hard_delete_objects
                .iter()
                .any(|object| object.object_id == object_id)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Uploads of one Step result, with the run Attribute that each upload may stay in.
#[must_use = "uploads must be finished after the command commits or is rejected"]
pub(crate) struct StepResultUploads {
    pub(crate) uploads: HardDeleteUploads,
    /// Per reference: the run's Attribute key, or `None` for a SubFlow Attribute.
    attribute_keys: Vec<Option<String>>,
}

impl StepResultUploads {
    /// Pairs `uploads` with `run_attribute_keys`, the keys of the result's first writes.
    pub(crate) fn new(uploads: HardDeleteUploads, run_attribute_keys: &[String]) -> Self {
        let attribute_keys = uploads
            .references
            .iter()
            .map(|reference| {
                run_attribute_keys
                    .get(reference.write_index as usize)
                    .cloned()
            })
            .collect();
        Self {
            uploads,
            attribute_keys,
        }
    }
}

/// Finishes a Step result's uploads once its command's outcome is known. A failure leaves the
/// ledger records for recovery.
pub(crate) async fn finish_step_result_uploads(
    context: &Arc<EffectContext>,
    flow: &FlowAddress,
    run: RunLocation,
    result_uploads: StepResultUploads,
    is_committed: bool,
) {
    if result_uploads.uploads.is_empty() {
        return;
    }
    if !is_committed {
        let objects = &context.hard_delete_objects;
        if let Err(error) = objects.finish_uploads(result_uploads.uploads, false).await {
            log_unfinished_uploads(run, &error);
        }
        return;
    }
    let result_uploads = Arc::new(result_uploads);
    match finish_committed_uploads(context, flow, run, &result_uploads).await {
        Ok(()) | Err(EffectError::Stopped) => {}
        Err(error) if error.is_retryable() => {
            log_unfinished_uploads(run, &error);
            let context = Arc::clone(context);
            let flow = flow.clone();
            let tracker = context.tracker.clone();
            tracker.spawn(async move {
                retry_committed_uploads(&context, &flow, run, &result_uploads).await;
            });
        }
        Err(error) => log_unfinished_uploads(run, &error),
    }
}

/// Retries [`finish_committed_uploads`] at backoff pace until it succeeds, fails for good, or
/// the node stops.
async fn retry_committed_uploads(
    context: &Arc<EffectContext>,
    flow: &FlowAddress,
    run: RunLocation,
    result_uploads: &Arc<StepResultUploads>,
) {
    let mut backoff = context.retry_backoff();
    while backoff.wait(&context.shutdown).await {
        match finish_committed_uploads(context, flow, run, result_uploads).await {
            Ok(()) | Err(EffectError::Stopped) => return,
            Err(error) => {
                log_unfinished_uploads(run, &error);
                if !error.is_retryable() {
                    return;
                }
            }
        }
    }
}

/// Deletes uploads unreferenced by committed state, since replies cannot tell ignored results
/// from committed retries.
async fn finish_committed_uploads(
    context: &Arc<EffectContext>,
    flow: &FlowAddress,
    run: RunLocation,
    result_uploads: &Arc<StepResultUploads>,
) -> Result<(), EffectError> {
    let finished = delete_unreferenced_uploads(context, flow, run, result_uploads);
    // Prefer cancellation for reproducible simulation. Interrupted deletes leave ledger records
    // for the next start.
    tokio::select! {
        biased;
        () = context.shutdown.cancelled() => Err(EffectError::Stopped),
        finished = finished => finished,
    }
}

async fn delete_unreferenced_uploads(
    context: &Arc<EffectContext>,
    flow: &FlowAddress,
    run: RunLocation,
    result_uploads: &Arc<StepResultUploads>,
) -> Result<(), EffectError> {
    let read_slot = Arc::clone(&context.blocking_read_slots)
        .acquire_owned()
        .await
        .expect("the blocking read slots are never closed");
    let operations = Arc::clone(&context.flow_effect_operations);
    let shutdown = context.shutdown.clone();
    let read_flow = flow.clone();
    let read_uploads = Arc::clone(result_uploads);
    let read = context
        .config
        .blocking_work
        .run_tracked(&context.tracker, move || {
            let _read_slot = read_slot;
            if shutdown.is_cancelled() {
                return Err(EffectError::Stopped);
            }
            let reader = operations.flow_state_reader(&read_flow, false)?;
            unreferenced_upload_keys(reader.as_ref(), run, &read_uploads)
        });
    let unreferenced_keys = match read.await {
        Ok(result) => result?,
        Err(BlockingWorkFailure::Panicked(payload)) => std::panic::resume_unwind(payload),
        Err(BlockingWorkFailure::Cancelled) => return Err(EffectError::Stopped),
    };
    let objects = &context.hard_delete_objects;
    objects.delete_keys(&unreferenced_keys).await?;
    objects
        .ledger
        .clear_pending_uploads(&result_uploads.uploads.object_keys)
}

fn log_unfinished_uploads(run: RunLocation, error: &EffectError) {
    tracing::warn!(
        %error,
        run_id = %run.run_id,
        "finishing hard-delete uploads failed; recovery deletes unreferenced objects"
    );
}

/// Returns the keys of uploads that no Attribute, pending deletion, or outbox child start
/// refers to.
fn unreferenced_upload_keys(
    reader: &dyn FlowStateReader,
    run: RunLocation,
    result_uploads: &StepResultUploads,
) -> Result<Vec<String>, EffectError> {
    let uploads = &result_uploads.uploads;
    let mut unreferenced: BTreeMap<String, String> = BTreeMap::new();
    let mut sub_flow_object_ids = BTreeSet::new();
    let uploaded = uploads.object_keys.iter().zip(&uploads.references);
    for ((object_key, reference), attribute_key) in uploaded.zip(&result_uploads.attribute_keys) {
        let object_id = &reference.object_id;
        let pending_key = hard_delete_pending_key(run.flow_hash, run.run_id, object_id);
        if reader.get(ColumnFamily::Flow, &pending_key)?.is_some() {
            continue;
        }
        match attribute_key {
            Some(attribute_key) if is_current_object(reader, run, attribute_key, object_id)? => {
                continue;
            }
            Some(_) => {}
            None => {
                sub_flow_object_ids.insert(object_id.clone());
            }
        }
        unreferenced.insert(object_id.clone(), object_key.clone());
    }
    for object_id in child_started_object_ids(reader, run, sub_flow_object_ids)? {
        unreferenced.remove(&object_id);
    }
    Ok(unreferenced.into_values().collect())
}

/// Returns whether the run's current hard-delete row of `attribute_key` holds `object_id`.
fn is_current_object(
    reader: &dyn FlowStateReader,
    run: RunLocation,
    attribute_key: &str,
    object_id: &str,
) -> Result<bool, EffectError> {
    let key = hard_delete_current_key(run.flow_hash, run.run_id, attribute_key);
    let Some(value) = reader.get(ColumnFamily::Flow, &key)? else {
        return Ok(false);
    };
    let record: HardDeleteObjectRecord = decode_row("HardDeleteObject", &key, &value)?;
    Ok(record
        .object
        .is_some_and(|object| object.object_id == object_id))
}

/// Returns the members of `object_ids` that an outbox child start refers to, reading pages
/// until all are found.
fn child_started_object_ids(
    reader: &dyn FlowStateReader,
    run: RunLocation,
    mut object_ids: BTreeSet<String>,
) -> Result<Vec<String>, EffectError> {
    let mut found = Vec::new();
    let prefix = run_table_prefix(run.flow_hash, run.run_id, RunTable::Outbox);
    let end = prefix_successor(&prefix);
    let mut start = prefix;
    while !object_ids.is_empty() {
        let page = reader.scan(ColumnFamily::Flow, &start, &end, SCAN_PAGE_ROWS)?;
        let is_last_page = page.len() < SCAN_PAGE_ROWS;
        for (key, value) in &page {
            let record: OutboxRecord = decode_row("Outbox", key, value)?;
            if let Some(outbox_record::Payload::ChildStart(child_start)) = record.payload {
                for object in child_start.hard_delete_objects {
                    if object_ids.remove(&object.object_id) {
                        found.push(object.object_id);
                    }
                }
            }
        }
        match page.last() {
            Some((last_key, _)) if !is_last_page => start = key_successor(last_key),
            _ => break,
        }
    }
    Ok(found)
}
