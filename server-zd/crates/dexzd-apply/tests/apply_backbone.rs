// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! End-to-end tests of the apply backbone over an in-memory state.

use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};

use dexzd_apply::values::load_for_wire;
use dexzd_apply::{
    ApplyContext, ApplyEffect, ApplyOutcome, FlowStateReader, StateReadError, StateRow, StateWrite,
    apply_flow_command, apply_staged_time_travel_for_test, is_unstaged_time_travel_for_test,
    stage_time_travel_for_test,
};
use dexzd_keyspace::row_keys::{
    hard_delete_current_key, hard_delete_pending_key, history_record_key, history_row_metadata_key,
    prefix_range, run_named_key, run_singleton_key, value_holder_key, value_row_key,
};
use dexzd_keyspace::{
    ColumnFamily, PartitionHasher, RunId, RunTable, TenantId, ValueId, ValueReference,
    parse_run_key, run_prefix, run_table_prefix,
};
use dexzd_protocol::dex::{
    ActionPermissionMappings, AttributeWrite, CloseDecision, CloseDecisionType,
    DispatchTaskErrorReason, ErrorSubStatus, ExecuteMethodFailurePolicy, FlowAlreadyStartedOptions,
    FlowResetType, FlowStartOptions, FlowStatus, FlowTimeoutHandlerOptions, FlowTimeoutPolicy,
    IdReusePolicy, InvokeExecuteMethodResponse, InvokeWaitForMethodResponse, Kv, ResetFlowRequest,
    RetryPolicy, SetAttributesRequest, StartFlowRequest, StepDecision, StepMethodFailure,
    StepMovement, StepOptions, StopFlowRequest, StopType, Value, WaitForMethodFailurePolicy,
    WorkerErrorResponse, WorkerTarget, flow_history_event, value,
};
use dexzd_protocol::dexzd::v1::{
    AttributeRecord, AttributesSetCommand, CommandReply, FlowCommand, FlowStartCommand,
    FlowStopCommand, FlowTimeoutTimerId, HardDeleteObjectRecord, HardDeleteObjectReference,
    HardDeleteObjectsDeletedCommand, HistoryRecord, HistoryRowMetadata, RetentionTimerId,
    RetryBackoffTimerId, RunPurgeCommand, RunRecord, RunSettings, RunStorageUsage,
    StepAttemptFailedCommand, StepAttemptFailureKind, StepAttemptHeartbeatCommand,
    StepAttemptInvalidResponseReason, StepAttemptStartedCommand, StepExecutionPhase,
    StepExecutionRecord, StepInvocationKey, StepInvocationPhase, StepMethod,
    StepMethodCompletedCommand, StoredValue, TimeTravelCommand, TimerId, TimersFiredCommand,
    ValueBirthRecord, ValueGarbageRecord, command_reply, flow_command::Command,
    step_attempt_heartbeat_command, step_method_completed_command, stored_value, timer_id,
};
use prost::Message;

#[path = "apply_backbone/attempt_handout.rs"]
mod attempt_handout;
#[path = "apply_backbone/close_results.rs"]
mod close_results;
#[path = "apply_backbone/dispatch_queue.rs"]
mod dispatch_queue;
#[path = "apply_backbone/flow_count_limits.rs"]
mod flow_count_limits;
#[path = "apply_backbone/retry_snapshots.rs"]
mod retry_snapshots;
#[path = "apply_backbone/run_state_limit.rs"]
mod run_state_limit;
#[path = "apply_backbone/start_flow_request_retry.rs"]
mod start_flow_request_retry;
#[path = "apply_backbone/time_travel_staging.rs"]
mod time_travel_staging;

#[derive(Clone, Default)]
struct MemoryState {
    rows: BTreeMap<(ColumnFamily, Vec<u8>), Vec<u8>>,
}

impl FlowStateReader for MemoryState {
    fn get(
        &self,
        column_family: ColumnFamily,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, StateReadError> {
        Ok(self.rows.get(&(column_family, key.to_vec())).cloned())
    }

    fn scan(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        limit: usize,
    ) -> Result<Vec<StateRow>, StateReadError> {
        Ok(self
            .rows
            .range((column_family, start.to_vec())..(column_family, end.to_vec()))
            .take(limit)
            .map(|((_, key), value)| (key.clone(), value.clone()))
            .collect())
    }
}

struct HistoryWorkCountingReader<'a> {
    state: &'a MemoryState,
    metadata_prefix: Vec<u8>,
    history_reads: Cell<usize>,
    metadata_scan_rows: Cell<usize>,
}

impl FlowStateReader for HistoryWorkCountingReader<'_> {
    fn get(
        &self,
        column_family: ColumnFamily,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, StateReadError> {
        if column_family == ColumnFamily::History {
            self.history_reads.set(self.history_reads.get() + 1);
        }
        self.state.get(column_family, key)
    }

    fn scan(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        limit: usize,
    ) -> Result<Vec<StateRow>, StateReadError> {
        let rows = self.state.scan(column_family, start, end, limit)?;
        if column_family == ColumnFamily::History {
            self.history_reads
                .set(self.history_reads.get() + rows.len());
        } else if column_family == ColumnFamily::Flow && start.starts_with(&self.metadata_prefix) {
            self.metadata_scan_rows
                .set(self.metadata_scan_rows.get() + rows.len());
        }
        Ok(rows)
    }
}

impl MemoryState {
    fn commit(&mut self, outcome: &ApplyOutcome) {
        for write in &outcome.writes {
            match write {
                StateWrite::Put {
                    column_family,
                    key,
                    value,
                } => {
                    self.rows
                        .insert((*column_family, key.clone()), value.clone());
                }
                StateWrite::Delete { column_family, key }
                | StateWrite::SingleDelete { column_family, key } => {
                    self.rows.remove(&(*column_family, key.clone()));
                }
                StateWrite::DeleteRange {
                    column_family,
                    start,
                    end,
                } => {
                    let doomed: Vec<_> = self
                        .rows
                        .range((*column_family, start.clone())..(*column_family, end.clone()))
                        .map(|(key, _)| key.clone())
                        .collect();
                    for key in doomed {
                        self.rows.remove(&key);
                    }
                }
            }
        }
    }
}

struct Harness {
    state: MemoryState,
    context: ApplyContext,
    now_micros: i64,
    flow_id: String,
    run_id: Vec<u8>,
    /// False while a test simulates storage totals that an older binary wrote.
    is_storage_recount_checked: bool,
    /// Superseded values whose value row a test removed, as offloading does; their birth and
    /// garbage rows stay.
    offloaded_value_ids: BTreeSet<(u64, u32)>,
}

const SECOND: i64 = 1_000_000;

impl Harness {
    fn new(flow_id: &str) -> Self {
        let hasher = PartitionHasher::new(&[7; 16], 1024).expect("valid partition hasher");
        let flow_hash = hasher.flow_hash(TenantId::DEFAULT, flow_id);
        Self {
            state: MemoryState::default(),
            context: ApplyContext {
                partition: hasher.partition_of(flow_hash),
                flow_hash,
            },
            now_micros: 1_800_000_000 * SECOND,
            flow_id: flow_id.to_owned(),
            run_id: Vec::new(),
            is_storage_recount_checked: true,
            offloaded_value_ids: BTreeSet::new(),
        }
    }

    fn command(&mut self, body: Command) -> FlowCommand {
        self.now_micros += 1000;
        FlowCommand {
            flow_id: self.flow_id.clone(),
            run_id: if matches!(body, Command::FlowStart(_)) {
                Vec::new()
            } else {
                self.run_id.clone()
            },
            expected_run_attempt: 0,
            epoch: 1,
            behavior_version: 1,
            proposed_at_micros: self.now_micros,
            command_id: vec![0; 16],
            tenant_id: 0,
            is_transactional_rpc_in_flight: false,
            command: Some(body),
        }
    }

    fn apply(&mut self, body: Command) -> ApplyOutcome {
        let command = self.command(body);
        self.apply_command(command)
    }

    /// Applies `command`; an unstaged TimeTravel is computed and staged first, as an owner does.
    fn apply_command(&mut self, command: FlowCommand) -> ApplyOutcome {
        if is_unstaged_time_travel_for_test(&command) {
            let staged = stage_time_travel_for_test(&self.context, &self.state, &command)
                .expect("time travel computes");
            return apply_staged_time_travel_for_test(staged, |staged_command| {
                self.apply_command(staged_command)
            });
        }
        let outcome =
            apply_flow_command(&self.context, &self.state, &command).expect("apply succeeds");
        let again =
            apply_flow_command(&self.context, &self.state, &command).expect("apply succeeds");
        assert_eq!(outcome.writes, again.writes, "apply must be deterministic");
        self.state.commit(&outcome);
        self.assert_dispatch_queue_invariant();
        if !self.run_id.is_empty() && !outcome.writes.is_empty() {
            if self.is_storage_recount_checked {
                assert_eq!(
                    self.run_record().storage.expect("run storage is accounted"),
                    self.recount_storage()
                );
            }
            self.assert_value_table_invariant();
        }
        outcome
    }

    fn apply_with_history_counts(&mut self, body: Command) -> (ApplyOutcome, usize, usize) {
        let command = self.command(body);
        let run_id = RunId::from_slice(&self.run_id).expect("started run");
        let reader = HistoryWorkCountingReader {
            state: &self.state,
            metadata_prefix: run_table_prefix(
                self.context.flow_hash,
                run_id,
                RunTable::HistoryRowMetadata,
            ),
            history_reads: Cell::new(0),
            metadata_scan_rows: Cell::new(0),
        };
        let outcome = apply_flow_command(&self.context, &reader, &command).expect("apply succeeds");
        let history_reads = reader.history_reads.get();
        let metadata_scan_rows = reader.metadata_scan_rows.get();
        let again =
            apply_flow_command(&self.context, &self.state, &command).expect("apply succeeds");
        assert_eq!(outcome.writes, again.writes, "apply must be deterministic");
        self.state.commit(&outcome);
        if !outcome.writes.is_empty() {
            assert_eq!(
                self.run_record().storage.expect("run storage is accounted"),
                self.recount_storage()
            );
            self.assert_value_table_invariant();
        }
        (outcome, history_reads, metadata_scan_rows)
    }

    fn start(&mut self, request: StartFlowRequest) -> ApplyOutcome {
        self.start_with_settings(request, settings())
    }

    fn start_with_settings(
        &mut self,
        request: StartFlowRequest,
        run_settings: RunSettings,
    ) -> ApplyOutcome {
        self.start_with_settings_and_timeout_policy(request, run_settings, FlowTimeoutPolicy::Fail)
    }

    fn start_with_timeout_policy(
        &mut self,
        request: StartFlowRequest,
        resolved_timeout_policy: FlowTimeoutPolicy,
    ) -> ApplyOutcome {
        self.start_with_settings_and_timeout_policy(request, settings(), resolved_timeout_policy)
    }

    fn start_with_settings_and_timeout_policy(
        &mut self,
        request: StartFlowRequest,
        run_settings: RunSettings,
        resolved_timeout_policy: FlowTimeoutPolicy,
    ) -> ApplyOutcome {
        let new_run_id = uuid::Uuid::now_v7().as_bytes().to_vec();
        let outcome = self.apply(Command::FlowStart(FlowStartCommand {
            new_run_id: new_run_id.clone(),
            request: Some(request),
            settings: Some(run_settings),
            resolved_timeout_policy: resolved_timeout_policy as i32,
            worker_target: Some(WorkerTarget {
                is_pull_mode: true,
                ..WorkerTarget::default()
            }),
            hard_delete_objects: Vec::new(),
            request_fingerprint: Vec::new(),
            ..FlowStartCommand::default()
        }));
        if let Some(command_reply::Reply::StartFlow(reply)) = &outcome.reply.reply
            && !reply.is_existing_run
        {
            self.run_id = reply.run_id.clone();
        }
        if !self.run_id.is_empty() && !outcome.writes.is_empty() {
            assert_eq!(
                self.run_record().storage.expect("run storage is accounted"),
                self.recount_storage()
            );
            self.assert_value_table_invariant();
        }
        outcome
    }

    fn run_record(&self) -> RunRecord {
        let run_id = RunId::from_slice(&self.run_id).expect("the harness has a run");
        let key = run_singleton_key(self.context.flow_hash, run_id, RunTable::RunRecord);
        let bytes = self
            .state
            .get(ColumnFamily::Flow, &key)
            .expect("memory reads never fail")
            .expect("the run record exists");
        RunRecord::decode(bytes.as_slice()).expect("the run record decodes")
    }

    fn set_max_run_state_bytes(&mut self, max_run_state_bytes: u64) {
        let run_id = RunId::from_slice(&self.run_id).expect("started run");
        let key = run_singleton_key(self.context.flow_hash, run_id, RunTable::RunRecord);
        let original = self
            .state
            .rows
            .get(&(ColumnFamily::Flow, key.clone()))
            .expect("the run record exists")
            .clone();
        let mut record = RunRecord::decode(original.as_slice()).expect("valid run record");
        record
            .settings
            .as_mut()
            .expect("run settings exist")
            .max_run_state_bytes = max_run_state_bytes;
        let original_state_bytes = record
            .storage
            .expect("storage is accounted")
            .state_row_bytes;
        loop {
            let new_state_bytes =
                original_state_bytes - original.len() as u64 + record.encoded_len() as u64;
            let storage = record.storage.as_mut().expect("storage is accounted");
            if storage.state_row_bytes == new_state_bytes {
                break;
            }
            storage.state_row_bytes = new_state_bytes;
        }
        self.state
            .rows
            .insert((ColumnFamily::Flow, key), record.encode_to_vec());
        assert_eq!(
            record.storage.expect("storage is accounted"),
            self.recount_storage()
        );
    }

    fn try_set_attribute(
        &mut self,
        attribute_key: &str,
        value: Value,
        request_id: &str,
    ) -> ApplyOutcome {
        self.apply(Command::AttributesSet(AttributesSetCommand {
            request: Some(SetAttributesRequest {
                attributes: vec![AttributeWrite {
                    key: attribute_key.to_owned(),
                    value: Some(value),
                    ..AttributeWrite::default()
                }],
                request_id: request_id.to_owned(),
                ..SetAttributesRequest::default()
            }),
            hard_delete_objects: Vec::new(),
            request_fingerprint: request_id.as_bytes().to_vec(),
        }))
    }

    fn value_reference(&self, run_seq: u64, index_in_command: u32) -> String {
        ValueReference {
            run_id: RunId::from_slice(&self.run_id).expect("started run"),
            value_id: ValueId {
                run_seq,
                index_in_command,
            },
        }
        .to_string()
    }

    fn recount_storage(&self) -> RunStorageUsage {
        let run_id = RunId::from_slice(&self.run_id).expect("started run");
        let prefix = run_prefix(self.context.flow_hash, run_id);
        let mut usage = RunStorageUsage::default();
        let mut birth_bytes = 0;
        for ((column_family, key), value) in &self.state.rows {
            if !key.starts_with(&prefix) {
                continue;
            }
            let parsed = parse_run_key(key).expect("valid run key");
            let table = parsed.table;
            match column_family {
                ColumnFamily::Flow => {
                    if table == RunTable::HistoryRowMetadata {
                        usage.history_bytes += (key.len() + value.len()) as u64;
                    } else if table == RunTable::RunRecord {
                        usage.state_row_bytes +=
                            (key.len() + value.len()) as u64 - run_record_search_cache_bytes(value);
                    } else {
                        usage.state_row_bytes += (key.len() + value.len()) as u64;
                    }
                    usage.attempt_state_bytes += attempt_state_row_bytes(&parsed, key, value);
                    if table == RunTable::ValueBirth {
                        birth_bytes += ValueBirthRecord::decode(value.as_slice())
                            .expect("valid birth row")
                            .size_bytes;
                    } else if table == RunTable::ValueGarbage {
                        usage.superseded_value_bytes +=
                            ValueGarbageRecord::decode(value.as_slice())
                                .expect("valid garbage row")
                                .size_bytes;
                    }
                }
                ColumnFamily::History => {
                    usage.history_bytes += (key.len() + value.len()) as u64;
                }
                _ => {}
            }
        }
        usage.live_value_bytes = birth_bytes - usage.superseded_value_bytes;
        usage
    }

    fn assert_value_table_invariant(&self) {
        let run_id = RunId::from_slice(&self.run_id).expect("started run");
        let prefix = run_prefix(self.context.flow_hash, run_id);
        let mut births = BTreeMap::new();
        let mut holders = BTreeMap::<(u64, u32), usize>::new();
        let mut garbage = BTreeMap::new();
        let mut value_rows = BTreeMap::new();
        for ((family, key), bytes) in &self.state.rows {
            if !key.starts_with(&prefix) {
                continue;
            }
            let parsed = parse_run_key(key).expect("valid run key");
            match (family, parsed.table) {
                (ColumnFamily::Flow, RunTable::ValueBirth) => {
                    let id = value_id_from_suffix(parsed.suffix);
                    births.insert(
                        id,
                        ValueBirthRecord::decode(bytes.as_slice()).expect("valid birth row"),
                    );
                }
                (ColumnFamily::Flow, RunTable::ValueHolder) => {
                    *holders
                        .entry(value_id_from_suffix(parsed.suffix))
                        .or_default() += 1;
                }
                (ColumnFamily::Flow, RunTable::ValueGarbage) => {
                    let seq = u64::from_be_bytes(parsed.suffix[..8].try_into().expect("G seq"));
                    let id = value_id_from_suffix(&parsed.suffix[8..]);
                    assert!(garbage.insert(id, seq).is_none(), "one G row per value");
                }
                (ColumnFamily::Value, RunTable::Value) => {
                    value_rows.insert(value_id_from_suffix(parsed.suffix), ());
                }
                _ => {}
            }
        }
        for (id, birth) in &births {
            assert!(
                value_rows.contains_key(id) || self.offloaded_value_ids.contains(id),
                "B row needs a value row unless its value was offloaded"
            );
            let holder_count = holders.remove(id).unwrap_or_default();
            let garbage_seq = garbage.remove(id);
            assert!(
                (holder_count > 0 && garbage_seq.is_none() && birth.garbage_seq == 0)
                    || (holder_count == 0
                        && garbage_seq == Some(birth.garbage_seq)
                        && birth.garbage_seq > 0),
                "each value has holders or exactly one matching G row"
            );
        }
        assert!(holders.is_empty(), "holder without B row");
        assert!(garbage.is_empty(), "G row without B row");
        assert!(
            value_rows.keys().all(|id| births.contains_key(id)),
            "value row without B row"
        );
        for id in births.keys().filter(|id| !value_rows.contains_key(id)) {
            let birth = &births[id];
            assert!(
                birth.garbage_seq > 0,
                "only a superseded value is offloaded: {id:?}"
            );
        }
    }

    fn start_attempt(
        &mut self,
        step_execution_id: &str,
        method: StepMethod,
        attempt: u32,
    ) -> ApplyOutcome {
        self.apply(Command::StepAttemptStarted(StepAttemptStartedCommand {
            invocation: Some(key(step_execution_id, method)),
            attempt,
            task_id: vec![attempt as u8; 16],
            pull_routing: None,
        }))
    }

    fn complete_wait_for(&mut self, step_execution_id: &str, attempt: u32) -> ApplyOutcome {
        self.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
            invocation: Some(key(step_execution_id, StepMethod::WaitFor)),
            attempt,
            response: Some(step_method_completed_command::Response::WaitFor(
                InvokeWaitForMethodResponse::default(),
            )),
            app_worker_id: "worker-a".to_owned(),
            ..StepMethodCompletedCommand::default()
        }))
    }

    fn complete_execute(
        &mut self,
        step_execution_id: &str,
        attempt: u32,
        decision: StepDecision,
    ) -> ApplyOutcome {
        self.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
            invocation: Some(key(step_execution_id, StepMethod::Execute)),
            attempt,
            response: Some(step_method_completed_command::Response::Execute(
                InvokeExecuteMethodResponse {
                    step_decision: Some(decision),
                    ..InvokeExecuteMethodResponse::default()
                },
            )),
            app_worker_id: "worker-a".to_owned(),
            ..StepMethodCompletedCommand::default()
        }))
    }
}

/// Bytes of a run record's active Step type counts, which run storage never counts.
fn run_record_search_cache_bytes(value: &[u8]) -> u64 {
    let mut record = RunRecord::decode(value).expect("valid run record");
    let full_size = record.encoded_len();
    record.search_active_step_type_counts = None;
    (full_size - record.encoded_len()) as u64
}

/// Recounts the attempt state of one Flow row: lock rows, snapshot pins, and Step attempt fields.
fn attempt_state_row_bytes(
    parsed: &dexzd_keyspace::ParsedRunKey<'_>,
    key: &[u8],
    value: &[u8],
) -> u64 {
    const ATTEMPT_SNAPSHOT_HOLDER_KIND: u8 = 0x08;
    match parsed.table {
        RunTable::LockTable => (key.len() + value.len()) as u64,
        RunTable::ValueHolder if parsed.suffix[12] == ATTEMPT_SNAPSHOT_HOLDER_KIND => {
            (key.len() + value.len()) as u64
        }
        RunTable::StepExecution => {
            let mut record = StepExecutionRecord::decode(value).expect("valid Step row");
            let Some(invocation) = record.invocation.as_mut() else {
                return 0;
            };
            invocation.snapshot = None;
            invocation.task_id.clear();
            invocation.pull_routing = None;
            invocation.attempt_started_at_micros = 0;
            invocation.retry_started_at_micros = 0;
            invocation.last_failure = None;
            invocation.backoff_fires_at_micros = 0;
            (value.len() - record.encoded_len()) as u64
        }
        _ => 0,
    }
}

fn value_id_from_suffix(suffix: &[u8]) -> (u64, u32) {
    (
        u64::from_be_bytes(suffix[..8].try_into().expect("value seq")),
        u32::from_be_bytes(suffix[8..12].try_into().expect("value index")),
    )
}

fn settings() -> RunSettings {
    RunSettings {
        history_window_events: 10_000,
        history_prune_chunk_events: 1000,
        max_retained_superseded_bytes: 256 << 20,
        retention_after_close_micros: 7 * 24 * 3600 * SECOND,
        wire_inline_threshold_bytes: 100,
        max_value_bytes: 16 << 20,
        checkpoint_row_write_bytes_threshold: 1 << 20,
        checkpoint_command_threshold: 10_000,
        request_dedup_capacity: 1000,
        max_run_state_bytes: 1 << 30,
        max_active_step_executions: 10_000,
        max_channel_messages: 0,
        enforce_active_step_limit: false,
        max_child_flow_result_bytes: 16 << 20,
        history_segment_target_bytes: 4 << 20,
        delete_expired_history_objects: false,
        superseded_value_grace_micros: 0,
        offload_history: None,
    }
}

fn key(step_execution_id: &str, method: StepMethod) -> StepInvocationKey {
    StepInvocationKey {
        step_execution_id: step_execution_id.to_owned(),
        method: method as i32,
    }
}

fn start_request(request_id: &str) -> StartFlowRequest {
    StartFlowRequest {
        flow_id: "order-1".to_owned(),
        flow_type: "OrderFlow".to_owned(),
        start_step_type: "ChargeStep".to_owned(),
        step_input: Some(string_value("small input")),
        request_id: request_id.to_owned(),
        ..StartFlowRequest::default()
    }
}

fn string_value(text: &str) -> Value {
    Value {
        kind: Some(value::Kind::StringValue(text.to_owned())),
    }
}

fn pending_invocations(outcome: &ApplyOutcome) -> Vec<(String, i32, u32)> {
    outcome
        .effects
        .iter()
        .filter_map(|effect| match effect {
            ApplyEffect::InvocationPending {
                invocation,
                attempt,
                ..
            } => Some((
                invocation.step_execution_id.clone(),
                invocation.method,
                *attempt,
            )),
            _ => None,
        })
        .collect()
}

fn is_error(reply: &CommandReply, grpc_code: i32) -> bool {
    matches!(&reply.reply, Some(command_reply::Reply::Error(error)) if error.grpc_code == grpc_code)
}

#[test]
fn start_flow_creates_the_run_and_a_pending_wait_for() {
    let mut harness = Harness::new("order-1");
    let outcome = harness.start(start_request("request-1"));
    assert!(matches!(
        outcome.reply.reply,
        Some(command_reply::Reply::StartFlow(_))
    ));
    assert_eq!(
        pending_invocations(&outcome),
        vec![("ChargeStep-1".to_owned(), StepMethod::WaitFor as i32, 1)]
    );
    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Running as i32);
    assert_eq!(record.current_attempt, 1);
    assert_eq!(record.next_run_seq, 2);
}

#[test]
fn wait_for_then_execute_then_force_complete_closes_the_flow() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let started = harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    assert!(
        started
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationStarted { .. }))
    );
    let waited = harness.complete_wait_for("ChargeStep-1", 1);
    assert_eq!(
        pending_invocations(&waited),
        vec![("ChargeStep-1".to_owned(), StepMethod::Execute as i32, 1)]
    );
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    let decision = StepDecision {
        close_decision: Some(CloseDecision {
            close_decision_type: CloseDecisionType::ForceComplete as i32,
            close_input: Some(string_value("done")),
            ..CloseDecision::default()
        }),
        ..StepDecision::default()
    };
    harness.complete_execute("ChargeStep-1", 1, decision);
    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Completed as i32);
    assert_eq!(record.sticky_app_worker_id, "worker-a");
    assert_eq!(record.close.unwrap().results.len(), 1);
}

#[test]
fn next_steps_get_increasing_step_numbers_and_graceful_complete_waits_for_them() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.step_options = Some(StepOptions {
        skip_wait_for: true,
        ..StepOptions::default()
    });
    let started = harness.start(request);
    assert_eq!(
        pending_invocations(&started),
        vec![("ChargeStep-1".to_owned(), StepMethod::Execute as i32, 1)]
    );
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    let skip = Some(StepOptions {
        skip_wait_for: true,
        ..StepOptions::default()
    });
    let decision = StepDecision {
        next_steps: vec![
            StepMovement {
                step_type: "ShipStep".to_owned(),
                step_options: skip.clone(),
                ..StepMovement::default()
            },
            StepMovement {
                step_type: "ShipStep".to_owned(),
                step_options: skip,
                ..StepMovement::default()
            },
        ],
        ..StepDecision::default()
    };
    let outcome = harness.complete_execute("ChargeStep-1", 1, decision);
    let pending: Vec<String> = pending_invocations(&outcome)
        .into_iter()
        .map(|(id, _, _)| id)
        .collect();
    assert_eq!(
        pending,
        vec!["ShipStep-1".to_owned(), "ShipStep-2".to_owned()]
    );
    let graceful = StepDecision {
        close_decision: Some(CloseDecision {
            close_decision_type: CloseDecisionType::GracefulComplete as i32,
            ..CloseDecision::default()
        }),
        ..StepDecision::default()
    };
    harness.start_attempt("ShipStep-1", StepMethod::Execute, 1);
    harness.complete_execute("ShipStep-1", 1, graceful.clone());
    assert_eq!(harness.run_record().status, FlowStatus::Running as i32);
    harness.start_attempt("ShipStep-2", StepMethod::Execute, 1);
    harness.complete_execute("ShipStep-2", 1, StepDecision::default());
    assert_eq!(harness.run_record().status, FlowStatus::Completed as i32);
}

#[test]
fn failed_attempts_back_off_then_exhaust_and_fail_the_flow() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.step_options = Some(StepOptions {
        wait_for_retry_policy: Some(RetryPolicy {
            maximum_attempts: 2,
            ..RetryPolicy::default()
        }),
        ..StepOptions::default()
    });
    harness.start(request);
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    let failure = |attempt| StepAttemptFailedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt,
        kind: 1,
        worker_error: Some(WorkerErrorResponse {
            detail: "boom".to_owned(),
            error_type: "*errors.errorString".to_owned(),
            stack_trace: "origin stack".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    };
    let failed = harness.apply(Command::StepAttemptFailed(failure(1)));
    let retry_failure = harness
        .step_execution("ChargeStep-1")
        .invocation
        .expect("retry invocation remains")
        .last_failure
        .expect("retry retains the last failure");
    assert_eq!(
        retry_failure.backend_error,
        "FLOW_ERROR_TYPE_WORKER_API_FAIL"
    );
    let retry_details = retry_failure.details.expect("retry failure has details");
    assert_eq!(retry_details.original_worker_error_detail, "boom");
    assert_eq!(
        retry_details.original_worker_error_type,
        "*errors.errorString"
    );
    assert_eq!(
        retry_details.original_worker_error_stack_trace,
        "origin stack"
    );
    assert!(
        failed
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::TimerArmed { .. }))
    );
    let fired = harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::RetryBackoff(RetryBackoffTimerId {
                invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
                next_attempt: 2,
            })),
        }],
    }));
    assert_eq!(
        pending_invocations(&fired),
        vec![("ChargeStep-1".to_owned(), StepMethod::WaitFor as i32, 2)]
    );
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 2);
    let exhausted = harness.apply(Command::StepAttemptFailed(failure(2)));
    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    assert_eq!(record.close.unwrap().error_message, "boom");
    let history_failure = method_failures(&exhausted)
        .pop()
        .expect("history records the final failure");
    assert_eq!(history_failure.attempt, 2);
    assert_eq!(
        history_failure.backend_error,
        "FLOW_ERROR_TYPE_WORKER_API_FAIL"
    );
    assert_eq!(history_failure.details, Some(retry_details));
}

/// An exhausted attempt failure and the text applications see for it.
struct StepFailureTextCase {
    kind: StepAttemptFailureKind,
    /// The Worker error detail for a Worker error, otherwise the engine's server detail.
    raw_detail: &'static str,
    application_text: &'static str,
    expected_error_type: dexzd_protocol::dex::FlowErrorType,
    invalid_response_reason: StepAttemptInvalidResponseReason,
}

impl StepFailureTextCase {
    const fn worker_api_fail(
        kind: StepAttemptFailureKind,
        raw_detail: &'static str,
        application_text: &'static str,
    ) -> Self {
        Self {
            kind,
            raw_detail,
            application_text,
            expected_error_type: dexzd_protocol::dex::FlowErrorType::WorkerApiFail,
            invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
        }
    }

    const fn internal(
        kind: StepAttemptFailureKind,
        raw_detail: &'static str,
        application_text: &'static str,
    ) -> Self {
        Self {
            kind,
            raw_detail,
            application_text,
            expected_error_type: dexzd_protocol::dex::FlowErrorType::Internal,
            invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
        }
    }

    const fn invalid_sub_flow_start(
        raw_detail: &'static str,
        application_text: &'static str,
    ) -> Self {
        Self {
            kind: StepAttemptFailureKind::InvalidResponse,
            raw_detail,
            application_text,
            expected_error_type: dexzd_protocol::dex::FlowErrorType::InvalidUserFlowCode,
            invalid_response_reason: StepAttemptInvalidResponseReason::InvalidSubFlowStart,
        }
    }

    fn final_failure(&self, method: StepMethod) -> StepAttemptFailedCommand {
        let is_worker_error = self.kind == StepAttemptFailureKind::WorkerError;
        StepAttemptFailedCommand {
            invocation: Some(key("ChargeStep-1", method)),
            attempt: 1,
            kind: self.kind as i32,
            worker_error: is_worker_error.then(|| WorkerErrorResponse {
                detail: self.raw_detail.to_owned(),
                ..WorkerErrorResponse::default()
            }),
            server_detail: if is_worker_error {
                String::new()
            } else {
                self.raw_detail.to_owned()
            },
            is_non_retryable: true,
            invalid_response_reason: self.invalid_response_reason as i32,
            ..StepAttemptFailedCommand::default()
        }
    }
}

/// Raw details as the engine and apply write them; the expected texts are the Go Server's.
const STEP_FAILURE_TEXT_CASES: &[StepFailureTextCase] = &[
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::WorkerError,
        "payment declined",
        "payment declined",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::WorkerError,
        "",
        "rpc error: code = Unknown desc = ",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::MethodTimeout,
        "method timeout of 1s expired",
        "method timeout of 1s expired",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::HeartbeatTimeout,
        "no heartbeat within 1s",
        "no heartbeat within 1s",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::RetryDeadline,
        "retry policy total duration expired",
        "retry policy total duration expired",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::DispatchError,
        "DISPATCH_TASK_ERROR_REASON_NO_WORKER_AVAILABLE: no Worker accepted the task",
        "no Worker available for queue OrderFlow: no Worker accepted the task",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::DispatchError,
        "DISPATCH_TASK_ERROR_REASON_WORKER_DISCONNECTED: Worker stream disconnected",
        "Worker disconnected during pull dispatch: Worker stream disconnected",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::DispatchError,
        "DISPATCH_TASK_ERROR_REASON_UNKNOWN_NAME: no pull Worker registered Step \"ChargeStep\" \
         for Flow type \"OrderFlow\"",
        "no pull Worker registered Step \"ChargeStep\" for Flow type \"OrderFlow\"",
    ),
    // The engine never reports UNSPECIFIED for a Step; it keeps server-zd's text.
    StepFailureTextCase::internal(
        StepAttemptFailureKind::DispatchError,
        "DISPATCH_TASK_ERROR_REASON_UNSPECIFIED: unknown failure",
        "DISPATCH_TASK_ERROR_REASON_UNSPECIFIED: unknown failure",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::DispatchError,
        "server error: object storage is unavailable",
        "server error: object storage is unavailable",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::DispatchError,
        "matching server is closing",
        "matching server is closing",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::DispatchError,
        "dispatch ended without an outcome",
        "dispatch ended without an outcome",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "WaitFor frame carries no result",
        "InvokeWaitForMethod emitted an empty output",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "Execute frame carries no result",
        "InvokeExecuteMethod emitted an empty output",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "final frame does not match the dispatched method",
        "matching dispatch: rpc error: code = Internal desc = unexpected pull dispatch frame",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "step_decision: empty step decision is not supported",
        "empty step decision is not supported",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "step_decision.close_decision: close decision cannot be combined with next steps",
        "close decision cannot be combined with next steps",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "waiting_condition.waiting_condition_type: unknown waiting_condition_type 0",
        "unknown waiting_condition_type 0",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "step_decision.next_steps[0].step_type: next step at index 0: step type contains \
         reserved character \"/\"",
        "next step at index 0: step type contains reserved character \"/\"",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "server: unavailable",
        "server: unavailable",
    ),
    // A command without a reason, such as one older engines wrote, keeps its class.
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "waiting_condition.sub_flow_conditions[1].step_options.execute.ChannelMap[0]: SubFlow \
         condition at index 1: Execute state load ChannelMap instance is empty",
        "SubFlow condition at index 1: Execute state load ChannelMap instance is empty",
    ),
    // Issue #1009: the reason, not the detail text, selects INVALID_USER_FLOW_CODE.
    StepFailureTextCase::invalid_sub_flow_start(
        "waiting_condition.sub_flow_conditions[0].options.flow_config_override.worker_target: \
         worker_target is empty",
        "worker_target is empty",
    ),
    StepFailureTextCase::invalid_sub_flow_start(
        "Step type \"Charge-Step\" contains \"-\" and cannot start SubFlows: the child Flow ID \
         joins the parent Flow ID, Step execution ID, and SubFlow index with \"-\", so a dash \
         makes it ambiguous. Rename the Step type.",
        "Step type \"Charge-Step\" contains \"-\" and cannot start SubFlows: the child Flow ID \
         joins the parent Flow ID, Step execution ID, and SubFlow index with \"-\", so a dash \
         makes it ambiguous. Rename the Step type.",
    ),
    StepFailureTextCase::invalid_sub_flow_start(
        "worker_target = empty, in a reworded diagnostic",
        "worker_target = empty, in a reworded diagnostic",
    ),
    // Apply's own rejections carry no field path, even when the Worker's reference has ": ".
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "value reference \"v1: 7\" does not name a value of this run",
        "value reference \"v1: 7\" does not name a value of this run",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::InvalidResponse,
        "the Worker result for Step execution ChargeStep-1 does not match its running method",
        "the Worker result for Step execution ChargeStep-1 does not match its running method",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::ValueTooLarge,
        "a value of 20 bytes exceeds the 10 byte limit",
        "a value of 20 bytes exceeds the 10 byte limit",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::ValueTooLarge,
        "value of 20 bytes exceeds the maximum of 10 bytes",
        "value of 20 bytes exceeds the maximum of 10 bytes",
    ),
    StepFailureTextCase::internal(
        StepAttemptFailureKind::RequestTooLarge,
        "Worker request of 20 bytes exceeds the 10 byte message limit",
        "Worker request of 20 bytes exceeds the 10 byte message limit",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::UnsupportedFeature,
        "unsupported Worker result feature",
        "unsupported Worker result feature",
    ),
    StepFailureTextCase::worker_api_fail(
        StepAttemptFailureKind::Unspecified,
        "unknown Step failure",
        "unknown Step failure",
    ),
];

#[test]
fn exhausted_step_failure_closes_the_flow_with_the_application_text() {
    for case in STEP_FAILURE_TEXT_CASES {
        for method in [StepMethod::WaitFor, StepMethod::Execute] {
            let mut harness = Harness::new("order-1");
            let mut request = start_request("request-1");
            request.step_options = Some(StepOptions {
                skip_wait_for: method == StepMethod::Execute,
                ..StepOptions::default()
            });
            harness.start(request);
            harness.start_attempt("ChargeStep-1", method, 1);
            let failed = harness.apply(Command::StepAttemptFailed(case.final_failure(method)));
            let close = harness.run_record().close.expect("the Flow closes");
            let label = format!("{method:?} {:?}", case.raw_detail);
            assert_eq!(close.error_message, case.application_text, "{label}");
            // Pin the Flow close and history failure categories.
            assert_eq!(close.error_type, case.expected_error_type as i32, "{label}");
            let history_failure = method_failures(&failed)
                .pop()
                .expect("history records the final failure");
            assert_eq!(history_failure.attempt, 1, "{label}");
            assert_eq!(
                history_failure.backend_error,
                case.expected_error_type.as_str_name(),
                "{label}"
            );
            let details = history_failure.details.expect("failure has details");
            let expected_detail = if details.dispatch_task_error_reason
                != DispatchTaskErrorReason::Unspecified as i32
            {
                case.application_text
            } else {
                case.raw_detail
            };
            let detail = if case.kind == StepAttemptFailureKind::WorkerError {
                details.original_worker_error_detail
            } else {
                details.detail
            };
            assert_eq!(detail, expected_detail, "{label}");
        }
    }
}

#[test]
fn dispatch_failure_history_carries_the_structured_reason_and_go_detail() {
    let cases = [
        (
            "DISPATCH_TASK_ERROR_REASON_NO_WORKER_AVAILABLE: no Worker accepted the task",
            DispatchTaskErrorReason::NoWorkerAvailable,
            "no Worker available for queue OrderFlow: no Worker accepted the task",
        ),
        (
            "DISPATCH_TASK_ERROR_REASON_WORKER_DISCONNECTED: Worker stream disconnected",
            DispatchTaskErrorReason::WorkerDisconnected,
            "Worker disconnected during pull dispatch: Worker stream disconnected",
        ),
        (
            "DISPATCH_TASK_ERROR_REASON_UNKNOWN_NAME: no pull Worker registered the Step",
            DispatchTaskErrorReason::UnknownName,
            "no pull Worker registered the Step",
        ),
        (
            "server error: object storage is unavailable",
            DispatchTaskErrorReason::Unspecified,
            "server error: object storage is unavailable",
        ),
    ];
    for (server_detail, expected_reason, expected_detail) in cases {
        for method in [StepMethod::WaitFor, StepMethod::Execute] {
            let mut harness = Harness::new("order-1");
            let mut request = start_request("request-1");
            request.step_options = Some(StepOptions {
                skip_wait_for: method == StepMethod::Execute,
                ..StepOptions::default()
            });
            harness.start(request);
            harness.start_attempt("ChargeStep-1", method, 1);
            let failed = harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
                invocation: Some(key("ChargeStep-1", method)),
                attempt: 1,
                kind: StepAttemptFailureKind::DispatchError as i32,
                server_detail: server_detail.to_owned(),
                is_non_retryable: true,
                ..StepAttemptFailedCommand::default()
            }));
            let label = format!("{method:?} {server_detail:?}");
            let details = method_failures(&failed)
                .pop()
                .and_then(|failure| failure.details)
                .expect("history records the final failure details");
            assert_eq!(
                details.dispatch_task_error_reason, expected_reason as i32,
                "{label}"
            );
            assert_eq!(details.detail, expected_detail, "{label}");
        }
    }
}

#[test]
fn recovery_steps_receive_the_application_text_of_an_exhausted_failure() {
    for case in STEP_FAILURE_TEXT_CASES {
        let mut harness = Harness::new("order-1");
        let mut request = start_request("request-1");
        request.step_options = Some(StepOptions {
            wait_for_failure_policy: WaitForMethodFailurePolicy::ProceedOnFailure as i32,
            ..StepOptions::default()
        });
        harness.start(request);
        harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
        harness.apply(Command::StepAttemptFailed(
            case.final_failure(StepMethod::WaitFor),
        ));
        let recovery_error = harness
            .step_execution("ChargeStep-1")
            .recovery_error
            .expect("the proceeding Step keeps the WaitFor error");
        assert_eq!(
            recovery_error.detail, case.application_text,
            "WaitFor {:?}",
            case.raw_detail
        );
        if case.kind == StepAttemptFailureKind::InvalidResponse {
            assert_eq!(
                recovery_error.error_type,
                case.expected_error_type.as_str_name(),
                "WaitFor {:?}",
                case.raw_detail
            );
        }

        let mut harness = Harness::new("order-1");
        let mut request = start_request("request-1");
        request.step_options = Some(StepOptions {
            skip_wait_for: true,
            execute_failure_policy: ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            execute_failure_proceed_step_type: "RecoverStep".to_owned(),
            execute_failure_proceed_step_options: Some(Box::new(StepOptions {
                skip_wait_for: true,
                ..StepOptions::default()
            })),
            ..StepOptions::default()
        });
        harness.start(request);
        harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
        harness.apply(Command::StepAttemptFailed(
            case.final_failure(StepMethod::Execute),
        ));
        let recovery_error = harness
            .step_execution("RecoverStep-1")
            .recovery_error
            .expect("the recovery Step carries the Execute error");
        assert_eq!(
            recovery_error.detail, case.application_text,
            "Execute {:?}",
            case.raw_detail
        );
    }
}

/// Returns the failures that `outcome` recorded in Step method failure events.
fn method_failures(outcome: &ApplyOutcome) -> Vec<StepMethodFailure> {
    history_events(outcome)
        .into_iter()
        .filter_map(|payload| match payload {
            flow_history_event::Payload::StepWaitForFailed(event) => event.output,
            flow_history_event::Payload::StepExecuteFailed(event) => event.output,
            _ => None,
        })
        .filter_map(|output| output.failure)
        .collect()
}

#[test]
fn timeout_handler_worker_failure_uses_worker_detail() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.flow_timeout_seconds = 30;
    request.flow_start_options = Some(FlowStartOptions {
        timeout_handler_options: Some(FlowTimeoutHandlerOptions::default()),
        ..FlowStartOptions::default()
    });
    harness.start_with_timeout_policy(request, FlowTimeoutPolicy::Handler);
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));
    harness.start_attempt("sys:timeout_handler-1", StepMethod::Execute, 1);
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(key("sys:timeout_handler-1", StepMethod::Execute)),
        attempt: 1,
        kind: StepAttemptFailureKind::WorkerError as i32,
        worker_error: Some(WorkerErrorResponse {
            detail: "timeout handler failed".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        is_non_retryable: true,
        ..StepAttemptFailedCommand::default()
    }));
    assert_eq!(
        harness.run_record().close.unwrap().error_message,
        "timeout handler failed"
    );
}

#[test]
fn worker_failure_without_detail_uses_the_go_status_message() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        kind: StepAttemptFailureKind::WorkerError as i32,
        worker_error: Some(WorkerErrorResponse {
            grpc_status: 2,
            ..WorkerErrorResponse::default()
        }),
        is_non_retryable: true,
        ..StepAttemptFailedCommand::default()
    }));
    assert_eq!(
        harness.run_record().close.unwrap().error_message,
        "rpc error: code = Unknown desc = "
    );
}

#[test]
fn stale_attempt_results_are_ignored_without_writes() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let stale = harness.complete_wait_for("ChargeStep-1", 1);
    assert!(
        stale.writes.is_empty(),
        "a result for an attempt that never started changes nothing"
    );
}

#[test]
fn id_reuse_policies_follow_the_go_server() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let duplicate = harness.start(start_request("request-2"));
    assert!(
        is_error(&duplicate.reply, 6),
        "DISALLOW_REUSE rejects a second run"
    );
    let mut same_request = start_request("request-1");
    same_request.flow_start_options = Some(FlowStartOptions {
        flow_already_started_options: Some(FlowAlreadyStartedOptions {
            ignore_already_started_error: true,
        }),
        ..FlowStartOptions::default()
    });
    let existing = harness.start(same_request);
    match existing.reply.reply {
        Some(command_reply::Reply::StartFlow(reply)) => {
            assert!(reply.is_existing_run);
            assert_eq!(reply.run_id, harness.run_id);
        }
        other => panic!("unexpected reply {other:?}"),
    }
    let first_run_id = harness.run_id.clone();
    let mut terminate = start_request("request-3");
    terminate.flow_start_options = Some(FlowStartOptions {
        id_reuse_policy: IdReusePolicy::AllowTerminateIfRunning as i32,
        ..FlowStartOptions::default()
    });
    harness.start(terminate);
    assert_ne!(harness.run_id, first_run_id);
    let new_run = harness.run_record();
    assert_eq!(new_run.status, FlowStatus::Running as i32);
    harness.run_id = first_run_id;
    assert_eq!(harness.run_record().status, FlowStatus::Terminated as i32);
}

#[test]
fn stop_cancels_running_attempts() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    let stopped = harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Cancel as i32,
            ..StopFlowRequest::default()
        }),
    }));
    assert!(
        stopped
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationCanceled { .. }))
    );
    assert_eq!(harness.run_record().status, FlowStatus::Canceled as i32);
}

#[test]
fn flow_timeout_fails_with_the_default_policy() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.flow_timeout_seconds = 30;
    harness.start(request);
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));
    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    let close = record.close.unwrap();
    assert_eq!(
        close.error_type,
        dexzd_protocol::dex::FlowErrorType::FlowTimeout as i32
    );
    assert_eq!(close.error_message, "Flow timed out after 30 seconds");
}

#[test]
fn large_attribute_values_go_to_the_value_table_and_reach_the_snapshot_as_references() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let large = "x".repeat(500);
    harness.apply(Command::AttributesSet(AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes: vec![AttributeWrite {
                key: "report".to_owned(),
                value: Some(string_value(&large)),
                ..AttributeWrite::default()
            }],
            request_id: "set-1".to_owned(),
            ..SetAttributesRequest::default()
        }),
        hard_delete_objects: Vec::new(),
        request_fingerprint: vec![1],
    }));
    let value_rows = harness
        .state
        .rows
        .keys()
        .filter(|(column_family, _)| *column_family == ColumnFamily::Value)
        .count();
    assert_eq!(value_rows, 1);
    let repeated = harness.apply(Command::AttributesSet(AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes: vec![AttributeWrite {
                key: "report".to_owned(),
                value: Some(string_value("replaced")),
                ..AttributeWrite::default()
            }],
            request_id: "set-1".to_owned(),
            ..SetAttributesRequest::default()
        }),
        hard_delete_objects: Vec::new(),
        request_fingerprint: vec![2],
    }));
    assert!(
        matches!(repeated.reply.reply, Some(command_reply::Reply::Ok(_))),
        "a reused request ID with different content replays the recorded reply: {:?}",
        repeated.reply
    );
    assert!(
        repeated.writes.is_empty(),
        "the repeat writes nothing: {:?}",
        repeated.writes
    );
}

#[test]
fn load_blobs_reads_live_values_and_omits_invalid_or_foreign_references() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let value = string_value(&"v".repeat(500));
    harness.set_attribute("report", value.clone(), "set-1");
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    let reference = ValueReference {
        run_id,
        value_id: ValueId {
            run_seq: 2,
            index_in_command: 0,
        },
    }
    .to_string();
    assert_eq!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &reference
        )
        .expect("value lookup succeeds"),
        Some(value)
    );
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            "hard-delete/object"
        )
        .expect("invalid reference is omitted")
        .is_none()
    );
    let other_run_id = RunId::from_slice(&[8; 16]).expect("valid run ID");
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            other_run_id,
            &reference,
        )
        .expect("foreign reference is omitted")
        .is_none()
    );
}

#[test]
fn superseded_values_revive_and_repeated_holder_writes_remain_live() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let first_value = string_value(&"a".repeat(500));
    let first_reference = harness.value_reference(2, 0);
    harness.set_attribute("report", first_value.clone(), "set-1");
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    assert_eq!(
        harness.run_record().storage.unwrap().superseded_value_bytes,
        first_value.encoded_len() as u64
    );
    harness.set_attribute(
        "report",
        Value {
            kind: Some(value::Kind::InternalBlobIdForStringValue(
                first_reference.clone(),
            )),
        },
        "set-3",
    );
    assert_eq!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            RunId::from_slice(&harness.run_id).expect("started run"),
            &first_reference,
        )
        .expect("value lookup succeeds"),
        Some(first_value)
    );
    let superseded_after_revival = harness.run_record().storage.unwrap().superseded_value_bytes;
    harness.set_attribute(
        "report",
        Value {
            kind: Some(value::Kind::InternalBlobIdForStringValue(first_reference)),
        },
        "set-4",
    );
    assert_eq!(
        harness.run_record().storage.unwrap().superseded_value_bytes,
        superseded_after_revival
    );
    assert_eq!(
        harness.run_record().storage.unwrap(),
        harness.recount_storage()
    );
}

#[test]
fn byte_cap_advances_the_window_and_collects_old_values() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_retained_superseded_bytes = 0;
    harness.start_with_settings(start_request("request-1"), run_settings);
    let first_reference = harness.value_reference(2, 0);
    harness.set_attribute("report", string_value(&"a".repeat(500)), "set-1");
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    let record = harness.run_record();
    assert!(record.window_start_seq <= 3);
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    assert!(
        harness
            .state
            .get(
                ColumnFamily::History,
                &history_record_key(harness.context.flow_hash, run_id, 3)
            )
            .expect("memory reads never fail")
            .is_some(),
        "the current command's history remains readable"
    );
    assert!(record.storage.unwrap().superseded_value_bytes > 0);
    assert_eq!(record.storage.unwrap(), harness.recount_storage());
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference
        )
        .expect("window value remains readable")
        .is_some()
    );
    harness.set_attribute("report", string_value(&"c".repeat(500)), "set-3");
    let record = harness.run_record();
    assert_eq!(record.window_start_seq, 4);
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference,
        )
        .expect("collected reference is omitted")
        .is_none()
    );
    assert_eq!(
        harness
            .state
            .rows
            .keys()
            .filter(|(family, key)| {
                *family == ColumnFamily::Flow
                    && parse_run_key(key).is_ok_and(|parsed| parsed.table == RunTable::ValueGarbage)
            })
            .count(),
        1
    );
}

#[test]
fn repeated_overwrites_retain_values_at_the_window_boundary() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_retained_superseded_bytes = 600;
    harness.start_with_settings(start_request("request-1"), run_settings);
    let first_reference = harness.value_reference(2, 0);
    let second_reference = harness.value_reference(3, 0);
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    harness.set_attribute("report", string_value(&"a".repeat(500)), "set-1");
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference,
        )
        .expect("window value remains readable")
        .is_some()
    );
    harness.set_attribute("report", string_value(&"c".repeat(500)), "set-3");
    assert_eq!(harness.run_record().window_start_seq, 4);
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference,
        )
        .expect("old value lookup succeeds")
        .is_none()
    );
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &second_reference,
        )
        .expect("boundary value remains readable")
        .is_some()
    );
    assert_eq!(
        harness
            .run_record()
            .storage
            .expect("run storage is accounted"),
        harness.recount_storage()
    );
}

#[test]
fn garbage_collection_is_bounded_and_resumes_on_the_next_command() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_retained_superseded_bytes = 0;
    harness.start_with_settings(start_request("request-1"), run_settings);
    let attributes = (0..150)
        .map(|index| AttributeWrite {
            key: format!("value-{index}"),
            value: Some(string_value(&"x".repeat(150))),
            ..AttributeWrite::default()
        })
        .collect();
    harness.apply(Command::AttributesSet(AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes,
            request_id: "set-many".to_owned(),
            ..SetAttributesRequest::default()
        }),
        request_fingerprint: vec![1],
        ..AttributesSetCommand::default()
    }));
    let attributes = (0..150)
        .map(|index| AttributeWrite {
            key: format!("value-{index}"),
            value: Some(Value { kind: None }),
            ..AttributeWrite::default()
        })
        .collect();
    harness.apply(Command::AttributesSet(AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes,
            request_id: "delete-many".to_owned(),
            ..SetAttributesRequest::default()
        }),
        request_fingerprint: vec![2],
        ..AttributesSetCommand::default()
    }));
    assert_eq!(garbage_row_count(&harness), 150);
    harness.set_attribute("trigger", string_value("small"), "trigger-1");
    assert_eq!(garbage_row_count(&harness), 22);
    harness.set_attribute("trigger", string_value("new"), "trigger-2");
    assert_eq!(garbage_row_count(&harness), 0);
}

#[test]
fn long_history_window_work_is_bounded_and_resumes_across_commands() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_retained_superseded_bytes = 0;
    run_settings.history_window_events = 250;
    run_settings.history_prune_chunk_events = 1;
    run_settings.checkpoint_command_threshold = 1;
    harness.start_with_settings(start_request("request-1"), run_settings);
    let first_reference = harness.value_reference(2, 0);
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    harness.set_attribute("report", string_value(&"a".repeat(500)), "set-1");
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    for index in 0..300 {
        harness.set_attribute(
            "counter",
            string_value(&format!("count-{index}")),
            &format!("fill-{index}"),
        );
    }
    harness.set_attribute("report", string_value(&"c".repeat(500)), "set-3");
    let mut scanned_bookkeeping = false;
    for _ in 0..300 {
        let (outcome, history_reads, metadata_scan_rows) = harness.apply_with_history_counts(
            Command::StepAttemptHeartbeat(StepAttemptHeartbeatCommand {
                task_id: Vec::new(),
                invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
                attempt: 1,
                checkpoint: None,
            }),
        );
        assert_eq!(history_reads, 0);
        assert!(metadata_scan_rows <= 256);
        assert!(
            outcome
                .writes
                .iter()
                .filter(|write| {
                    matches!(
                        write,
                        StateWrite::Delete {
                            column_family: ColumnFamily::History,
                            ..
                        }
                    )
                })
                .count()
                <= 128
        );
        let record = harness.run_record();
        scanned_bookkeeping |= record.window_scan_seq > record.window_start_seq;
    }
    assert!(scanned_bookkeeping, "bookkeeping scan progress is saved");
    harness.complete_wait_for("ChargeStep-1", 1);
    let loss_seq = harness.run_record().next_run_seq - 1;
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference
        )
        .expect("superseded value remains readable")
        .is_some()
    );
    let mut collected = false;
    for index in 0..16 {
        let (outcome, history_reads, metadata_scan_rows) =
            harness.apply_with_history_counts(Command::AttributesSet(AttributesSetCommand {
                request: Some(SetAttributesRequest {
                    attributes: vec![AttributeWrite {
                        key: "counter".to_owned(),
                        value: Some(string_value(&format!("advance-{index}"))),
                        ..AttributeWrite::default()
                    }],
                    request_id: format!("advance-{index}"),
                    ..SetAttributesRequest::default()
                }),
                request_fingerprint: vec![u8::try_from(index).expect("small index")],
                ..AttributesSetCommand::default()
            }));
        assert_eq!(history_reads, 0, "pruning does not read full History rows");
        assert!(
            metadata_scan_rows <= 256,
            "one scan page and one deletion page are the per-command maximum"
        );
        let deleted_rows = outcome
            .writes
            .iter()
            .filter(|write| {
                matches!(
                    write,
                    StateWrite::Delete {
                        column_family: ColumnFamily::History,
                        ..
                    }
                )
            })
            .count();
        assert!(deleted_rows <= 128, "one page of History rows is deleted");
        assert!(!outcome.writes.iter().any(|write| {
            matches!(
                write,
                StateWrite::DeleteRange {
                    column_family: ColumnFamily::History,
                    ..
                }
            )
        }));
        if harness.run_record().window_start_seq > loss_seq {
            collected = load_for_wire(
                &harness.state,
                harness.context.flow_hash,
                run_id,
                &first_reference,
            )
            .expect("collected reference is omitted")
            .is_none();
            if collected {
                break;
            }
        }
    }
    assert!(collected, "later commands finish the bounded window work");
}

#[test]
fn reapplied_external_input_keeps_history_metadata_and_window_counts() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.history_window_events = 2;
    run_settings.history_prune_chunk_events = 1;
    harness.start_with_settings(start_request("request-1"), run_settings);
    harness.set_attribute("status", string_value("first"), "set-1");
    harness.set_attribute("status", string_value("second"), "set-2");
    let outcome = harness.apply(Command::TimeTravel(TimeTravelCommand {
        staging_id: Vec::new(),
        computed_through_seq: 0,
        target_run_attempt: 0,
        target_run_seq: 0,
        should_restore_running_as_pending: false,
        should_reject_publication_during_pending_close: false,
        request: Some(ResetFlowRequest {
            flow_id: "order-1".to_owned(),
            reset_type: FlowResetType::Beginning as i32,
            run_attempt: 1,
            reason: "test".to_owned(),
            skip_writes_reapply: false,
            ..ResetFlowRequest::default()
        }),
    }));
    assert!(matches!(
        outcome.reply.reply,
        Some(command_reply::Reply::TimeTravel(_))
    ));
    let travel_seq = harness.run_record().next_run_seq - 1;
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    let record: HistoryRecord = harness
        .state
        .get(
            ColumnFamily::History,
            &history_record_key(harness.context.flow_hash, run_id, travel_seq),
        )
        .expect("memory read succeeds")
        .map(|bytes| HistoryRecord::decode(bytes.as_slice()).expect("history decodes"))
        .expect("time travel writes history");
    assert_eq!(record.reapplied_inputs.len(), 2);
    let metadata: HistoryRowMetadata = harness
        .state
        .get(
            ColumnFamily::Flow,
            &history_row_metadata_key(
                harness.context.flow_hash,
                run_id,
                travel_seq,
                RunTable::HistoryRecord,
                0,
            ),
        )
        .expect("memory read succeeds")
        .map(|bytes| HistoryRowMetadata::decode(bytes.as_slice()).expect("metadata decodes"))
        .expect("time travel writes metadata");
    assert_eq!(metadata.is_semantic, record.is_semantic);
    assert_eq!(metadata.is_external_input, record.is_external_input);
    assert_eq!(metadata.attempt, record.attempt);
    assert_eq!(metadata.timestamp_micros, record.timestamp_micros);
    assert!(metadata.is_semantic && metadata.is_external_input);
    for index in 0..8 {
        if harness.run_record().window_start_seq > travel_seq {
            break;
        }
        harness.set_attribute(
            "status",
            string_value(&format!("later-{index}")),
            &format!("set-later-{index}"),
        );
    }
    let run = harness.run_record();
    assert!(run.window_start_seq > travel_seq);
    assert!(run.max_pruned_external_input_seq >= travel_seq);
    assert!(run.last_pruned_semantic_timestamp_micros >= record.timestamp_micros);
}

fn garbage_row_count(harness: &Harness) -> usize {
    harness
        .state
        .rows
        .keys()
        .filter(|(family, key)| {
            *family == ColumnFamily::Flow
                && parse_run_key(key).is_ok_and(|parsed| parsed.table == RunTable::ValueGarbage)
        })
        .count()
}

#[test]
fn running_snapshot_holds_a_superseded_value_until_the_attempt_ends() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let first_reference = harness.value_reference(2, 0);
    harness.set_attribute("report", string_value(&"a".repeat(500)), "set-1");
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    assert_eq!(
        harness.run_record().storage.unwrap().superseded_value_bytes,
        0
    );
    harness.complete_wait_for("ChargeStep-1", 1);
    assert!(harness.run_record().storage.unwrap().superseded_value_bytes > 0);
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            RunId::from_slice(&harness.run_id).expect("started run"),
            &first_reference,
        )
        .expect("window value remains readable")
        .is_some()
    );
    assert_eq!(
        harness.run_record().storage.unwrap(),
        harness.recount_storage()
    );
}

#[test]
fn snapshot_pin_survives_window_advance_and_collects_after_attempt_completion() {
    let mut harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_retained_superseded_bytes = 0;
    harness.start_with_settings(start_request("request-1"), run_settings);
    let first_value = string_value(&"a".repeat(500));
    let first_reference = harness.value_reference(2, 0);
    let run_id = RunId::from_slice(&harness.run_id).expect("started run");
    harness.set_attribute("report", first_value.clone(), "set-1");
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.set_attribute("report", string_value(&"b".repeat(500)), "set-2");
    harness.set_attribute("report", string_value(&"c".repeat(500)), "set-3");
    harness.set_attribute("report", string_value(&"d".repeat(500)), "set-4");
    assert!(harness.run_record().window_start_seq > 2);
    assert_eq!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference
        )
        .expect("snapshot value remains readable"),
        Some(first_value)
    );
    assert_eq!(
        harness
            .state
            .rows
            .iter()
            .filter(|((family, key), _)| {
                *family == ColumnFamily::Flow
                    && parse_run_key(key).is_ok_and(|parsed| {
                        parsed.table == RunTable::ValueGarbage
                            && value_id_from_suffix(&parsed.suffix[8..]) == (2, 0)
                    })
            })
            .count(),
        0
    );
    harness.complete_wait_for("ChargeStep-1", 1);
    let end_seq = harness.run_record().next_run_seq - 1;
    assert!(harness.state.rows.keys().any(|(family, key)| {
        *family == ColumnFamily::Flow
            && parse_run_key(key).is_ok_and(|parsed| {
                parsed.table == RunTable::ValueGarbage
                    && u64::from_be_bytes(parsed.suffix[..8].try_into().expect("G seq")) == end_seq
                    && value_id_from_suffix(&parsed.suffix[8..]) == (2, 0)
            })
    }));
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference
        )
        .expect("newly superseded value remains readable")
        .is_some()
    );
    harness.set_attribute("report", string_value(&"e".repeat(500)), "set-5");
    assert!(harness.run_record().window_start_seq > end_seq);
    assert!(
        load_for_wire(
            &harness.state,
            harness.context.flow_hash,
            run_id,
            &first_reference
        )
        .expect("collected value is omitted")
        .is_none()
    );
}

#[test]
fn client_state_limit_rejects_writes_without_changes() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_max_run_state_bytes(1);
    let before = harness.state.rows.clone();
    let rejected = harness.try_set_attribute("report", string_value(&"x".repeat(9000)), "set-1");
    assert!(is_error(&rejected.reply, 8));
    assert!(rejected.writes.is_empty());
    assert_eq!(harness.state.rows, before);
}

#[test]
fn worker_state_limit_becomes_a_non_retryable_attempt_failure() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.set_max_run_state_bytes(1);
    let outcome = harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                upsert_attributes: vec![AttributeWrite {
                    key: "report".to_owned(),
                    value: Some(string_value(&"x".repeat(9000))),
                    ..AttributeWrite::default()
                }],
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
    assert!(!is_error(&outcome.reply, 8));
    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    assert!(record.close.unwrap().error_message.contains("run state"));
    assert_eq!(record.storage.unwrap(), harness.recount_storage());
}

#[test]
fn state_limit_does_not_drop_an_attempt_start() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_max_run_state_bytes(1);
    let started = harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    assert!(!started.writes.is_empty());
    assert!(
        started
            .effects
            .iter()
            .any(|effect| { matches!(effect, ApplyEffect::InvocationStarted { .. }) })
    );
}

#[test]
fn empty_heartbeat_at_state_limit_does_not_fail_the_attempt() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.set_max_run_state_bytes(1);
    let before = harness
        .run_record()
        .storage
        .expect("run storage is accounted");
    let heartbeat = harness.apply(Command::StepAttemptHeartbeat(StepAttemptHeartbeatCommand {
        task_id: Vec::new(),
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        checkpoint: None,
    }));
    assert!(!heartbeat.writes.is_empty());
    assert!(!is_error(&heartbeat.reply, 8));
    let record = harness.run_record();
    let after = record.storage.expect("run storage is accounted");
    assert_eq!(record.status, FlowStatus::Running as i32);
    assert_eq!(
        harness
            .step_execution("ChargeStep-1")
            .invocation
            .expect("attempt remains running")
            .phase,
        StepInvocationPhase::Running as i32
    );
    assert_eq!(after.state_row_bytes, before.state_row_bytes);
    assert!(after.history_bytes > before.history_bytes);
}

#[test]
fn state_limit_allows_timers_and_stop_to_settle_a_full_run() {
    let mut timed = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.flow_timeout_seconds = 30;
    timed.start(request);
    timed.set_max_run_state_bytes(1);
    let fired = timed.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));
    assert!(!fired.writes.is_empty());
    assert_eq!(timed.run_record().status, FlowStatus::Failed as i32);

    let mut stopped = Harness::new("order-1");
    stopped.start(start_request("request-1"));
    stopped.set_max_run_state_bytes(1);
    let outcome = stopped.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Terminate as i32,
            ..StopFlowRequest::default()
        }),
    }));
    assert!(!outcome.writes.is_empty());
    assert_ne!(stopped.run_record().status, FlowStatus::Running as i32);
}

#[test]
fn state_limit_allows_attribute_deletion_to_release_a_value() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_attribute("report", string_value(&"x".repeat(500)), "set-1");
    harness.set_max_run_state_bytes(1);
    let deleted = harness.set_attribute("report", Value { kind: None }, "delete-1");
    assert!(!deleted.writes.is_empty());
    assert!(!is_error(&deleted.reply, 8));
}

#[test]
fn value_size_limit_rejects_client_writes_and_fails_worker_attempts() {
    let mut client_harness = Harness::new("order-1");
    let mut run_settings = settings();
    run_settings.max_value_bytes = 100;
    client_harness.start_with_settings(start_request("request-1"), run_settings);
    let rejected =
        client_harness.try_set_attribute("report", string_value(&"x".repeat(500)), "set-1");
    assert!(is_error(&rejected.reply, 3));
    assert!(rejected.writes.is_empty());

    let mut worker_harness = Harness::new("order-1");
    worker_harness.start_with_settings(start_request("request-1"), run_settings);
    worker_harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    worker_harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                upsert_attributes: vec![AttributeWrite {
                    key: "report".to_owned(),
                    value: Some(string_value(&"x".repeat(500))),
                    ..AttributeWrite::default()
                }],
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
    let record = worker_harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    assert!(
        record
            .close
            .expect("failure has close details")
            .error_message
            .contains("value")
    );
}
fn locking_options(lock_key: &str) -> StepOptions {
    StepOptions {
        skip_wait_for: true,
        execute_lock_attribute_keys: vec![lock_key.to_owned()],
        ..StepOptions::default()
    }
}

fn is_aborted(outcome: &ApplyOutcome) -> bool {
    is_error(&outcome.reply, 10) && outcome.writes.is_empty()
}

/// Starts a Flow whose start Step fans out into three Steps that all lock `counter`.
fn start_three_locking_steps(harness: &mut Harness) {
    let mut request = start_request("request-1");
    request.step_options = Some(StepOptions {
        skip_wait_for: true,
        ..StepOptions::default()
    });
    harness.start(request);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    let movement = || StepMovement {
        step_type: "LockStep".to_owned(),
        step_options: Some(locking_options("counter")),
        ..StepMovement::default()
    };
    harness.complete_execute(
        "ChargeStep-1",
        1,
        StepDecision {
            next_steps: vec![movement(), movement(), movement()],
            ..StepDecision::default()
        },
    );
}

#[test]
fn a_held_lock_blocks_other_attempts_and_waiters_start_in_fifo_order() {
    let mut harness = Harness::new("order-1");
    start_three_locking_steps(&mut harness);
    let first = harness.start_attempt("LockStep-1", StepMethod::Execute, 1);
    assert!(
        first
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationStarted { .. }))
    );
    assert!(
        is_aborted(&harness.start_attempt("LockStep-2", StepMethod::Execute, 1)),
        "the lock is held"
    );
    let released = harness.complete_execute("LockStep-1", 1, StepDecision::default());
    assert!(released
        .effects
        .iter()
        .any(|effect| matches!(effect, ApplyEffect::LocksReleased { lock_keys, .. } if lock_keys == &vec!["counter".to_owned()])));
    assert!(
        is_aborted(&harness.start_attempt("LockStep-3", StepMethod::Execute, 1)),
        "LockStep-2 queued first"
    );
    let second = harness.start_attempt("LockStep-2", StepMethod::Execute, 1);
    assert!(
        second
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationStarted { .. }))
    );
}

#[test]
fn a_failed_attempt_retains_its_lock_during_backoff_and_pending() {
    let mut harness = Harness::new("order-1");
    start_three_locking_steps(&mut harness);
    harness.start_attempt("LockStep-1", StepMethod::Execute, 1);
    let failed = harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(key("LockStep-1", StepMethod::Execute)),
        attempt: 1,
        kind: 1,
        worker_error: Some(WorkerErrorResponse {
            detail: "retry me".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    }));
    assert!(
        !failed
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::LocksReleased { .. }))
    );
    assert!(is_aborted(&harness.start_attempt(
        "LockStep-2",
        StepMethod::Execute,
        1
    )));
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::RetryBackoff(RetryBackoffTimerId {
                invocation: Some(key("LockStep-1", StepMethod::Execute)),
                next_attempt: 2,
            })),
        }],
    }));
    assert!(is_aborted(&harness.start_attempt(
        "LockStep-2",
        StepMethod::Execute,
        1
    )));
    let retry = harness.start_attempt("LockStep-1", StepMethod::Execute, 2);
    assert!(
        retry
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationStarted { .. }))
    );
    harness.complete_execute("LockStep-1", 2, StepDecision::default());
    assert!(is_aborted(&harness.start_attempt(
        "LockStep-3",
        StepMethod::Execute,
        1
    )));
    let second = harness.start_attempt("LockStep-2", StepMethod::Execute, 1);
    assert!(
        second
            .effects
            .iter()
            .any(|effect| matches!(effect, ApplyEffect::InvocationStarted { .. }))
    );
}

#[test]
fn stopping_a_flow_releases_held_locks_and_waiters() {
    let mut harness = Harness::new("order-1");
    start_three_locking_steps(&mut harness);
    harness.start_attempt("LockStep-1", StepMethod::Execute, 1);
    harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Terminate as i32,
            ..StopFlowRequest::default()
        }),
    }));
    let lock_rows = harness
        .state
        .rows
        .keys()
        .filter(|(column_family, key)| {
            *column_family == ColumnFamily::Flow
                && dexzd_keyspace::parse_run_key(key)
                    .is_ok_and(|parsed| parsed.table == RunTable::LockTable)
        })
        .count();
    assert_eq!(lock_rows, 0, "no lock row survives a closed Flow");
}

/// Value-table bookkeeping read straight from the harness state.
impl Harness {
    fn set_attribute(
        &mut self,
        attribute_key: &str,
        value: Value,
        request_id: &str,
    ) -> ApplyOutcome {
        self.set_attributes(
            AttributeWrite {
                key: attribute_key.to_owned(),
                value: Some(value),
                ..AttributeWrite::default()
            },
            Vec::new(),
            request_id,
        )
    }

    fn set_hard_delete_attribute(
        &mut self,
        attribute_key: &str,
        object_id: &str,
        request_id: &str,
    ) -> ApplyOutcome {
        self.set_attributes(
            AttributeWrite {
                key: attribute_key.to_owned(),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            },
            vec![HardDeleteObjectReference {
                write_index: 0,
                object_id: object_id.to_owned(),
                size_bytes: 500,
                is_string_value: true,
            }],
            request_id,
        )
    }

    fn set_attributes(
        &mut self,
        write: AttributeWrite,
        hard_delete_objects: Vec<HardDeleteObjectReference>,
        request_id: &str,
    ) -> ApplyOutcome {
        let outcome = self.apply(Command::AttributesSet(AttributesSetCommand {
            request: Some(SetAttributesRequest {
                attributes: vec![write],
                request_id: request_id.to_owned(),
                ..SetAttributesRequest::default()
            }),
            hard_delete_objects,
            request_fingerprint: request_id.as_bytes().to_vec(),
        }));
        assert!(
            !matches!(outcome.reply.reply, Some(command_reply::Reply::Error(_))),
            "setting Attributes succeeds: {:?}",
            outcome.reply
        );
        outcome
    }

    fn harness_run_id(&self) -> RunId {
        RunId::from_slice(&self.run_id).expect("the harness has a run")
    }

    fn decoded_row<RowMessage: Message + Default>(&self, key: &[u8]) -> Option<RowMessage> {
        self.state
            .rows
            .get(&(ColumnFamily::Flow, key.to_vec()))
            .map(|bytes| RowMessage::decode(bytes.as_slice()).expect("the row decodes"))
    }

    fn attribute(&self, attribute_key: &str) -> Option<AttributeRecord> {
        self.decoded_row(&run_named_key(
            self.context.flow_hash,
            self.harness_run_id(),
            RunTable::Attribute,
            attribute_key,
        ))
    }

    fn step_execution(&self, step_execution_id: &str) -> StepExecutionRecord {
        self.step_execution_if_present(step_execution_id)
            .expect("the Step execution exists")
    }

    /// Returns the Step's row, or None after a completion or plain cancellation deleted it.
    fn step_execution_if_present(&self, step_execution_id: &str) -> Option<StepExecutionRecord> {
        self.decoded_row(&run_named_key(
            self.context.flow_hash,
            self.harness_run_id(),
            RunTable::StepExecution,
            step_execution_id,
        ))
    }

    fn hard_delete_current_object(&self, attribute_key: &str) -> Option<HardDeleteObjectRecord> {
        self.decoded_row(&hard_delete_current_key(
            self.context.flow_hash,
            self.harness_run_id(),
            attribute_key,
        ))
    }

    fn hard_delete_pending_object(&self, object_id: &str) -> Option<HardDeleteObjectRecord> {
        self.decoded_row(&hard_delete_pending_key(
            self.context.flow_hash,
            self.harness_run_id(),
            object_id,
        ))
    }

    fn value_birth(&self, value_id: ValueId) -> ValueBirthRecord {
        self.decoded_row(&value_row_key(
            self.context.flow_hash,
            self.harness_run_id(),
            RunTable::ValueBirth,
            value_id,
        ))
        .expect("the value has a birth row")
    }

    fn holder_count(&self, value_id: ValueId) -> usize {
        let prefix = value_holder_key(self.context.flow_hash, self.harness_run_id(), value_id, &[]);
        let (start, end) = prefix_range(&prefix);
        self.state
            .rows
            .range((ColumnFamily::Flow, start)..(ColumnFamily::Flow, end))
            .count()
    }

    /// Seqs of the table G rows of the value, in key order.
    fn garbage_seqs(&self, value_id: ValueId) -> Vec<u64> {
        let prefix = run_singleton_key(
            self.context.flow_hash,
            self.harness_run_id(),
            RunTable::ValueGarbage,
        );
        let (start, end) = prefix_range(&prefix);
        let value_suffix = value_id.to_key_suffix();
        self.state
            .rows
            .range((ColumnFamily::Flow, start)..(ColumnFamily::Flow, end))
            .filter_map(|((_, key), _)| {
                let suffix = &key[prefix.len()..];
                let (seq, id) = suffix.split_at(8);
                (id == value_suffix).then(|| u64::from_be_bytes(seq.try_into().expect("8 bytes")))
            })
            .collect()
    }
}

fn table_value_id(stored: Option<&StoredValue>) -> ValueId {
    let Some(StoredValue {
        kind: Some(stored_value::Kind::TableValue(reference)),
    }) = stored
    else {
        panic!("expected a table value, got {stored:?}");
    };
    let value_id = reference.value_id.expect("table values have an ID");
    ValueId {
        run_seq: value_id.run_seq,
        index_in_command: value_id.index_in_command,
    }
}

#[test]
fn a_plain_write_over_a_hard_delete_attribute_schedules_the_object_for_deletion() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_hard_delete_attribute("document", "object-1", "set-1");
    assert!(harness.hard_delete_current_object("document").is_some());

    let outcome = harness.set_attributes(
        AttributeWrite {
            key: "document".to_owned(),
            value: Some(string_value(&"x".repeat(500))),
            ..AttributeWrite::default()
        },
        Vec::new(),
        "set-2",
    );

    assert!(outcome.effects.iter().any(|effect| matches!(
        effect,
        ApplyEffect::HardDeleteObjectsPending { object_ids, .. } if object_ids == &["object-1"]
    )));
    assert!(harness.hard_delete_current_object("document").is_none());
    assert!(harness.hard_delete_pending_object("object-1").is_some());
    let attribute = harness.attribute("document").expect("the Attribute exists");
    assert!(!attribute.is_hard_delete_on_null);
    assert_eq!(
        harness.holder_count(table_value_id(attribute.value.as_ref())),
        1
    );
}

#[test]
fn a_hard_delete_write_over_a_plain_attribute_releases_the_value() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_attribute("document", string_value(&"x".repeat(500)), "set-1");
    let value_id = table_value_id(
        harness
            .attribute("document")
            .expect("the Attribute exists")
            .value
            .as_ref(),
    );
    assert_eq!(harness.holder_count(value_id), 1);

    harness.set_hard_delete_attribute("document", "object-1", "set-2");

    assert_eq!(harness.holder_count(value_id), 0);
    let garbage_seqs = harness.garbage_seqs(value_id);
    assert_eq!(garbage_seqs.len(), 1);
    assert_eq!(harness.value_birth(value_id).garbage_seq, garbage_seqs[0]);
    assert!(harness.hard_delete_current_object("document").is_some());
}

#[test]
fn a_closed_run_accepts_only_hard_delete_erases_and_deduplicates_them() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("start"));
    harness.set_hard_delete_attribute("secret", "secret-object", "set-secret");
    harness.set_hard_delete_attribute("retained", "retained-object", "set-retained");
    harness.set_attribute("plain", string_value("visible"), "set-plain");
    harness.set_hard_delete_attribute("overwritten", "overwritten-object", "set-overwritten");
    harness.set_attribute(
        "overwritten",
        string_value("replacement"),
        "replace-overwritten",
    );
    harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Terminate as i32,
            ..StopFlowRequest::default()
        }),
    }));
    let closed_record = harness.run_record();
    let erase = AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes: vec![AttributeWrite {
                key: "secret".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::NullValue(0)),
                }),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            }],
            request_id: "erase-secret".to_owned(),
            ..SetAttributesRequest::default()
        }),
        request_fingerprint: b"erase-secret".to_vec(),
        ..AttributesSetCommand::default()
    };
    let state_before_erase = MemoryState {
        rows: harness.state.rows.clone(),
    };
    let erased = harness.apply(Command::AttributesSet(erase.clone()));
    assert!(!is_error(&erased.reply, 5), "closed erase succeeds");
    assert!(harness.attribute("secret").is_none());
    assert!(harness.hard_delete_current_object("secret").is_none());
    assert!(
        harness
            .hard_delete_pending_object("secret-object")
            .is_some()
    );
    assert!(!erased.effects.iter().any(|effect| matches!(
        effect,
        ApplyEffect::WakeWaiters {
            change: dexzd_apply::WaitableChange::AttributesChanged { .. },
            ..
        }
    )));
    let after_erase = harness.run_record();
    assert_eq!(after_erase.status, closed_record.status);
    assert_eq!(after_erase.close, closed_record.close);
    assert_eq!(after_erase.closed_at_micros, closed_record.closed_at_micros);
    assert_eq!(after_erase.current_attempt, closed_record.current_attempt);
    let history_prefix = run_singleton_key(
        harness.context.flow_hash,
        harness.harness_run_id(),
        RunTable::HistoryRecord,
    );
    let recorded_command = harness
        .state
        .rows
        .iter()
        .rfind(|((column_family, key), _)| {
            *column_family == ColumnFamily::History && key.starts_with(&history_prefix)
        })
        .map(|(_, value)| HistoryRecord::decode(value.as_slice()).expect("history decodes"))
        .and_then(|record| record.command)
        .expect("the erase command is recorded in history");
    let replayed_erase =
        apply_flow_command(&harness.context, &state_before_erase, &recorded_command)
            .expect("the recorded erase applies");
    let mut replayed_state = state_before_erase;
    replayed_state.commit(&replayed_erase);
    assert_eq!(replayed_state.rows, harness.state.rows);
    let repeated = harness.apply(Command::AttributesSet(erase));
    assert_eq!(repeated.reply, erased.reply);
    assert!(repeated.writes.is_empty());

    for attributes in [
        vec![AttributeWrite {
            key: "plain".to_owned(),
            value: Some(Value {
                kind: Some(value::Kind::NullValue(0)),
            }),
            ..AttributeWrite::default()
        }],
        vec![AttributeWrite {
            key: "plain".to_owned(),
            value: Some(string_value("changed")),
            ..AttributeWrite::default()
        }],
        vec![AttributeWrite {
            key: "overwritten".to_owned(),
            value: Some(Value {
                kind: Some(value::Kind::NullValue(0)),
            }),
            is_hard_delete_on_null: true,
            ..AttributeWrite::default()
        }],
        vec![AttributeWrite {
            key: "missing".to_owned(),
            value: Some(Value {
                kind: Some(value::Kind::NullValue(0)),
            }),
            is_hard_delete_on_null: true,
            ..AttributeWrite::default()
        }],
        vec![
            AttributeWrite {
                key: "secret".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::NullValue(0)),
                }),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "plain".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::NullValue(0)),
                }),
                ..AttributeWrite::default()
            },
        ],
    ] {
        let rejected = harness.apply(Command::AttributesSet(AttributesSetCommand {
            request: Some(SetAttributesRequest {
                attributes,
                ..SetAttributesRequest::default()
            }),
            ..AttributesSetCommand::default()
        }));
        assert!(is_error(&rejected.reply, 5));
        assert!(rejected.writes.is_empty());
    }
    for (expected_code, command) in [
        (
            5,
            AttributesSetCommand {
                request: Some(SetAttributesRequest {
                    action_permission_mappings: Some(ActionPermissionMappings::default()),
                    attributes: vec![AttributeWrite {
                        key: "retained".to_owned(),
                        value: Some(Value {
                            kind: Some(value::Kind::NullValue(0)),
                        }),
                        ..AttributeWrite::default()
                    }],
                    ..SetAttributesRequest::default()
                }),
                ..AttributesSetCommand::default()
            },
        ),
        (
            3,
            AttributesSetCommand {
                request: Some(SetAttributesRequest {
                    attributes: vec![AttributeWrite {
                        key: "retained".to_owned(),
                        value: Some(Value {
                            kind: Some(value::Kind::NullValue(0)),
                        }),
                        ..AttributeWrite::default()
                    }],
                    ..SetAttributesRequest::default()
                }),
                hard_delete_objects: vec![HardDeleteObjectReference {
                    write_index: 0,
                    object_id: "unexpected-object".to_owned(),
                    size_bytes: 1,
                    is_string_value: true,
                }],
                ..AttributesSetCommand::default()
            },
        ),
        (
            5,
            AttributesSetCommand {
                request: Some(SetAttributesRequest::default()),
                ..AttributesSetCommand::default()
            },
        ),
    ] {
        let rejected = harness.apply(Command::AttributesSet(command));
        assert!(is_error(&rejected.reply, expected_code));
        assert!(rejected.writes.is_empty());
    }
    assert!(harness.attribute("plain").is_some());

    harness.apply(Command::HardDeleteObjectsDeleted(
        HardDeleteObjectsDeletedCommand {
            object_ids: vec!["secret-object".to_owned()],
        },
    ));
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 0,
            kind: Some(timer_id::Kind::Retention(RetentionTimerId {})),
        }],
    }));
    let purge_command = harness.command(Command::RunPurge(RunPurgeCommand {}));
    let purged = apply_flow_command(&harness.context, &harness.state, &purge_command)
        .expect("purge applies");
    harness.state.commit(&purged);
    let purged_erase_command = harness.command(Command::AttributesSet(AttributesSetCommand {
        request: Some(SetAttributesRequest {
            attributes: vec![AttributeWrite {
                key: "secret".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::NullValue(0)),
                }),
                is_hard_delete_on_null: true,
                ..AttributeWrite::default()
            }],
            request_id: "after-purge".to_owned(),
            ..SetAttributesRequest::default()
        }),
        request_fingerprint: b"after-purge".to_vec(),
        ..AttributesSetCommand::default()
    }));
    let purged_erase = apply_flow_command(&harness.context, &harness.state, &purged_erase_command)
        .expect("the purged run rejects the erase");
    assert!(matches!(
        purged_erase.reply.reply,
        Some(command_reply::Reply::Error(error))
            if error.grpc_code == 5 && error.sub_status == ErrorSubStatus::FlowNotExists as i32
    ));
}

#[test]
fn rewriting_an_attribute_with_its_own_reference_keeps_the_value_held() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.set_attribute("report", string_value(&"x".repeat(500)), "set-1");
    let attribute = harness.attribute("report").expect("the Attribute exists");
    let value_id = table_value_id(attribute.value.as_ref());
    let reference = ValueReference {
        run_id: harness.harness_run_id(),
        value_id,
    }
    .to_string();

    harness.set_attribute(
        "report",
        Value {
            kind: Some(value::Kind::InternalBlobIdForStringValue(reference)),
        },
        "set-2",
    );

    let rewritten = harness.attribute("report").expect("the Attribute exists");
    assert!(rewritten.written_seq > attribute.written_seq);
    assert_eq!(table_value_id(rewritten.value.as_ref()), value_id);
    assert_eq!(harness.holder_count(value_id), 1);
    assert!(harness.garbage_seqs(value_id).is_empty());
    assert_eq!(harness.value_birth(value_id).garbage_seq, 0);

    // The value enters table G exactly once when the Attribute finally lets it go.
    harness.set_attribute("report", string_value("small"), "set-3");
    assert_eq!(harness.holder_count(value_id), 0);
    let garbage_seqs = harness.garbage_seqs(value_id);
    assert_eq!(garbage_seqs.len(), 1);
    assert_eq!(harness.value_birth(value_id).garbage_seq, garbage_seqs[0]);
}

#[test]
fn exhausted_retries_release_the_heartbeat_checkpoint() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.step_options = Some(StepOptions {
        wait_for_retry_policy: Some(RetryPolicy {
            maximum_attempts: 1,
            ..RetryPolicy::default()
        }),
        ..StepOptions::default()
    });
    harness.start(request);
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.apply(Command::StepAttemptHeartbeat(StepAttemptHeartbeatCommand {
        task_id: Vec::new(),
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        checkpoint: Some(step_attempt_heartbeat_command::Checkpoint::Value(
            string_value(&"c".repeat(500)),
        )),
    }));
    let invocation = harness
        .step_execution("ChargeStep-1")
        .invocation
        .expect("the attempt is running");
    let value_id = table_value_id(invocation.heartbeat_checkpoint.as_ref());
    assert_eq!(harness.holder_count(value_id), 1);

    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        kind: 1,
        worker_error: Some(WorkerErrorResponse {
            detail: "boom".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    }));

    assert_eq!(harness.run_record().status, FlowStatus::Failed as i32);
    assert_eq!(harness.holder_count(value_id), 0);
    assert_eq!(harness.garbage_seqs(value_id).len(), 1);
}

fn history_events(outcome: &ApplyOutcome) -> Vec<flow_history_event::Payload> {
    outcome
        .writes
        .iter()
        .filter_map(|write| match write {
            StateWrite::Put {
                column_family: ColumnFamily::History,
                value,
                ..
            } => HistoryRecord::decode(value.as_slice()).ok(),
            _ => None,
        })
        .flat_map(|record| record.events)
        .filter_map(|event| event.payload)
        .collect()
}

#[test]
fn a_result_without_a_matching_response_fails_the_step_without_retry() {
    let wrong_method =
        step_method_completed_command::Response::Execute(InvokeExecuteMethodResponse::default());
    for response in [None, Some(wrong_method)] {
        let mut harness = Harness::new("order-1");
        harness.start(start_request("request-1"));
        harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);

        let outcome = harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
            invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
            attempt: 1,
            response,
            app_worker_id: "worker-a".to_owned(),
            ..StepMethodCompletedCommand::default()
        }));

        assert!(!is_error(&outcome.reply, 9), "{:?}", outcome.reply);
        let record = harness.run_record();
        assert_eq!(record.status, FlowStatus::Failed as i32);
        assert!(
            record
                .close
                .expect("the run is closed")
                .error_message
                .contains("does not match its running method")
        );
        let step = harness.step_execution("ChargeStep-1");
        assert_eq!(step.phase, StepExecutionPhase::Failed as i32);
        assert!(step.invocation.is_none());
        assert!(
            harness
                .complete_wait_for("ChargeStep-1", 1)
                .writes
                .is_empty(),
            "a repeated result is stale"
        );
    }
}

#[test]
fn the_timeout_handler_waits_for_its_declared_locks() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.flow_timeout_seconds = 30;
    request.step_options = Some(locking_options("counter"));
    request.flow_start_options = Some(FlowStartOptions {
        timeout_handler_options: Some(FlowTimeoutHandlerOptions {
            lock_attribute_keys: vec!["counter".to_owned()],
            ..FlowTimeoutHandlerOptions::default()
        }),
        ..FlowStartOptions::default()
    });
    harness.start_with_timeout_policy(request, FlowTimeoutPolicy::Handler);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);

    let fired = harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));
    assert_eq!(
        pending_invocations(&fired),
        vec![(
            "sys:timeout_handler-1".to_owned(),
            StepMethod::Execute as i32,
            1
        )]
    );
    assert!(
        is_aborted(&harness.start_attempt("sys:timeout_handler-1", StepMethod::Execute, 1)),
        "ChargeStep-1 holds counter"
    );

    harness.complete_execute("ChargeStep-1", 1, StepDecision::default());
    let handler = harness.start_attempt("sys:timeout_handler-1", StepMethod::Execute, 1);
    assert!(
        !matches!(handler.reply.reply, Some(command_reply::Reply::Error(_))),
        "{:?}",
        handler.reply
    );
}

#[test]
fn an_exhausted_step_releases_its_values_and_its_failure_event_keeps_the_snapshot() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.step_input = Some(string_value(&"i".repeat(500)));
    request.flow_start_options = Some(FlowStartOptions {
        attributes: vec![AttributeWrite {
            key: "limit".to_owned(),
            value: Some(string_value("ten")),
            ..AttributeWrite::default()
        }],
        ..FlowStartOptions::default()
    });
    request.step_options = Some(StepOptions {
        execute_retry_policy: Some(RetryPolicy {
            maximum_attempts: 1,
            ..RetryPolicy::default()
        }),
        ..StepOptions::default()
    });
    harness.start(request);
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::WaitFor)),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                upsert_step_exe_locals: vec![Kv {
                    key: "draft".to_owned(),
                    value: Some(string_value(&"d".repeat(500))),
                }],
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        app_worker_id: "worker-a".to_owned(),
        ..StepMethodCompletedCommand::default()
    }));
    let step = harness.step_execution("ChargeStep-1");
    let input_value_id = table_value_id(step.input.as_ref());
    let local_value_id = table_value_id(step.locals[0].value.as_ref());
    // The start Step's input is also held for the whole run (plan D12).
    assert_eq!(harness.holder_count(input_value_id), 2);
    assert_eq!(harness.holder_count(local_value_id), 1);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);

    let failed = harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(key("ChargeStep-1", StepMethod::Execute)),
        attempt: 1,
        kind: 1,
        worker_error: Some(WorkerErrorResponse {
            detail: "boom".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    }));

    let failure_inputs: Vec<_> = history_events(&failed)
        .into_iter()
        .filter_map(|payload| match payload {
            flow_history_event::Payload::StepExecuteFailed(event) => event.input,
            _ => None,
        })
        .collect();
    assert_eq!(failure_inputs.len(), 1);
    assert_eq!(
        failure_inputs[0].attributes,
        vec![Kv {
            key: "limit".to_owned(),
            value: Some(string_value("ten")),
        }]
    );
    let step = harness.step_execution("ChargeStep-1");
    assert_eq!(step.phase, StepExecutionPhase::Failed as i32);
    assert!(step.input.is_none() && step.locals.is_empty());
    assert_eq!(harness.holder_count(input_value_id), 1);
    assert_eq!(harness.holder_count(local_value_id), 0);
    assert_eq!(harness.run_record().status, FlowStatus::Failed as i32);
}

#[test]
fn id_reuse_records_the_previous_runs_termination_as_a_replayable_stop() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    let previous_run_id = harness.harness_run_id();
    let state_before_reuse = harness.state.rows.clone();
    let mut request = start_request("request-2");
    request.flow_start_options = Some(FlowStartOptions {
        id_reuse_policy: IdReusePolicy::AllowTerminateIfRunning as i32,
        ..FlowStartOptions::default()
    });

    harness.start(request);

    let previous_run_prefix = run_prefix(harness.context.flow_hash, previous_run_id);
    let previous_run_rows = |rows: &BTreeMap<(ColumnFamily, Vec<u8>), Vec<u8>>| {
        rows.iter()
            .filter(|((_, key), _)| key.starts_with(&previous_run_prefix))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<Vec<_>>()
    };
    let history_prefix = run_singleton_key(
        harness.context.flow_hash,
        previous_run_id,
        RunTable::HistoryRecord,
    );
    let last_history_record = harness
        .state
        .rows
        .iter()
        .rfind(|((column_family, key), _)| {
            *column_family == ColumnFamily::History && key.starts_with(&history_prefix)
        })
        .map(|(_, value)| HistoryRecord::decode(value.as_slice()).expect("the record decodes"))
        .expect("the previous run has history");
    let recorded = last_history_record
        .command
        .expect("the record keeps its command");
    assert_eq!(recorded.run_id, previous_run_id.as_bytes().to_vec());
    let Some(Command::FlowStop(stop)) = &recorded.command else {
        panic!("expected a recorded stop, got {:?}", recorded.command);
    };
    assert_eq!(
        stop.request.as_ref().map(|request| request.stop_type),
        Some(StopType::Terminate as i32)
    );

    let mut replayed = MemoryState {
        rows: state_before_reuse,
    };
    let outcome =
        apply_flow_command(&harness.context, &replayed, &recorded).expect("apply succeeds");
    replayed.commit(&outcome);
    assert_eq!(
        previous_run_rows(&replayed.rows),
        previous_run_rows(&harness.state.rows),
        "replaying the recorded stop rebuilds the previous run exactly"
    );
}

#[test]
fn a_flow_without_a_start_step_type_starts_without_any_step() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.start_step_type = String::new();

    let outcome = harness.start(request);

    assert!(
        matches!(&outcome.reply.reply, Some(command_reply::Reply::StartFlow(reply)) if !reply.is_existing_run),
        "{:?}",
        outcome.reply
    );
    assert!(pending_invocations(&outcome).is_empty());
    let step_prefix = run_singleton_key(
        harness.context.flow_hash,
        harness.harness_run_id(),
        RunTable::StepExecution,
    );
    assert!(
        !harness
            .state
            .rows
            .keys()
            .any(|(_, key)| key.starts_with(&step_prefix)),
        "no Step execution exists"
    );
    assert_eq!(harness.run_record().status, FlowStatus::Running as i32);
    harness.set_attribute("status", string_value("ready"), "set-1");
}

#[test]
fn an_oversized_input_without_a_start_step_type_is_rejected() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.start_step_type = String::new();
    request.step_input = Some(string_value(&"i".repeat(17 << 20)));

    let outcome = harness.start(request);

    assert!(is_error(&outcome.reply, 3), "{:?}", outcome.reply);
    assert!(outcome.writes.is_empty());
}

#[test]
fn force_fail_uses_the_string_close_input_as_the_message_and_keeps_no_result() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.complete_wait_for("ChargeStep-1", 1);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    let decision = StepDecision {
        close_decision: Some(CloseDecision {
            close_decision_type: CloseDecisionType::ForceFail as i32,
            close_input: Some(string_value("a failing message")),
            ..CloseDecision::default()
        }),
        ..StepDecision::default()
    };

    harness.complete_execute("ChargeStep-1", 1, decision);

    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    let close = record.close.expect("the run is closed");
    assert_eq!(
        close.error_type,
        dexzd_protocol::dex::FlowErrorType::StepDecisionFailingFlow as i32
    );
    assert_eq!(close.error_message, "a failing message");
    assert!(close.results.is_empty(), "ForceFail keeps no Flow result");
}

#[test]
fn an_oversized_force_fail_message_fails_the_attempt_as_value_too_large() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));
    harness.start_attempt("ChargeStep-1", StepMethod::WaitFor, 1);
    harness.complete_wait_for("ChargeStep-1", 1);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    let decision = StepDecision {
        close_decision: Some(CloseDecision {
            close_decision_type: CloseDecisionType::ForceFail as i32,
            close_input: Some(string_value(&"m".repeat(17 << 20))),
            ..CloseDecision::default()
        }),
        ..StepDecision::default()
    };

    harness.complete_execute("ChargeStep-1", 1, decision);

    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Failed as i32);
    let close = record.close.expect("the run is closed");
    assert_eq!(
        close.error_type,
        dexzd_protocol::dex::FlowErrorType::WorkerApiFail as i32,
        "the oversized result fails the attempt, which fails the Flow"
    );
    assert!(close.error_message.len() < 1 << 20);
}

fn skip_wait_for_movement(step_type: &str) -> StepMovement {
    StepMovement {
        step_type: step_type.to_owned(),
        step_options: Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
        ..StepMovement::default()
    }
}

fn go_to(step_types: &[&str]) -> StepDecision {
    StepDecision {
        next_steps: step_types
            .iter()
            .map(|step_type| skip_wait_for_movement(step_type))
            .collect(),
        ..StepDecision::default()
    }
}

#[test]
fn canceling_sibling_steps_spares_the_same_type_under_another_parent() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.step_options = Some(StepOptions {
        skip_wait_for: true,
        ..StepOptions::default()
    });
    harness.start(request);
    harness.start_attempt("ChargeStep-1", StepMethod::Execute, 1);
    harness.complete_execute(
        "ChargeStep-1",
        1,
        go_to(&["FirstParentStep", "SecondParentStep"]),
    );
    harness.start_attempt("FirstParentStep-1", StepMethod::Execute, 1);
    harness.complete_execute(
        "FirstParentStep-1",
        1,
        go_to(&["WinnerStep", "WaitingStep"]),
    );
    harness.start_attempt("SecondParentStep-1", StepMethod::Execute, 1);
    harness.complete_execute("SecondParentStep-1", 1, go_to(&["WaitingStep"]));
    harness.start_attempt("WinnerStep-1", StepMethod::Execute, 1);

    harness.complete_execute(
        "WinnerStep-1",
        1,
        StepDecision {
            cancel_sibling_step_types: vec!["WaitingStep".to_owned()],
            ..go_to(&["FinalStep"])
        },
    );

    assert!(
        harness.step_execution_if_present("WaitingStep-1").is_none(),
        "the sibling under FirstParentStep-1 is canceled, which deletes its row"
    );
    assert_ne!(
        harness.step_execution("WaitingStep-2").phase,
        StepExecutionPhase::Canceled as i32,
        "the same Step type under SecondParentStep-1 keeps running"
    );
}

fn flow_closed_messages(outcome: &ApplyOutcome) -> Vec<String> {
    history_events(outcome)
        .into_iter()
        .filter_map(|payload| match payload {
            flow_history_event::Payload::FlowClosed(closed) => Some(closed.error_message),
            _ => None,
        })
        .collect()
}

#[test]
fn a_canceled_flow_reports_no_message_like_the_go_server() {
    let mut harness = Harness::new("order-1");
    let mut request = start_request("request-1");
    request.flow_timeout_seconds = 30;
    harness.start_with_timeout_policy(request, FlowTimeoutPolicy::Cancel);

    let fired = harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));

    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Canceled as i32);
    assert_eq!(record.close.expect("closed").error_message, "");
    assert_eq!(flow_closed_messages(&fired), vec![String::new()]);

    let mut stopped_harness = Harness::new("order-2");
    stopped_harness.start(start_request("request-1"));
    let stopped = stopped_harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Cancel as i32,
            reason: "bye".to_owned(),
            ..StopFlowRequest::default()
        }),
    }));
    assert_eq!(
        stopped_harness
            .run_record()
            .close
            .expect("closed")
            .error_message,
        ""
    );
    assert_eq!(flow_closed_messages(&stopped), vec![String::new()]);
}

#[test]
fn a_terminated_flow_keeps_the_reason_only_in_history() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));

    let stopped = harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Terminate as i32,
            reason: "terminated".to_owned(),
            ..StopFlowRequest::default()
        }),
    }));

    let record = harness.run_record();
    assert_eq!(record.status, FlowStatus::Terminated as i32);
    assert_eq!(record.close.expect("closed").error_message, "");
    assert_eq!(
        flow_closed_messages(&stopped),
        vec!["terminated".to_owned()]
    );
}

#[test]
fn an_empty_termination_reason_uses_the_go_default_in_history() {
    let mut harness = Harness::new("order-1");
    harness.start(start_request("request-1"));

    let stopped = harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Terminate as i32,
            ..StopFlowRequest::default()
        }),
    }));

    assert_eq!(
        flow_closed_messages(&stopped),
        vec!["Force termiantion from user".to_owned()]
    );
    assert_eq!(
        harness.run_record().close.expect("closed").error_message,
        ""
    );
}
