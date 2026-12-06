// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use dexzd_keyspace::row_keys::{outbox_key, prefix_range, run_item_index_key};
use dexzd_keyspace::{ColumnFamily, IndexKind, RunId};
use dexzd_protocol::dex::{
    ActiveStepSearchMode, ExecuteMethodFailurePolicy, FlowConfig, FlowResult, FlowTimeoutPolicy,
    InvokeWaitForMethodResponse, StepCompletionOutput, StepDurability, SubFlowCondition,
    SubFlowOptions, SubFlowReusePolicy, WorkerTarget,
};
use dexzd_protocol::dexzd::v1::{
    ChildFlowCompletedMessage, ChildFlowStartMessage, ChildFlowTerminateMessage, CrossFlowEndpoint,
    OutboxAckCommand, OutboxRecord, OutboxRetentionTimerId, ParentFlowReference, RunRecord,
    StepExecutionRecord, StoredValue, TimerId, flow_command, outbox_record,
    step_method_completed_command, timer_id,
};
use dexzd_protocol::task_queue_names::{overridden_task_queue, registered_task_queue_name_error};

use crate::ApplyEffect;
use crate::ApplyError;
use crate::command_handlers::command_replies::ok_reply;
use crate::command_handlers::run_cursor::{HistoryKind, RunCursor};
use crate::command_handlers::{CommandScope, HandlerResult};
use crate::state_access::{FlowTransaction, RunRows};
use crate::steps::arm_timer;
use crate::values::{
    ValueHolder, ValueRejection, complete_worker_value, load_stored_value, release_stored_value,
};

const OUTBOX_RETENTION_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
const CHILD_START_MESSAGE_KIND: u8 = 1;
const CHILD_COMPLETED_MESSAGE_KIND: u8 = 2;
const CHILD_TERMINATE_MESSAGE_KIND: u8 = 3;
/// Restarted child starts share the start kind, so child reports acknowledge them, but not the
/// indexes of SubFlow conditions.
const RESTARTED_CHILD_START_INDEX_BASE: u64 = 1 << 48;
/// Close reason of a child run that a parent's time travel abandoned.
const CHILD_TERMINATE_REASON: &str = "terminated by the parent's time travel";

/// Writes one complete child-start message per SubFlow condition.
pub(crate) fn start_child_flows(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    scope: &CommandScope<'_>,
    step_execution_id: &str,
    sub_flow_conditions: &[SubFlowCondition],
    child_ids: &[String],
) -> Result<Result<(), ValueRejection>, ApplyError> {
    if child_ids.len() != sub_flow_conditions.len() {
        return Err(ApplyError::InvariantViolation {
            detail: "SubFlow condition and child ID counts differ".to_owned(),
        });
    }
    validate_child_start_conditions(cursor.record.flow_config.as_ref(), sub_flow_conditions)
        .map_err(|detail| ApplyError::InvariantViolation { detail })?;
    // Rebuild output discards run-scoped outbox writes; transient references may already be collected.
    if scope.is_history_rebuild() {
        return Ok(Ok(()));
    }
    let (mut attribute_offset, references) = match scope.command.command.as_ref() {
        Some(flow_command::Command::StepMethodCompleted(command)) => {
            match command.response.as_ref() {
                Some(step_method_completed_command::Response::WaitFor(response)) => (
                    response.upsert_attributes.len(),
                    command.hard_delete_objects.as_slice(),
                ),
                _ => (0, &[][..]),
            }
        }
        _ => (0, &[][..]),
    };
    for (condition_index, condition) in sub_flow_conditions.iter().enumerate() {
        let attribute_count = condition
            .options
            .as_ref()
            .map_or(0, |options| options.attributes.len());
        let hard_delete_objects = references
            .iter()
            .filter_map(|reference| {
                let index = reference.write_index as usize;
                (index >= attribute_offset && index < attribute_offset + attribute_count).then(
                    || {
                        let mut reference = reference.clone();
                        reference.write_index = u32::try_from(index - attribute_offset)
                            .expect("SubFlow Attribute index fits u32");
                        reference
                    },
                )
            })
            .collect();
        attribute_offset += attribute_count;
        let sub_flow_index =
            i32::try_from(condition_index).expect("SubFlow condition count fits a signed index");
        let child_flow_id = child_ids[condition_index].clone();
        let message_id = message_id(
            CHILD_START_MESSAGE_KIND,
            cursor.seq,
            u64::try_from(condition_index).expect("SubFlow condition count fits a u64 index"),
        );
        let mut complete_condition = condition.clone();
        if let Some(value) = condition.step_input.as_ref() {
            let complete = match complete_worker_value(
                transaction,
                cursor.rows,
                cursor.value_limits(),
                value,
            )? {
                Ok(complete) => complete,
                Err(rejection) => return Ok(Err(rejection)),
            };
            complete_condition.step_input = Some(complete);
        }
        if let Some(options) = complete_condition.options.as_mut() {
            for write in &mut options.attributes {
                if let Some(value) = write.value.as_ref() {
                    let complete = match complete_worker_value(
                        transaction,
                        cursor.rows,
                        cursor.value_limits(),
                        value,
                    )? {
                        Ok(complete) => complete,
                        Err(rejection) => return Ok(Err(rejection)),
                    };
                    write.value = Some(complete);
                }
            }
        }
        let parent = ParentFlowReference {
            parent: Some(CrossFlowEndpoint {
                tenant_id: scope.tenant_id.0,
                flow_id: scope.flow_id().to_owned(),
                run_id: cursor.run_id().as_bytes().to_vec(),
                run_attempt: cursor.attempt(),
            }),
            step_execution_id: step_execution_id.to_owned(),
            sub_flow_index,
            condition_id: condition.condition_id.clone(),
        };
        let request_id = child_start_request_id(
            cursor.run_id(),
            cursor.attempt(),
            step_execution_id,
            sub_flow_index,
        );
        let flow_config = effective_flow_config(
            cursor.record.flow_config.as_ref(),
            condition
                .options
                .as_ref()
                .and_then(|options| options.flow_config_override.as_ref()),
        );
        write_outbox(
            transaction,
            cursor,
            message_id,
            CrossFlowEndpoint {
                tenant_id: scope.tenant_id.0,
                flow_id: child_flow_id.clone(),
                run_id: Vec::new(),
                run_attempt: 0,
            },
            outbox_record::Payload::ChildStart(ChildFlowStartMessage {
                child_flow_id: child_flow_id.clone(),
                condition: Some(complete_condition),
                flow_config: Some(flow_config),
                request_id,
                parent: Some(parent),
                hard_delete_objects,
            }),
            Vec::new(),
        );
    }
    Ok(Ok(()))
}

/// Returns the start request ID a parent run attempt uses for the child of one SubFlow condition.
pub(crate) fn child_start_request_id(
    parent_run_id: RunId,
    parent_run_attempt: u32,
    step_execution_id: &str,
    sub_flow_index: i32,
) -> String {
    format!("{parent_run_id}:{parent_run_attempt}:{step_execution_id}:{sub_flow_index}")
}

/// Writes the restart of a child from its original `start` under the current run attempt.
/// History rebuild writes nothing.
pub(crate) fn write_restarted_child_start(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    scope: &CommandScope<'_>,
    restart_index: u64,
    parent: ParentFlowReference,
    start: &ChildFlowStartMessage,
) {
    if scope.is_history_rebuild() {
        return;
    }
    let child_flow_id = start.child_flow_id.clone();
    let request_id = child_start_request_id(
        cursor.run_id(),
        cursor.attempt(),
        &parent.step_execution_id,
        parent.sub_flow_index,
    );
    write_outbox(
        transaction,
        cursor,
        message_id(
            CHILD_START_MESSAGE_KIND,
            cursor.seq,
            RESTARTED_CHILD_START_INDEX_BASE + restart_index,
        ),
        CrossFlowEndpoint {
            tenant_id: scope.tenant_id.0,
            flow_id: child_flow_id.clone(),
            run_id: Vec::new(),
            run_attempt: 0,
        },
        outbox_record::Payload::ChildStart(ChildFlowStartMessage {
            child_flow_id,
            condition: Some(restarted_child_condition(start)),
            flow_config: start.flow_config.clone(),
            request_id,
            parent: Some(parent),
            hard_delete_objects: Vec::new(),
        }),
        Vec::new(),
    );
}

/// Returns the condition of `start` with the reuse policy that restarts its child.
pub(crate) fn restarted_child_condition(start: &ChildFlowStartMessage) -> SubFlowCondition {
    let mut condition = start.condition.clone().unwrap_or_default();
    condition
        .options
        .get_or_insert_with(SubFlowOptions::default)
        .reuse_policy = SubFlowReusePolicy::AlwaysRestart as i32;
    condition
}

/// Writes the message that terminates the child run reporting to `parent`. History rebuild
/// writes nothing.
pub(crate) fn write_child_terminate(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    scope: &CommandScope<'_>,
    terminate_index: u64,
    child_flow_id: &str,
    parent: ParentFlowReference,
) {
    if scope.is_history_rebuild() {
        return;
    }
    write_outbox(
        transaction,
        cursor,
        message_id(CHILD_TERMINATE_MESSAGE_KIND, cursor.seq, terminate_index),
        CrossFlowEndpoint {
            tenant_id: scope.tenant_id.0,
            flow_id: child_flow_id.to_owned(),
            run_id: Vec::new(),
            run_attempt: 0,
        },
        outbox_record::Payload::ChildTerminate(ChildFlowTerminateMessage {
            child_flow_id: child_flow_id.to_owned(),
            parent: Some(parent),
            reason: CHILD_TERMINATE_REASON.to_owned(),
        }),
        Vec::new(),
    );
}

fn effective_flow_config(
    parent: Option<&FlowConfig>,
    override_config: Option<&FlowConfig>,
) -> FlowConfig {
    let mut effective = parent.cloned().unwrap_or_default();
    if let Some(overrides) = override_config {
        if overrides.active_step_search_mode.is_some() {
            effective.active_step_search_mode = overrides.active_step_search_mode;
        }
        if overrides.step_durability.is_some() {
            effective.step_durability = overrides.step_durability;
        }
        if let Some(target) = &overrides.worker_target {
            // An empty task queue keeps the parent's; "dex.default" selects the default.
            let parent_task_queue = effective
                .worker_target
                .as_ref()
                .map_or("", |parent| parent.task_queue.as_str());
            effective.worker_target = Some(WorkerTarget {
                is_pull_mode: target.is_pull_mode,
                task_queue: overridden_task_queue(parent_task_queue, &target.task_queue),
            });
        }
        if overrides.attribute_store_names.is_some() {
            effective
                .attribute_store_names
                .clone_from(&overrides.attribute_store_names);
        }
        if overrides.history_window_events.is_some() {
            effective.history_window_events = overrides.history_window_events;
        }
        if overrides.delete_expired_history_objects.is_some() {
            effective.delete_expired_history_objects = overrides.delete_expired_history_objects;
        }
        if overrides.offload_history.is_some() {
            effective.offload_history = overrides.offload_history;
        }
    }
    effective
}

/// Returns why `step` may not start the SubFlows its WaitFor result registers, or `None`.
///
/// A Step type containing `-` cannot start SubFlows.
pub(crate) fn sub_flow_step_type_error(
    scope: &CommandScope<'_>,
    step: &StepExecutionRecord,
    response: &step_method_completed_command::Response,
) -> Option<String> {
    // Recorded results that older binaries accepted replay as recorded.
    if scope.is_replay || !step.step_type.contains('-') {
        return None;
    }
    let step_method_completed_command::Response::WaitFor(wait_response) = response else {
        return None;
    };
    sub_flow_start_step_type_rejection(&step.step_type, wait_response)
}

/// Returns why a Step of `step_type` may not start the SubFlows that `wait_response` registers,
/// or `None` when it starts none or its type has no `-`.
///
/// The engine rejects such a result before proposing it; apply keeps its check for older logs.
pub fn sub_flow_start_step_type_rejection(
    step_type: &str,
    wait_response: &InvokeWaitForMethodResponse,
) -> Option<String> {
    let starts_sub_flows = wait_response
        .waiting_condition
        .as_ref()
        .is_some_and(|condition| !condition.sub_flow_conditions.is_empty());
    (starts_sub_flows && step_type.contains('-')).then(|| {
        format!(
            "Step type {:?} contains \"-\" and cannot start SubFlows: the child Flow ID joins the \
             parent Flow ID, Step execution ID, and SubFlow index with \"-\", so a dash makes it \
             ambiguous. Rename the Step type.",
            step_type
        )
    })
}

pub(crate) fn validate_child_start_conditions(
    parent_config: Option<&FlowConfig>,
    conditions: &[SubFlowCondition],
) -> Result<(), String> {
    let parent_config = parent_config.ok_or("SubFlow start requires the parent FlowConfig")?;
    for (index, condition) in conditions.iter().enumerate() {
        let expected_index =
            i32::try_from(index).expect("SubFlow condition count fits a signed index");
        let flow_config = effective_flow_config(
            Some(parent_config),
            condition
                .options
                .as_ref()
                .and_then(|options| options.flow_config_override.as_ref()),
        );
        validate_child_start_parameters(condition, &flow_config, expected_index)
            .map_err(|detail| format!("SubFlow condition at index {index}: {detail}"))?;
    }
    Ok(())
}

pub(crate) fn validate_child_start_parameters(
    condition: &SubFlowCondition,
    flow_config: &FlowConfig,
    expected_index: i32,
) -> Result<(), String> {
    if condition.sub_flow_index != expected_index {
        return Err(format!(
            "unstable index {} (expected {expected_index})",
            condition.sub_flow_index
        ));
    }
    if condition.sub_flow_type.is_empty() || condition.start_step_type.is_empty() {
        return Err("Flow and starting Step types are required".to_owned());
    }
    if ['/', '$', ':']
        .iter()
        .any(|character| condition.start_step_type.contains(*character))
    {
        return Err("starting Step type contains a reserved character".to_owned());
    }
    let options = condition.options.as_ref().cloned().unwrap_or_default();
    if options.flow_start_delay_seconds < 0 {
        return Err("SubFlow start delay must be non-negative".to_owned());
    }
    if options.flow_start_delay_seconds > 0 {
        return Err("SubFlow start delay is unsupported".to_owned());
    }
    if options.retry_policy.is_some() {
        return Err("SubFlow Flow retry policy is unsupported".to_owned());
    }
    if SubFlowReusePolicy::try_from(options.reuse_policy).is_err() {
        return Err("unknown SubFlow reuse policy".to_owned());
    }
    let timeout_policy =
        resolved_timeout_policy(options.flow_timeout_seconds, options.flow_timeout_policy)?;
    if let Some(handler) = options.timeout_handler_options.as_ref() {
        if options.flow_timeout_seconds <= 0 || timeout_policy != FlowTimeoutPolicy::Handler {
            return Err(
                "Flow timeout handler options require the Handler policy and a positive timeout"
                    .to_owned(),
            );
        }
        if handler.method_timeout_seconds < 0 {
            return Err("Flow timeout handler method timeout must be non-negative".to_owned());
        }
        if handler.heartbeat_timeout_seconds < 0 {
            return Err("Flow timeout handler heartbeat timeout must be non-negative".to_owned());
        }
        if ExecuteMethodFailurePolicy::try_from(handler.failure_policy).is_err() {
            return Err("unknown Flow timeout handler failure policy".to_owned());
        }
        if handler.failure_policy == ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32
            && handler.failure_proceed_step_type.is_empty()
        {
            return Err("Flow timeout handler proceed policy requires a failure target".to_owned());
        }
        if handler.failure_policy != ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32
            && (!handler.failure_proceed_step_type.is_empty()
                || handler.failure_proceed_step_options.is_some())
        {
            return Err(
                "Flow timeout handler failure target requires the proceed policy".to_owned(),
            );
        }
    }
    validate_effective_flow_config(flow_config)
}

fn resolved_timeout_policy(timeout_seconds: i32, policy: i32) -> Result<FlowTimeoutPolicy, String> {
    if timeout_seconds < 0 {
        return Err("flow timeout must be non-negative".to_owned());
    }
    let policy = FlowTimeoutPolicy::try_from(policy)
        .map_err(|_| "unknown flow timeout policy".to_owned())?;
    if timeout_seconds == 0 && policy != FlowTimeoutPolicy::Unspecified {
        return Err("flow timeout policy requires a positive timeout".to_owned());
    }
    if timeout_seconds > 0 && policy == FlowTimeoutPolicy::Unspecified {
        return Ok(FlowTimeoutPolicy::Fail);
    }
    Ok(policy)
}

fn validate_effective_flow_config(flow_config: &FlowConfig) -> Result<(), String> {
    if flow_config
        .history_window_events
        .is_some_and(|window_events| window_events <= 0)
    {
        return Err("FlowConfig history window must be positive".to_owned());
    }
    if flow_config
        .active_step_search_mode
        .is_some_and(|value| ActiveStepSearchMode::try_from(value).is_err())
        || flow_config
            .step_durability
            .is_some_and(|value| StepDurability::try_from(value).is_err())
    {
        return Err("FlowConfig has an unknown enum value".to_owned());
    }
    let Some(target) = flow_config.worker_target.as_ref() else {
        return Err("SubFlow requires a pull Worker target".to_owned());
    };
    if !target.is_pull_mode {
        return Err("SubFlow requires a pull Worker target".to_owned());
    }
    if let Some(reason) = registered_task_queue_name_error(&target.task_queue) {
        return Err(format!(
            "SubFlow task queue {:?} is invalid: {reason}",
            target.task_queue
        ));
    }
    Ok(())
}

pub(crate) fn write_outbox(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    message_id: Vec<u8>,
    target: CrossFlowEndpoint,
    payload: outbox_record::Payload,
    held_values: Vec<StoredValue>,
) {
    let flow_hash = cursor.rows.flow_hash;
    let run_id = cursor.run_id();
    transaction.put_message(
        ColumnFamily::Flow,
        outbox_key(flow_hash, run_id, &message_id),
        &OutboxRecord {
            message_id: message_id.clone(),
            target: Some(target),
            payload: Some(payload),
            written_seq: cursor.seq,
            acknowledged_at_micros: 0,
            held_values,
        },
    );
    transaction.put(
        ColumnFamily::PartitionIndex,
        run_item_index_key(
            transaction.context().partition,
            IndexKind::OutboxPending,
            flow_hash,
            run_id,
            &message_id,
        ),
        Vec::new(),
    );
    cursor.add_effect(ApplyEffect::OutboxMessagesWritten {
        run_id,
        message_ids: vec![message_id],
    });
}

pub(crate) fn message_id(kind: u8, run_seq: u64, index: u64) -> Vec<u8> {
    let index_bytes = index.to_be_bytes();
    assert_eq!(index_bytes[0], 0, "outbox index fits 56 bits");
    let mut bytes = Vec::with_capacity(16);
    bytes.push(kind);
    bytes.extend_from_slice(&run_seq.to_be_bytes());
    bytes.extend_from_slice(&index_bytes[1..]);
    bytes
}

/// Reports every terminal status, including termination, to each attached parent.
pub(crate) fn report_child_closed(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    _scope: &CommandScope<'_>,
) -> Result<(), ApplyError> {
    let Some(original_parent) = cursor.record.parent.clone() else {
        return Ok(());
    };
    if cursor
        .record
        .close
        .as_ref()
        .is_some_and(|close| close.is_reported_to_parent)
    {
        return Ok(());
    }
    let mut parents = vec![original_parent];
    for parent in &cursor.record.attached_parents {
        if !parents.contains(parent) {
            parents.push(parent.clone());
        }
    }
    for (index, parent) in parents.into_iter().enumerate() {
        report_terminal_to_parent(
            transaction,
            cursor,
            parent,
            u64::try_from(index).expect("attached parent count fits a u64 index"),
        )?;
    }
    if let Some(close) = cursor.record.close.as_mut() {
        close.is_reported_to_parent = true;
    }
    Ok(())
}

pub(crate) fn report_terminal_to_parent(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    parent: ParentFlowReference,
    index: u64,
) -> Result<(), ApplyError> {
    let Some(target) = parent.parent.clone() else {
        return Err(ApplyError::InvariantViolation {
            detail: "child parent reference has no endpoint".to_owned(),
        });
    };
    let result = closed_run_flow_result(transaction, cursor.rows, &cursor.record)?;
    write_outbox(
        transaction,
        cursor,
        message_id(CHILD_COMPLETED_MESSAGE_KIND, cursor.seq, index),
        target,
        outbox_record::Payload::ChildCompleted(ChildFlowCompletedMessage {
            child_flow_id: cursor.record.flow_id.clone(),
            child_run_id: cursor.run_id().as_bytes().to_vec(),
            child_run_attempt: cursor.attempt(),
            result: Some(result),
            parent: Some(parent),
        }),
        Vec::new(),
    );
    Ok(())
}

/// Returns the result a closed run reports to its parents, with complete output values.
///
/// Returns an error when a stored output has no value row.
pub(crate) fn closed_run_flow_result(
    transaction: &FlowTransaction<'_>,
    rows: RunRows,
    record: &RunRecord,
) -> Result<FlowResult, ApplyError> {
    let close = record.close.clone().unwrap_or_default();
    let mut results = Vec::with_capacity(close.results.len());
    for output in &close.results {
        let complete = output
            .completed_step_output
            .as_ref()
            .map(|stored| {
                load_stored_value(transaction, rows, stored)?.ok_or_else(|| {
                    ApplyError::InvariantViolation {
                        detail: "stored child output has no value row".to_owned(),
                    }
                })
            })
            .transpose()?;
        results.push(StepCompletionOutput {
            completed_step_type: output.completed_step_type.clone(),
            completed_step_execution_id: output.completed_step_execution_id.clone(),
            completed_step_output: complete,
        });
    }
    Ok(FlowResult {
        flow_status: record.status,
        results,
        error_type: close.error_type,
        error_message: close.error_message,
    })
}

pub(crate) fn apply_outbox_ack(
    transaction: &mut FlowTransaction<'_>,
    mut cursor: RunCursor,
    scope: &CommandScope<'_>,
    command: &OutboxAckCommand,
) -> Result<HandlerResult, ApplyError> {
    let mut changed = false;
    for message_id in &command.message_ids {
        let key = outbox_key(cursor.rows.flow_hash, cursor.run_id(), message_id);
        let Some(record): Option<OutboxRecord> =
            transaction.get_message(ColumnFamily::Flow, &key, "outbox")?
        else {
            continue;
        };
        if record.acknowledged_at_micros != 0 {
            continue;
        }
        acknowledge_outbox_record(transaction, &mut cursor, scope, message_id, record);
        changed = true;
    }
    if !changed {
        return Ok(HandlerResult::Rejected(ok_reply()));
    }
    Ok(HandlerResult::Applied(cursor.finish(
        transaction,
        scope,
        ok_reply(),
        HistoryKind::BOOKKEEPING,
    )?))
}

/// Returns the parent references of the run's unacknowledged child starts. It reads only the
/// pending child-start index, not the whole outbox.
///
/// Returns an error when a pending index entry has no outbox row.
pub(crate) fn pending_child_start_parents(
    transaction: &FlowTransaction<'_>,
    rows: RunRows,
) -> Result<Vec<ParentFlowReference>, ApplyError> {
    let pending_prefix = run_item_index_key(
        transaction.context().partition,
        IndexKind::OutboxPending,
        rows.flow_hash,
        rows.run_id,
        &[CHILD_START_MESSAGE_KIND],
    );
    let message_id_offset = pending_prefix.len() - 1;
    let (start, end) = prefix_range(&pending_prefix);
    let mut parents = Vec::new();
    for (pending_key, _) in
        transaction.scan(ColumnFamily::PartitionIndex, &start, &end, usize::MAX)?
    {
        let key = outbox_key(
            rows.flow_hash,
            rows.run_id,
            &pending_key[message_id_offset..],
        );
        let record: OutboxRecord = transaction
            .get_message(ColumnFamily::Flow, &key, "outbox")?
            .ok_or_else(|| ApplyError::InvariantViolation {
                detail: "pending outbox index has no outbox row".to_owned(),
            })?;
        if let Some(outbox_record::Payload::ChildStart(start)) = record.payload
            && let Some(parent) = start.parent
        {
            parents.push(parent);
        }
    }
    Ok(parents)
}

/// Acknowledges pending child starts carrying exactly `parent`; the child's report proves
/// delivery, so its purge cannot precede redelivery.
pub(crate) fn acknowledge_child_starts_of_reporting_child(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    scope: &CommandScope<'_>,
    parent: &ParentFlowReference,
) -> Result<(), ApplyError> {
    // History rebuild discards run-scoped outbox writes.
    if scope.is_history_rebuild() {
        return Ok(());
    }
    let pending_prefix = run_item_index_key(
        transaction.context().partition,
        IndexKind::OutboxPending,
        cursor.rows.flow_hash,
        cursor.run_id(),
        &[CHILD_START_MESSAGE_KIND],
    );
    let message_id_offset = pending_prefix.len() - 1;
    let (start, end) = prefix_range(&pending_prefix);
    let pending_keys = transaction.scan(ColumnFamily::PartitionIndex, &start, &end, usize::MAX)?;
    for (pending_key, _) in pending_keys {
        let message_id = &pending_key[message_id_offset..];
        let key = outbox_key(cursor.rows.flow_hash, cursor.run_id(), message_id);
        let record: OutboxRecord = transaction
            .get_message(ColumnFamily::Flow, &key, "outbox")?
            .ok_or_else(|| ApplyError::InvariantViolation {
                detail: "pending outbox index has no outbox row".to_owned(),
            })?;
        let is_start_for_parent = record.acknowledged_at_micros == 0
            && matches!(
                record.payload.as_ref(),
                Some(outbox_record::Payload::ChildStart(start))
                    if start.parent.as_ref() == Some(parent)
            );
        if is_start_for_parent {
            acknowledge_outbox_record(transaction, cursor, scope, message_id, record);
        }
    }
    Ok(())
}

/// Marks one unacknowledged outbox row acknowledged and arms its retention timer.
fn acknowledge_outbox_record(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    scope: &CommandScope<'_>,
    message_id: &[u8],
    mut record: OutboxRecord,
) {
    if let Some(outbox_record::Payload::ChildStart(start)) = record.payload.as_mut() {
        for object in start.hard_delete_objects.drain(..) {
            crate::command_handlers::flow_data::schedule_hard_delete(transaction, cursor, object);
        }
    }
    record.acknowledged_at_micros = scope.now_micros;
    transaction.put_message(
        ColumnFamily::Flow,
        outbox_key(cursor.rows.flow_hash, cursor.run_id(), message_id),
        &record,
    );
    transaction.delete(
        ColumnFamily::PartitionIndex,
        run_item_index_key(
            transaction.context().partition,
            IndexKind::OutboxPending,
            cursor.rows.flow_hash,
            cursor.run_id(),
            message_id,
        ),
    );
    arm_timer(
        transaction,
        cursor,
        &TimerId {
            run_attempt: 0,
            kind: Some(timer_id::Kind::OutboxRetention(OutboxRetentionTimerId {
                message_id: message_id.to_vec(),
            })),
        },
        scope.now_micros.saturating_add(OUTBOX_RETENTION_MICROS),
    );
}

pub(crate) fn on_outbox_retention_fired(
    transaction: &mut FlowTransaction<'_>,
    cursor: &mut RunCursor,
    timer: &OutboxRetentionTimerId,
) -> Result<(), ApplyError> {
    let key = outbox_key(cursor.rows.flow_hash, cursor.run_id(), &timer.message_id);
    let Some(record): Option<OutboxRecord> =
        transaction.get_message(ColumnFamily::Flow, &key, "outbox")?
    else {
        return Ok(());
    };
    if record.acknowledged_at_micros == 0 {
        return Ok(());
    }
    for (index, stored) in record.held_values.iter().enumerate() {
        release_stored_value(
            transaction,
            cursor.rows,
            stored,
            &ValueHolder::OutboxMessage {
                message_id: timer.message_id.clone(),
                value_index: u32::try_from(index)
                    .expect("retained outbox value count fits a u32 index"),
            },
            cursor.seq,
        )?;
    }
    transaction.delete(ColumnFamily::Flow, key);
    Ok(())
}
