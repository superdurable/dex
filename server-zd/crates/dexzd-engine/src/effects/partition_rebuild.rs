// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Recovery: rebuilds a partition's pending effect work from committed state alone, so a
//! restarted owner behaves like one that never stopped.

use std::collections::BTreeMap;
use std::sync::Arc;

use dexzd_apply::{ApplyEffect, FlowStateReader, dispatch_queue_entry};
use dexzd_keyspace::dispatch_queue_keys::dispatch_queue_key;
use dexzd_keyspace::row_keys::{ordered_timestamp_bytes, prefix_range};
use dexzd_keyspace::{
    ColumnFamily, IndexKind, PartitionId, RunTable, TenantId, partition_index_prefix,
    partition_meta_key, run_table_prefix,
};
use dexzd_protocol::dexzd::v1::{PartitionMeta, StepInvocationKey, StepInvocationPhase};

use crate::effects::dispatch::InterruptedAttempt;
use crate::effects::history_uploads::oldest_sealed_first_seq;
use crate::effects::method_request::{MethodAttemptKey, pinned_durability};
use crate::effects::state_reads::{
    RunLocation, decode_row, parse_retention_index_key, parse_run_item_index_key, prefix_successor,
    read_run_record, read_step_executions, scan_all, scan_range,
};
use crate::effects::{EffectContext, EffectError, RouterMessage};
use crate::flow_coordination::FlowAddress;

/// Covers runs a stale Retention fire marks purging up to one postponement (one hour) early
/// ([#2322](https://github.com/superdurable/dex/issues/2322)).
const RETENTION_REBUILD_MARGIN_MICROS: i64 = 60 * 60 * 1_000_000;

/// Rebuilds the partition's work and submits it to the router as committed effects.
pub(crate) async fn rebuild_partition(
    context: &Arc<EffectContext>,
    partition: PartitionId,
) -> Result<usize, EffectError> {
    let startup_uploads = context
        .startup_pending_uploads
        .as_deref()
        .map_err(|detail| EffectError::StartupUploadsUnreadable {
            detail: detail.clone(),
        })?;
    let reader = context.flow_effect_operations.committed_state_reader()?;
    let recovered =
        context
            .hard_delete_objects
            .recover_pending_uploads(partition, startup_uploads, reader);
    // Stopping keeps the ledger records, which recovery clears only after their deletes finish.
    // Biased for reproducible simulation; shutdown fires once, so recovery cannot starve.
    tokio::select! {
        biased;
        () = context.shutdown.cancelled() => return Err(EffectError::Stopped),
        recovered = recovered => recovered?,
    }
    // Heads go to matching before any Dispatch of the rebuilt work (plan section 3.6).
    crate::effects::task_queue::rebuild_heads(context, partition).await?;
    // The count runs in the background and never delays this or another rebuild.
    crate::effects::task_queue::spawn_row_count(context, partition);
    let reader = context.flow_effect_operations.committed_state_reader()?;
    let mut work: BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)> = BTreeMap::new();
    let mut interrupted: BTreeMap<RunLocation, (FlowAddress, Vec<InterruptedAttempt>)> =
        BTreeMap::new();
    rebuild_invocations(reader.as_ref(), partition, &mut work, &mut interrupted)?;
    rebuild_pending_close_checks(reader.as_ref(), partition, &mut work)?;
    rebuild_outbox_messages(reader.as_ref(), partition, &mut work)?;
    rebuild_hard_delete_deletions(reader.as_ref(), partition, &mut work)?;
    rebuild_history_uploads(reader.as_ref(), partition, &mut work)?;
    rebuild_history_object_deletions(reader.as_ref(), partition, &mut work)?;
    rebuild_history_local_cleanups(reader.as_ref(), partition, &mut work)?;
    rebuild_run_purges(reader.as_ref(), partition, &mut work)?;
    let effect_count: usize = work
        .values()
        .map(|(_, effects)| effects.len())
        .sum::<usize>()
        + interrupted
            .values()
            .map(|(_, attempts)| attempts.len())
            .sum::<usize>();
    for (flow, attempts) in interrupted.into_values() {
        context.report(RouterMessage::InterruptedAttempts { flow, attempts });
    }
    for (flow, effects) in work.into_values() {
        context.report(RouterMessage::Effects {
            flow,
            effects,
            is_committed: true,
            scheduled_at: None,
            position: None,
        });
    }
    crate::effects::history_uploads::request_partition_backlog_rescan(context, partition);
    tracing::debug!(%partition, effect_count, "rebuilt partition effects");
    Ok(effect_count)
}

/// Pending invocations start again; running attempts were handed out before the restart, so
/// they fail and consume a retry (plan D68).
fn rebuild_invocations(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
    interrupted: &mut BTreeMap<RunLocation, (FlowAddress, Vec<InterruptedAttempt>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::ActiveWork);
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, _) = parse_run_item_index_key(partition, IndexKind::ActiveWork, &key)?;
        let Some(record) = read_run_record(reader, run)? else {
            continue;
        };
        let run_attempt = record.current_attempt;
        let flow = FlowAddress {
            tenant_id: TenantId(record.tenant_id),
            flow_id: record.flow_id.clone(),
        };
        let mut effects = Vec::new();
        let mut running = Vec::new();
        for step_execution in read_step_executions(reader, run)? {
            let Some(invocation) = step_execution.invocation.clone() else {
                continue;
            };
            let key = StepInvocationKey {
                step_execution_id: step_execution.step_execution_id.clone(),
                method: invocation.method,
            };
            let is_queued = invocation.phase == StepInvocationPhase::Pending as i32
                && dispatch_queue_entry(
                    partition,
                    &record,
                    run.flow_hash,
                    run.run_id,
                    &step_execution,
                )
                .map(|entry| dispatch_queue_key(&entry))
                .map(|key| reader.get(ColumnFamily::PartitionIndex, &key))
                .transpose()?
                .flatten()
                .is_some();
            // A queued attempt reaches matching through Heads only.
            if invocation.phase == StepInvocationPhase::Pending as i32 && !is_queued {
                effects.push(ApplyEffect::InvocationPending {
                    run_id: run.run_id,
                    run_attempt,
                    invocation: key,
                    attempt: invocation.attempt,
                });
            } else if invocation.phase == StepInvocationPhase::Running as i32 {
                running.push(InterruptedAttempt {
                    key: MethodAttemptKey::new(run.run_id, run_attempt, &key, invocation.attempt),
                    task_id: invocation.task_id.clone(),
                    durability: pinned_durability(&invocation),
                    pull_routing: invocation.pull_routing.clone(),
                });
            }
        }
        if !running.is_empty() {
            interrupted
                .entry(run)
                .or_insert_with(|| (flow.clone(), Vec::new()))
                .1
                .extend(running);
        }
        add_effects(work, run, flow, effects);
    }
    Ok(())
}

/// A pending close without outbox entries waited for RPCs of a previous owner; none remain.
fn rebuild_pending_close_checks(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::ActiveWork);
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, _) = parse_run_item_index_key(partition, IndexKind::ActiveWork, &key)?;
        let Some(record) = read_run_record(reader, run)? else {
            continue;
        };
        if record.pending_close.is_none() {
            continue;
        }
        let outbox_prefix =
            run_table_prefix(run.flow_hash, run.run_id, RunTable::AttributeSyncOutbox);
        let (start, end) = prefix_range(&outbox_prefix);
        if !reader.scan(ColumnFamily::Flow, &start, &end, 1)?.is_empty() {
            continue;
        }
        let Some((flow, _)) = flow_of_run(reader, run)? else {
            continue;
        };
        let effect = ApplyEffect::PendingCloseHeldByRpcs { run_id: run.run_id };
        add_effects(work, run, flow, vec![effect]);
    }
    Ok(())
}

fn rebuild_outbox_messages(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::OutboxPending);
    let mut message_ids: BTreeMap<RunLocation, Vec<Vec<u8>>> = BTreeMap::new();
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, message_id) =
            parse_run_item_index_key(partition, IndexKind::OutboxPending, &key)?;
        message_ids
            .entry(run)
            .or_default()
            .push(message_id.to_vec());
    }
    for (run, message_ids) in message_ids {
        if let Some((flow, _)) = flow_of_run(reader, run)? {
            let effect = ApplyEffect::OutboxMessagesWritten {
                run_id: run.run_id,
                message_ids,
            };
            add_effects(work, run, flow, vec![effect]);
        }
    }
    Ok(())
}

fn rebuild_hard_delete_deletions(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::HardDeletePending);
    let mut object_ids: BTreeMap<RunLocation, Vec<String>> = BTreeMap::new();
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, object_id) =
            parse_run_item_index_key(partition, IndexKind::HardDeletePending, &key)?;
        object_ids
            .entry(run)
            .or_default()
            .push(String::from_utf8_lossy(object_id).into_owned());
    }
    for (run, object_ids) in object_ids {
        if let Some((flow, _)) = flow_of_run(reader, run)? {
            let effect = ApplyEffect::HardDeleteObjectsPending {
                run_id: run.run_id,
                object_ids,
            };
            add_effects(work, run, flow, vec![effect]);
        }
    }
    Ok(())
}

/// Runs with SEALED history segments: a previous owner may have stopped before acknowledging
/// them, and a takeover or snapshot restore finds them only here.
fn rebuild_history_uploads(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::HistoryUploadPending);
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, _) = parse_run_item_index_key(partition, IndexKind::HistoryUploadPending, &key)?;
        if let Some((flow, _)) = flow_of_run(reader, run)?
            && let Some(first_seq) = oldest_sealed_first_seq(reader, run)?
        {
            let effect = ApplyEffect::HistorySegmentSealed {
                run_id: run.run_id,
                first_seq,
            };
            add_effects(work, run, flow, vec![effect]);
        }
    }
    Ok(())
}

/// Runs whose delete switch is on and whose EXPIRED history segments keep their objects. Apply
/// keeps no index row for a run whose switch is off, so such runs start no work.
fn rebuild_history_object_deletions(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::HistoryObjectDeletePending);
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, _) =
            parse_run_item_index_key(partition, IndexKind::HistoryObjectDeletePending, &key)?;
        if let Some((flow, _)) = flow_of_run(reader, run)? {
            let effect = ApplyEffect::HistorySegmentsExpired { run_id: run.run_id };
            add_effects(work, run, flow, vec![effect]);
        }
    }
    Ok(())
}

/// Runs with pending local history cleanup, which a previous owner may have been waiting for.
fn rebuild_history_local_cleanups(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::HistoryLocalCleanupPending);
    for (key, _) in scan_all(reader, ColumnFamily::PartitionIndex, &prefix)? {
        let (run, _) =
            parse_run_item_index_key(partition, IndexKind::HistoryLocalCleanupPending, &key)?;
        if let Some((flow, _)) = flow_of_run(reader, run)? {
            let effect = ApplyEffect::HistoryLocalCleanupScheduled { run_id: run.run_id };
            add_effects(work, run, flow, vec![effect]);
        }
    }
    Ok(())
}

/// Runs whose retention expired and whose purge started before the restart.
fn rebuild_run_purges(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
) -> Result<(), EffectError> {
    let prefix = partition_index_prefix(partition, IndexKind::Retention);
    let end = match last_command_timestamp_micros(reader, partition)? {
        Some(watermark) => {
            let delete_at_bound = watermark.saturating_add(RETENTION_REBUILD_MARGIN_MICROS);
            prefix_successor(&[&prefix[..], &ordered_timestamp_bytes(delete_at_bound)].concat())
        }
        None => prefix_successor(&prefix),
    };
    for (key, _) in scan_range(reader, ColumnFamily::PartitionIndex, &prefix, &end)? {
        let (_, run) = parse_retention_index_key(partition, &key)?;
        let Some(run_record) = read_run_record(reader, run)? else {
            continue;
        };
        if !run_record.is_purging {
            continue;
        }
        let flow = FlowAddress {
            tenant_id: TenantId(run_record.tenant_id),
            flow_id: run_record.flow_id,
        };
        let effect = ApplyEffect::RunPurgeRequested { run_id: run.run_id };
        add_effects(work, run, flow, vec![effect]);
    }
    Ok(())
}

/// Returns the partition's command-time watermark, or `None` when the partition has none.
///
/// A missing PartitionMeta row and a non-positive timestamp both return `None`.
fn last_command_timestamp_micros(
    reader: &dyn FlowStateReader,
    partition: PartitionId,
) -> Result<Option<i64>, EffectError> {
    let key = partition_meta_key(partition);
    let Some(bytes) = reader.get(ColumnFamily::PartitionMeta, &key)? else {
        return Ok(None);
    };
    let meta: PartitionMeta = decode_row("PartitionMeta", &key, &bytes)?;
    Ok((meta.last_command_timestamp_micros > 0).then_some(meta.last_command_timestamp_micros))
}

/// Returns the run's Flow and current run attempt, or `None` when the run is gone.
fn flow_of_run(
    reader: &dyn FlowStateReader,
    run: RunLocation,
) -> Result<Option<(FlowAddress, u32)>, EffectError> {
    Ok(read_run_record(reader, run)?.map(|record| {
        (
            FlowAddress {
                tenant_id: TenantId(record.tenant_id),
                flow_id: record.flow_id,
            },
            record.current_attempt,
        )
    }))
}

fn add_effects(
    work: &mut BTreeMap<RunLocation, (FlowAddress, Vec<ApplyEffect>)>,
    run: RunLocation,
    flow: FlowAddress,
    effects: Vec<ApplyEffect>,
) {
    if effects.is_empty() {
        return;
    }
    work.entry(run)
        .or_insert_with(|| (flow, Vec::new()))
        .1
        .extend(effects);
}
