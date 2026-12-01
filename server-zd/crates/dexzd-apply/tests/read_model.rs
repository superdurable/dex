// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Command-driven checks of the search projection and public read model.

use std::collections::BTreeMap;

use dexzd_apply::read_model::{
    ReadModelError, StepCompletionState, get_attributes, get_channel_messages, get_flow_state,
    get_flow_summary, get_history_events, get_search_document, is_flow_closed,
    is_history_event_available, list_search_documents, load_blobs, match_attribute, resolve_run_id,
    search_order_index_keys_of_document, step_completion_state,
};
use dexzd_apply::values::run_state_budget_usage;
use dexzd_apply::{
    ApplyContext, ApplyOutcome, FlowStateReader, StateReadError, StateRow, StateWrite,
    apply_flow_command, apply_staged_time_travel_for_test, is_unstaged_time_travel_for_test,
    stage_time_travel_for_test,
};
use dexzd_keyspace::row_keys::{
    attempt_record_key, flow_list_index_key, prefix_range, run_named_key, run_singleton_key,
    tenant_run_index_key,
};
use dexzd_keyspace::{
    ColumnFamily, IndexKind, PartitionHasher, RunId, RunTable, TenantId, run_table_prefix,
};
use dexzd_protocol::dex::{
    ActionPermissionMapping, ActionPermissionMappings, ActiveStepPhase, AttributeMatch,
    AttributeMatchOperator, AttributeWrite, ChannelMessage, CloseDecision, CloseDecisionType,
    ConditionStatus, ExecuteMethodFailurePolicy, FlowClosedHistoryEvent, FlowConfig, FlowErrorType,
    FlowResetType, FlowStartOptions, FlowStatus, FlowTimeoutPolicy, IndexConfig, IndexType,
    InternalTimerStatus, InvokeExecuteMethodResponse, InvokeWaitForMethodResponse,
    LoadBlobRequestEntry, PublishToChannelRequest, PullRouting, PullRoutingSource,
    RecoveryErrorInfo, ResetFlowRequest, RetryPolicy, SetAttributesRequest, SkipTimerRequest,
    StartFlowRequest, StepDecision, StepDurability, StepMethodEventContext, StepMethodOptions,
    StepMovement, StepOptions, StopFlowRequest, StopType, TimerCondition, TimerResult,
    UpdateFlowConfigRequest, Value, WaitForMethodFailurePolicy, WaitingCondition,
    WaitingConditionType, WorkerErrorResponse, WorkerTarget, flow_history_event, value,
};
use dexzd_protocol::dexzd::v1::{
    AttemptRecord, AttributesSetCommand, ChannelPublishCommand, ConditionResultsRecord,
    FlowCommand, FlowConfigUpdateCommand, FlowStartCommand, FlowStopCommand, FlowTimeoutTimerId,
    HardDeleteObjectReference, RetryBackoffTimerId, RunRecord, RunSettings, RunStorageUsage,
    StepAttemptFailedCommand, StepAttemptFailureKind, StepAttemptStartedCommand,
    StepExecutionPhase, StepExecutionRecord, StepInvocationKey, StepMethod,
    StepMethodCompletedCommand, StoredFlowResult, TimeTravelCommand, TimerId, TimerSkipCommand,
    TimersFiredCommand, WaitConditionTimerId, command_reply, flow_command::Command,
    step_method_completed_command, timer_id,
};
use prost::Message;

#[derive(Default)]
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
                    let removed: Vec<_> = self
                        .rows
                        .range((*column_family, start.clone())..(*column_family, end.clone()))
                        .map(|(key, _)| key.clone())
                        .collect();
                    for key in removed {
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
    flow_id: String,
    run_id: RunId,
    now_micros: i64,
    is_transactional_rpc_in_flight: bool,
    checkpoint_command_threshold: u32,
    checkpoint_row_write_bytes_threshold: u64,
}

impl Harness {
    fn new() -> Self {
        Self::new_for_flow("order-1", RunId([1; 16]))
    }

    fn new_for_flow(flow_id: &str, run_id: RunId) -> Self {
        let hasher = PartitionHasher::new(&[7; 16], 1024).expect("valid partition hasher");
        let flow_hash = hasher.flow_hash(TenantId::DEFAULT, flow_id);
        Self {
            state: MemoryState::default(),
            context: ApplyContext {
                partition: hasher.partition_of(flow_hash),
                flow_hash,
            },
            flow_id: flow_id.to_owned(),
            run_id,
            now_micros: 1_800_000_000_000_000,
            is_transactional_rpc_in_flight: false,
            checkpoint_command_threshold: 0,
            checkpoint_row_write_bytes_threshold: 0,
        }
    }

    fn apply(&mut self, body: Command) -> ApplyOutcome {
        self.now_micros += 1000;
        let is_start = matches!(body, Command::FlowStart(_));
        let command = FlowCommand {
            flow_id: self.flow_id.clone(),
            run_id: if is_start {
                Vec::new()
            } else {
                self.run_id.as_bytes().to_vec()
            },
            behavior_version: 1,
            proposed_at_micros: self.now_micros,
            tenant_id: 0,
            command: Some(body),
            is_transactional_rpc_in_flight: self.is_transactional_rpc_in_flight,
            ..FlowCommand::default()
        };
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
            apply_flow_command(&self.context, &self.state, &command).expect("the command applies");
        let replay = apply_flow_command(&self.context, &self.state, &command)
            .expect("the same command replays");
        assert_eq!(outcome.writes, replay.writes);
        self.state.commit(&outcome);
        outcome
    }

    fn start(&mut self, options: FlowStartOptions, step_options: Option<StepOptions>) {
        self.start_with_timeout(options, step_options, 0);
    }

    fn start_with_timeout(
        &mut self,
        options: FlowStartOptions,
        step_options: Option<StepOptions>,
        flow_timeout_seconds: i32,
    ) {
        let request = StartFlowRequest {
            flow_id: self.flow_id.clone(),
            flow_type: "OrderFlow".to_owned(),
            start_step_type: "ChargeStep".to_owned(),
            step_input: Some(string_value("input")),
            step_options,
            flow_timeout_seconds,
            request_id: "start-1".to_owned(),
            flow_start_options: Some(options),
            ..StartFlowRequest::default()
        };
        let outcome = self.apply(Command::FlowStart(FlowStartCommand {
            new_run_id: self.run_id.as_bytes().to_vec(),
            request: Some(request),
            settings: Some(RunSettings {
                wire_inline_threshold_bytes: 100,
                max_value_bytes: 16 << 20,
                retention_after_close_micros: 7 * 24 * 3600 * 1_000_000,
                request_dedup_capacity: 1000,
                max_run_state_bytes: 1 << 30,
                max_active_step_executions: 10_000,
                history_window_events: 10_000,
                history_prune_chunk_events: 1000,
                max_retained_superseded_bytes: 256 << 20,
                checkpoint_command_threshold: self.checkpoint_command_threshold,
                checkpoint_row_write_bytes_threshold: self.checkpoint_row_write_bytes_threshold,
                ..RunSettings::default()
            }),
            resolved_timeout_policy: FlowTimeoutPolicy::Fail as i32,
            worker_target: Some(WorkerTarget {
                is_pull_mode: true,
                ..WorkerTarget::default()
            }),
            ..FlowStartCommand::default()
        }));
        assert!(outcome.reply.reply.is_some());
    }

    fn set_attributes(
        &mut self,
        attributes: Vec<AttributeWrite>,
        mappings: Option<ActionPermissionMappings>,
        hard_delete_objects: Vec<HardDeleteObjectReference>,
    ) {
        self.apply(Command::AttributesSet(AttributesSetCommand {
            request: Some(SetAttributesRequest {
                attributes,
                action_permission_mappings: mappings,
                ..SetAttributesRequest::default()
            }),
            hard_delete_objects,
            ..AttributesSetCommand::default()
        }));
    }

    fn start_attempt(&mut self, method: StepMethod) {
        self.start_attempt_for("ChargeStep-1", method);
    }

    fn start_attempt_for(&mut self, step_execution_id: &str, method: StepMethod) {
        self.start_attempt_with_routing(step_execution_id, method, None);
    }

    fn start_attempt_with_routing(
        &mut self,
        step_execution_id: &str,
        method: StepMethod,
        pull_routing: Option<PullRouting>,
    ) {
        self.apply(Command::StepAttemptStarted(StepAttemptStartedCommand {
            invocation: Some(StepInvocationKey {
                step_execution_id: step_execution_id.to_owned(),
                method: method as i32,
            }),
            attempt: 1,
            task_id: vec![2; 16],
            pull_routing,
        }));
    }

    fn complete_wait_for(&mut self) {
        self.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
            invocation: Some(StepInvocationKey {
                step_execution_id: "ChargeStep-1".to_owned(),
                method: StepMethod::WaitFor as i32,
            }),
            attempt: 1,
            response: Some(step_method_completed_command::Response::WaitFor(
                InvokeWaitForMethodResponse::default(),
            )),
            ..StepMethodCompletedCommand::default()
        }));
    }

    fn complete_execute(&mut self, decision: StepDecision) {
        self.complete_execute_for("ChargeStep-1", decision);
    }

    fn complete_execute_for(&mut self, step_execution_id: &str, decision: StepDecision) {
        self.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
            invocation: Some(StepInvocationKey {
                step_execution_id: step_execution_id.to_owned(),
                method: StepMethod::Execute as i32,
            }),
            attempt: 1,
            response: Some(step_method_completed_command::Response::Execute(
                InvokeExecuteMethodResponse {
                    step_decision: Some(decision),
                    ..InvokeExecuteMethodResponse::default()
                },
            )),
            ..StepMethodCompletedCommand::default()
        }));
    }

    fn stop(&mut self) {
        self.stop_with(StopType::Cancel);
    }

    fn stop_with(&mut self, stop_type: StopType) {
        self.apply(Command::FlowStop(FlowStopCommand {
            request: Some(StopFlowRequest {
                stop_type: stop_type as i32,
                ..StopFlowRequest::default()
            }),
        }));
    }

    fn set_step_condition_results(&mut self, results: ConditionResultsRecord) {
        let key = run_named_key(
            self.context.flow_hash,
            self.run_id,
            RunTable::StepExecution,
            "ChargeStep-1",
        );
        let bytes = self
            .state
            .rows
            .get_mut(&(ColumnFamily::Flow, key))
            .expect("Step row exists");
        let mut step = StepExecutionRecord::decode(bytes.as_slice()).expect("valid Step row");
        step.condition_results = Some(results);
        *bytes = step.encode_to_vec();
    }

    fn mark_run_purging(&mut self) {
        let key = run_singleton_key(self.context.flow_hash, self.run_id, RunTable::RunRecord);
        let bytes = self
            .state
            .rows
            .get_mut(&(ColumnFamily::Flow, key))
            .expect("run row exists");
        let mut run = RunRecord::decode(bytes.as_slice()).expect("valid run row");
        run.is_purging = true;
        *bytes = run.encode_to_vec();
    }
}

fn search_order_rows(state: &MemoryState) -> Vec<Vec<u8>> {
    state
        .rows
        .keys()
        .filter(|(column_family, key)| {
            *column_family == ColumnFamily::PartitionIndex
                && key.get(2) == Some(&(IndexKind::SearchOrder as u8))
        })
        .map(|(_, key)| key.clone())
        .collect()
}

fn string_value(text: &str) -> Value {
    Value {
        kind: Some(value::Kind::StringValue(text.to_owned())),
    }
}

fn index_config(index_key: &str) -> IndexConfig {
    IndexConfig {
        enable: true,
        index_key: index_key.to_owned(),
        ..IndexConfig::default()
    }
}

fn work_queue_permissions_write(permissions: &[&str]) -> AttributeWrite {
    AttributeWrite {
        key: "DexWorkQueuePermissions".to_owned(),
        value: Some(Value {
            kind: Some(value::Kind::ObjValue(dexzd_protocol::dex::EncodedObject {
                encoding: "json".to_owned(),
                payload: serde_json::to_vec(permissions)
                    .expect("a string slice serializes into JSON"),
            })),
        }),
        index_config: Some(IndexConfig {
            r#type: IndexType::KeywordArray as i32,
            ..index_config("DexWorkQueuePermissions")
        }),
        ..AttributeWrite::default()
    }
}

fn action_permission_mapping(
    attribute_key: &str,
    equal_value: Value,
    required_permission: &str,
) -> ActionPermissionMapping {
    ActionPermissionMapping {
        attribute_key: attribute_key.to_owned(),
        equal_values: vec![equal_value],
        required_permission: required_permission.to_owned(),
    }
}

fn assert_work_queue_permissions(harness: &Harness, expected: &[&str]) {
    let expected: Vec<String> = expected
        .iter()
        .map(|permission| (*permission).to_owned())
        .collect();
    let document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .expect("search document read succeeds")
        .expect("search document exists");
    assert_eq!(document.work_queue_permissions, expected);
    let indexed = document
        .attributes
        .iter()
        .find(|attribute| attribute.index_key == "DexWorkQueuePermissions");
    let attributes = get_attributes(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &["DexWorkQueuePermissions".to_owned()],
        false,
    )
    .expect("Attribute read succeeds");
    if expected.is_empty() {
        assert!(indexed.is_none());
        assert!(attributes.response.attributes.is_empty());
    } else {
        let indexed = indexed.expect("permissions are indexed");
        assert_eq!(indexed.index_type, IndexType::KeywordArray as i32);
        let expected_value =
            work_queue_permissions_write(&expected.iter().map(String::as_str).collect::<Vec<_>>())
                .value;
        assert_eq!(indexed.value.as_ref(), expected_value.as_ref());
        assert_eq!(attributes.response.attributes.len(), 1);
        assert_eq!(
            attributes.response.attributes[0].value.as_ref(),
            expected_value.as_ref()
        );
    }
}

#[test]
fn run_state_budget_usage_reports_recorded_values_and_omits_unknown_ones() {
    let settings_with_budget = |max_run_state_bytes| RunSettings {
        max_run_state_bytes,
        ..RunSettings::default()
    };
    let unknown = RunRecord::default();
    assert_eq!(run_state_budget_usage(&unknown), (None, None));

    let empty_state = RunRecord {
        storage: Some(RunStorageUsage::default()),
        settings: Some(settings_with_budget(64 << 20)),
        ..RunRecord::default()
    };
    assert_eq!(
        run_state_budget_usage(&empty_state),
        (Some(0), Some(64 << 20))
    );

    // Live values count; superseded values and history do not.
    let counted_state = RunRecord {
        storage: Some(RunStorageUsage {
            state_row_bytes: 300,
            live_value_bytes: 200,
            superseded_value_bytes: 1_000,
            history_bytes: 5_000,
            attempt_state_bytes: 100,
        }),
        settings: Some(settings_with_budget(4096)),
        ..RunRecord::default()
    };
    assert_eq!(
        run_state_budget_usage(&counted_state),
        (Some(500), Some(4096))
    );

    // Configuration requires a positive budget, so a zero one is reported as unknown.
    let zero_budget = RunRecord {
        storage: Some(RunStorageUsage::default()),
        settings: Some(settings_with_budget(0)),
        ..RunRecord::default()
    };
    assert_eq!(run_state_budget_usage(&zero_budget), (Some(0), None));
}

#[test]
fn initial_work_queue_permissions_attribute_is_searchable() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![work_queue_permissions_write(&[
                "permission-x",
                "permission-z",
            ])],
            ..FlowStartOptions::default()
        },
        None,
    );
    assert_work_queue_permissions(&harness, &["permission-x", "permission-z"]);
    let permission_set_key = run_singleton_key(
        harness.context.flow_hash,
        harness.run_id,
        RunTable::PermissionSet,
    );
    assert!(
        !harness
            .state
            .rows
            .contains_key(&(ColumnFamily::Flow, permission_set_key))
    );
}

#[test]
fn action_permission_projection_follows_attribute_state_matrix() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![
                AttributeWrite {
                    key: "first".to_owned(),
                    value: Some(string_value("A")),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "second".to_owned(),
                    value: Some(string_value("C")),
                    ..AttributeWrite::default()
                },
                work_queue_permissions_write(&["permission-x", "permission-z"]),
            ],
            ..FlowStartOptions::default()
        },
        None,
    );
    assert_work_queue_permissions(&harness, &["permission-x", "permission-z"]);
    let mappings = ActionPermissionMappings {
        mappings: vec![
            action_permission_mapping("first", string_value("A"), "permission-x"),
            action_permission_mapping("first", string_value("B"), "permission-y"),
            action_permission_mapping("first", string_value("A"), "permission-x"),
            action_permission_mapping("second", string_value("C"), "permission-z"),
        ],
    };
    for (first, second) in [
        (Some("B"), "C"),
        (Some("D"), "C"),
        (Some("D"), "D"),
        (None, "C"),
        (Some("A"), "C"),
    ] {
        harness.set_attributes(
            vec![
                AttributeWrite {
                    key: "first".to_owned(),
                    value: Some(first.map_or_else(
                        || Value {
                            kind: Some(value::Kind::NullValue(0)),
                        },
                        string_value,
                    )),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "second".to_owned(),
                    value: Some(string_value(second)),
                    ..AttributeWrite::default()
                },
            ],
            Some(mappings.clone()),
            Vec::new(),
        );
        assert_work_queue_permissions(&harness, &["permission-x", "permission-y", "permission-z"]);
    }
    let version_before_unchanged_mapping =
        get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .unwrap()
            .version;
    harness.set_attributes(Vec::new(), Some(mappings.clone()), Vec::new());
    assert_eq!(
        get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .unwrap()
            .version,
        version_before_unchanged_mapping
    );
    assert_work_queue_permissions(&harness, &["permission-x", "permission-y", "permission-z"]);
    harness.set_attributes(
        vec![work_queue_permissions_write(&["permission-y"])],
        None,
        Vec::new(),
    );
    assert_work_queue_permissions(&harness, &["permission-y"]);
    harness.set_attributes(Vec::new(), Some(mappings), Vec::new());
    assert_work_queue_permissions(&harness, &["permission-x", "permission-y", "permission-z"]);
}

#[test]
fn invalid_work_queue_permissions_are_rewritten_by_mappings() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "state".to_owned(),
                value: Some(string_value("ready")),
                ..AttributeWrite::default()
            }],
            ..FlowStartOptions::default()
        },
        None,
    );
    let mut invalid = work_queue_permissions_write(&[]);
    invalid.value = Some(string_value("not JSON"));
    harness.set_attributes(vec![invalid.clone()], None, Vec::new());
    harness.set_attributes(
        Vec::new(),
        Some(ActionPermissionMappings {
            mappings: vec![action_permission_mapping(
                "state",
                string_value("ready"),
                "permission-ready",
            )],
        }),
        Vec::new(),
    );
    assert_work_queue_permissions(&harness, &["permission-ready"]);
    invalid.value = Some(Value {
        kind: Some(value::Kind::ObjValue(dexzd_protocol::dex::EncodedObject {
            encoding: "json".to_owned(),
            payload: b"{bad".to_vec(),
        })),
    });
    harness.set_attributes(vec![invalid], None, Vec::new());
    harness.set_attributes(
        Vec::new(),
        Some(ActionPermissionMappings::default()),
        Vec::new(),
    );
    assert_work_queue_permissions(&harness, &[]);
}

#[test]
fn action_permission_mappings_match_only_equal_scalar_values() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![
                AttributeWrite {
                    key: "flag".to_owned(),
                    value: Some(Value {
                        kind: Some(value::Kind::BoolValue(true)),
                    }),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "count".to_owned(),
                    value: Some(Value {
                        kind: Some(value::Kind::IntValue(42)),
                    }),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "ratio".to_owned(),
                    value: Some(Value {
                        kind: Some(value::Kind::DoubleValue(3.5)),
                    }),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "object".to_owned(),
                    value: work_queue_permissions_write(&["x"]).value,
                    ..AttributeWrite::default()
                },
            ],
            ..FlowStartOptions::default()
        },
        None,
    );
    let object_value = work_queue_permissions_write(&["x"]).value.unwrap();
    harness.set_attributes(
        Vec::new(),
        Some(ActionPermissionMappings {
            mappings: vec![
                action_permission_mapping(
                    "flag",
                    Value {
                        kind: Some(value::Kind::BoolValue(true)),
                    },
                    "scalar.bool",
                ),
                action_permission_mapping(
                    "count",
                    Value {
                        kind: Some(value::Kind::IntValue(42)),
                    },
                    "scalar.int",
                ),
                action_permission_mapping(
                    "ratio",
                    Value {
                        kind: Some(value::Kind::DoubleValue(3.5)),
                    },
                    "scalar.float",
                ),
                action_permission_mapping("object", object_value, "object.ignored"),
            ],
        }),
        Vec::new(),
    );
    assert_work_queue_permissions(&harness, &["scalar.bool", "scalar.float", "scalar.int"]);
}

#[test]
fn step_method_attribute_writes_project_action_permissions() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    let mappings = ActionPermissionMappings {
        mappings: vec![
            action_permission_mapping("stage", string_value("waiting"), "step.waiting"),
            action_permission_mapping("stage", string_value("executed"), "step.executed"),
        ],
    };
    harness.start_attempt(StepMethod::WaitFor);
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                upsert_attributes: vec![AttributeWrite {
                    key: "stage".to_owned(),
                    value: Some(string_value("waiting")),
                    ..AttributeWrite::default()
                }],
                action_permission_mappings: Some(mappings.clone()),
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
    assert_work_queue_permissions(&harness, &["step.waiting"]);
    harness.start_attempt(StepMethod::Execute);
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::Execute as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::Execute(
            InvokeExecuteMethodResponse {
                upsert_attributes: vec![AttributeWrite {
                    key: "stage".to_owned(),
                    value: Some(string_value("executed")),
                    ..AttributeWrite::default()
                }],
                action_permission_mappings: Some(mappings),
                ..InvokeExecuteMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
    assert_work_queue_permissions(&harness, &["step.executed", "step.waiting"]);
}

#[test]
fn search_document_tracks_attributes_permissions_active_steps_and_status() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "state".to_owned(),
                value: Some(string_value("new")),
                index_config: Some(index_config("ReviewState")),
                ..AttributeWrite::default()
            }],
            ..FlowStartOptions::default()
        },
        None,
    );
    let mut document =
        get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .unwrap();
    assert_eq!(document.version, 1);
    assert_eq!(document.active_step_types, ["ChargeStep"]);
    assert_eq!(document.attributes[0].index_key, "ReviewState");
    assert_eq!(document.attributes[0].index_type, IndexType::Keyword as i32);
    let running_search_order_keys = search_order_index_keys_of_document(
        harness.context.partition,
        harness.context.flow_hash,
        harness.run_id,
        &document,
    );
    assert_eq!(
        search_order_rows(&harness.state),
        running_search_order_keys.to_vec()
    );
    let search_key = tenant_run_index_key(
        harness.context.partition,
        IndexKind::SearchDocument,
        TenantId::DEFAULT,
        harness.context.flow_hash,
        harness.run_id,
    );
    assert_eq!(
        harness
            .state
            .rows
            .get(&(ColumnFamily::PartitionIndex, search_key)),
        Some(&1_u64.to_be_bytes().to_vec())
    );
    harness.set_attributes(
        vec![
            AttributeWrite {
                key: "state".to_owned(),
                value: Some(string_value("ready")),
                index_config: Some(index_config("ReviewState")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "oversized".to_owned(),
                value: Some(string_value(&"x".repeat(256 * 1024 + 1))),
                index_config: Some(index_config("Oversized")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "large_keyword".to_owned(),
                value: Some(string_value(&"x".repeat(300 * 1024))),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Keyword as i32,
                    ..index_config("LargeKeyword")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "binary_keyword".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::ObjValue(dexzd_protocol::dex::EncodedObject {
                        encoding: "binary".to_owned(),
                        payload: vec![0xff; 1025],
                    })),
                }),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Keyword as i32,
                    ..index_config("BinaryKeyword")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "largest_allowed".to_owned(),
                value: Some(string_value(&"x".repeat(256 * 1024))),
                index_config: Some(index_config("LargestAllowed")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "count".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::IntValue(7)),
                }),
                index_config: Some(index_config("Count")),
                ..AttributeWrite::default()
            },
        ],
        Some(ActionPermissionMappings {
            mappings: vec![ActionPermissionMapping {
                attribute_key: "state".to_owned(),
                equal_values: vec![string_value("ready")],
                required_permission: "approve".to_owned(),
            }],
        }),
        Vec::new(),
    );
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.version, 2);
    assert_eq!(document.attributes.len(), 4);
    assert_eq!(document.attributes[0].index_key, "Count");
    assert_eq!(document.attributes[0].index_type, IndexType::Int as i32);
    assert_eq!(document.attributes[1].index_key, "DexWorkQueuePermissions");
    assert_eq!(
        document.attributes[1].index_type,
        IndexType::KeywordArray as i32
    );
    assert_eq!(document.attributes[2].index_key, "LargestAllowed");
    assert_eq!(document.attributes[3].index_key, "ReviewState");
    assert_eq!(document.work_queue_permissions, ["approve"]);
    let all = get_attributes(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &[],
        true,
    )
    .unwrap();
    assert_eq!(all.response.attributes[0].key, "DexWorkQueuePermissions");
    assert_eq!(
        all.response.attributes[0].value.as_ref().unwrap().kind,
        Some(value::Kind::ObjValue(dexzd_protocol::dex::EncodedObject {
            encoding: "json".to_owned(),
            payload: b"[\"approve\"]".to_vec(),
        }))
    );
    harness.stop();
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.version, 3);
    assert_eq!(document.status, FlowStatus::Canceled as i32);
    assert!(document.active_step_types.is_empty());
    assert!(document.closed_at_micros > 0);
    let closed_search_order_keys = search_order_index_keys_of_document(
        harness.context.partition,
        harness.context.flow_hash,
        harness.run_id,
        &document,
    );
    assert_ne!(closed_search_order_keys, running_search_order_keys);
    assert_eq!(
        search_order_rows(&harness.state),
        closed_search_order_keys.to_vec()
    );
    let old_list_key = flow_list_index_key(
        harness.context.partition,
        TenantId::DEFAULT,
        "OrderFlow",
        FlowStatus::Running as u8,
        harness.context.flow_hash,
        harness.run_id,
    );
    assert!(
        !harness
            .state
            .rows
            .contains_key(&(ColumnFamily::PartitionIndex, old_list_key))
    );
    assert_eq!(
        list_search_documents(
            &harness.state,
            harness.context.partition,
            TenantId::DEFAULT,
            Some("OrderFlow"),
            10,
        )
        .unwrap(),
        vec![document]
    );
}

#[test]
fn search_document_applies_index_writes_in_order_and_validates_typed_values() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "first".to_owned(),
                value: Some(string_value("original")),
                index_config: Some(index_config("Shared")),
                ..AttributeWrite::default()
            }],
            ..FlowStartOptions::default()
        },
        None,
    );
    let array_config = IndexConfig {
        r#type: IndexType::KeywordArray as i32,
        ..index_config("Tags")
    };
    let datetime_config = IndexConfig {
        r#type: IndexType::Datetime as i32,
        ..index_config("DueAt")
    };
    harness.set_attributes(
        vec![
            AttributeWrite {
                key: "second".to_owned(),
                value: Some(string_value("before")),
                index_config: Some(index_config("Shared")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "third".to_owned(),
                value: Some(string_value("latest")),
                index_config: Some(index_config("Shared")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "tags".to_owned(),
                value: Some(string_value("[\"red\", \"blue\"]")),
                index_config: Some(array_config.clone()),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "due".to_owned(),
                value: Some(string_value("2026-10-23T12:34:56Z")),
                index_config: Some(datetime_config.clone()),
                ..AttributeWrite::default()
            },
        ],
        None,
        Vec::new(),
    );
    let mut document =
        get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .unwrap();
    assert_eq!(document.attributes.len(), 3);
    assert_eq!(document.attributes[0].index_key, "DueAt");
    assert_eq!(document.attributes[1].index_key, "Shared");
    assert_eq!(document.attributes[1].value, Some(string_value("latest")));
    assert_eq!(document.attributes[2].index_key, "Tags");
    assert_eq!(
        document.attributes[2].value,
        Some(Value {
            kind: Some(value::Kind::ObjValue(dexzd_protocol::dex::EncodedObject {
                encoding: "json".to_owned(),
                payload: b"[\"red\",\"blue\"]".to_vec(),
            })),
        })
    );
    harness.set_attributes(
        vec![
            AttributeWrite {
                key: "third".to_owned(),
                value: Some(string_value("unindexed")),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "tags".to_owned(),
                value: Some(string_value("not an array")),
                index_config: Some(array_config),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "due".to_owned(),
                value: Some(string_value("not a date")),
                index_config: Some(datetime_config),
                ..AttributeWrite::default()
            },
        ],
        None,
        Vec::new(),
    );
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.attributes[1].value, Some(string_value("latest")));
    assert_eq!(
        document.attributes[2].index_type,
        IndexType::KeywordArray as i32
    );
    harness.set_attributes(
        vec![AttributeWrite {
            key: "third".to_owned(),
            value: None,
            index_config: Some(index_config("Shared")),
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.attributes.len(), 2);
    assert!(
        document
            .attributes
            .iter()
            .all(|value| value.index_key != "Shared")
    );
}

#[test]
fn search_projection_matches_go_scalar_conversions_and_skips_bookkeeping_writes() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "state".to_owned(),
                value: Some(string_value("original")),
                index_config: Some(index_config("Shared")),
                ..AttributeWrite::default()
            }],
            ..FlowStartOptions::default()
        },
        None,
    );
    harness.set_attributes(
        vec![
            AttributeWrite {
                key: "due".to_owned(),
                value: Some(string_value("2026-10-23T20:00:00+08:00")),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Datetime as i32,
                    ..index_config("DueAt")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "flag".to_owned(),
                value: Some(string_value("TRUE")),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Bool as i32,
                    ..index_config("Flag")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "size".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::DoubleValue(1e21)),
                }),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Keyword as i32,
                    ..index_config("Size")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "unbounded".to_owned(),
                value: Some(Value {
                    kind: Some(value::Kind::DoubleValue(f64::INFINITY)),
                }),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Keyword as i32,
                    ..index_config("Unbounded")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "disabled".to_owned(),
                value: Some(string_value("0")),
                index_config: Some(IndexConfig {
                    r#type: IndexType::Bool as i32,
                    ..index_config("Disabled")
                }),
                ..AttributeWrite::default()
            },
            AttributeWrite {
                key: "state".to_owned(),
                value: Some(Value { kind: None }),
                index_config: Some(index_config("Shared")),
                ..AttributeWrite::default()
            },
        ],
        None,
        Vec::new(),
    );
    let mut document =
        get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .unwrap();
    let indexed = |key: &str| {
        document
            .attributes
            .iter()
            .find(|attribute| attribute.index_key == key)
            .and_then(|attribute| attribute.value.clone())
    };
    assert_eq!(indexed("DueAt"), Some(string_value("2026-10-23T12:00:00Z")));
    assert_eq!(
        indexed("Flag"),
        Some(Value {
            kind: Some(value::Kind::BoolValue(true))
        })
    );
    assert_eq!(indexed("Size"), Some(string_value("1e+21")));
    assert_eq!(indexed("Unbounded"), Some(string_value("+Inf")));
    assert_eq!(
        indexed("Disabled"),
        Some(Value {
            kind: Some(value::Kind::BoolValue(false))
        })
    );
    assert_eq!(indexed("Shared"), Some(string_value("original")));
    let version = document.version;
    harness.start_attempt(StepMethod::WaitFor);
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.version, version);
    harness.set_attributes(
        vec![AttributeWrite {
            key: "state".to_owned(),
            value: None,
            index_config: Some(index_config("Shared")),
            is_hard_delete_on_null: true,
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert!(
        document
            .attributes
            .iter()
            .all(|value| value.index_key != "Shared")
    );
}

#[test]
fn search_listing_omits_runs_being_purged() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.mark_run_purging();
    assert!(
        list_search_documents(
            &harness.state,
            harness.context.partition,
            TenantId::DEFAULT,
            None,
            10,
        )
        .unwrap()
        .is_empty()
    );
}

#[test]
fn permission_attribute_uses_go_json_escaping() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.set_attributes(
        vec![AttributeWrite {
            key: "state".to_owned(),
            value: Some(string_value("ready")),
            ..AttributeWrite::default()
        }],
        Some(ActionPermissionMappings {
            mappings: vec![ActionPermissionMapping {
                attribute_key: "state".to_owned(),
                equal_values: vec![string_value("ready")],
                required_permission: "<>&\u{2028}\u{2029}".to_owned(),
            }],
        }),
        Vec::new(),
    );
    let attributes = get_attributes(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &["DexWorkQueuePermissions".to_owned()],
        false,
    )
    .unwrap();
    let Some(value::Kind::ObjValue(object)) = attributes.response.attributes[0]
        .value
        .as_ref()
        .and_then(|value| value.kind.as_ref())
    else {
        panic!("permissions Attribute must be JSON");
    };
    assert_eq!(object.payload, b"[\"\\u003c\\u003e\\u0026\\u2028\\u2029\"]");
}

#[test]
fn active_step_search_mode_respects_skip_wait_for() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
    );
    let document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert!(document.active_step_types.is_empty());
    harness.apply(Command::FlowConfigUpdate(FlowConfigUpdateCommand {
        request: Some(UpdateFlowConfigRequest {
            flow_config: Some(FlowConfig {
                active_step_search_mode: Some(
                    dexzd_protocol::dex::ActiveStepSearchMode::EnabledForAll as i32,
                ),
                ..FlowConfig::default()
            }),
            ..UpdateFlowConfigRequest::default()
        }),
    }));
    let document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.active_step_types, ["ChargeStep"]);
}

#[test]
fn version_one_start_writes_search_document_and_index_rows() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![AttributeWrite {
                key: "state".to_owned(),
                value: Some(string_value("created")),
                index_config: Some(index_config("ReviewState")),
                ..AttributeWrite::default()
            }],
            ..FlowStartOptions::default()
        },
        None,
    );
    let document = get_search_document(&harness.state, harness.context.flow_hash, harness.run_id)
        .unwrap()
        .unwrap();
    assert_eq!(document.version, 1);
    assert_eq!(document.attributes.len(), 1);
    assert_eq!(document.attributes[0].index_key, "ReviewState");
    assert_eq!(document.attributes[0].value, Some(string_value("created")));
    let search_key = tenant_run_index_key(
        harness.context.partition,
        IndexKind::SearchDocument,
        TenantId::DEFAULT,
        harness.context.flow_hash,
        harness.run_id,
    );
    assert_eq!(
        harness
            .state
            .rows
            .get(&(ColumnFamily::PartitionIndex, search_key)),
        Some(&1_u64.to_be_bytes().to_vec())
    );
    let list_key = flow_list_index_key(
        harness.context.partition,
        TenantId::DEFAULT,
        "OrderFlow",
        FlowStatus::Running as u8,
        harness.context.flow_hash,
        harness.run_id,
    );
    assert!(
        harness
            .state
            .rows
            .contains_key(&(ColumnFamily::PartitionIndex, list_key))
    );
    harness.start_attempt(StepMethod::WaitFor);
    harness.stop();
    let history = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        1,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap();
    assert_eq!(history.events.len(), 3);
    assert!(matches!(
        history.events[1].payload,
        Some(flow_history_event::Payload::StepWaitForPending(_))
    ));
}

#[test]
fn read_model_returns_sorted_values_channels_and_wait_predicates() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            attributes: vec![
                AttributeWrite {
                    key: "z".to_owned(),
                    value: Some(Value {
                        kind: Some(value::Kind::IntValue(7)),
                    }),
                    ..AttributeWrite::default()
                },
                AttributeWrite {
                    key: "a".to_owned(),
                    value: Some(string_value("first")),
                    ..AttributeWrite::default()
                },
            ],
            ..FlowStartOptions::default()
        },
        None,
    );
    let run_id = resolve_run_id(
        &harness.state,
        harness.context.flow_hash,
        TenantId::DEFAULT,
        "order-1",
        "",
    )
    .unwrap();
    assert_eq!(run_id, Some(harness.run_id));
    let summary =
        get_flow_summary(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert_eq!(summary.flow_type, "OrderFlow");
    assert_eq!(summary.request_id, "start-1");
    assert_eq!(summary.run_attempt, 1);
    assert!(summary.close_time.is_none());
    assert!(
        summary
            .state_bytes
            .is_some_and(|state_bytes| state_bytes > 0)
    );
    assert_eq!(summary.max_state_bytes, Some(1 << 30));
    assert!(!is_flow_closed(&harness.state, harness.context.flow_hash, harness.run_id).unwrap());
    assert!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap()
            == StepCompletionState::NotCompleted
    );

    harness.set_attributes(
        vec![AttributeWrite {
            key: "report".to_owned(),
            value: Some(string_value(&"x".repeat(500))),
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    let attributes = get_attributes(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &[
            "z".to_owned(),
            "report".to_owned(),
            "a".to_owned(),
            "z".to_owned(),
        ],
        false,
    )
    .unwrap();
    assert_eq!(
        attributes
            .response
            .attributes
            .iter()
            .map(|attribute| attribute.key.as_str())
            .collect::<Vec<_>>(),
        vec!["a", "report", "z"]
    );
    let report_reference = attributes.response.attributes[1].value.clone().unwrap();
    assert!(matches!(
        report_reference.kind,
        Some(value::Kind::InternalBlobIdForStringValue(_))
    ));
    let loaded = load_blobs(
        &harness.state,
        &PartitionHasher::new(&[7; 16], 1024).unwrap(),
        TenantId::DEFAULT,
        &[LoadBlobRequestEntry {
            flow_id: "order-1".to_owned(),
            blob_value: Some(report_reference.clone()),
        }],
    )
    .unwrap();
    let reference_text = match report_reference.kind.as_ref().unwrap() {
        value::Kind::InternalBlobIdForStringValue(text) => text,
        other => panic!("unexpected reference {other:?}"),
    };
    assert_eq!(
        loaded.values[reference_text],
        string_value(&"x".repeat(500))
    );
    assert!(matches!(
        match_attribute(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            &AttributeMatch {
                key: "report".to_owned(),
                operator: AttributeMatchOperator::Equal as i32,
                operand: Some(string_value("anything")),
            },
        ),
        Err(ReadModelError::UnsupportedAttributeValue { .. })
    ));
    let matched = match_attribute(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &AttributeMatch {
            key: "z".to_owned(),
            operator: AttributeMatchOperator::GreaterThanOrEqual as i32,
            operand: Some(Value {
                kind: Some(value::Kind::IntValue(7)),
            }),
        },
    )
    .unwrap();
    assert_eq!(matched.unwrap().kind, Some(value::Kind::IntValue(7)));
    assert!(
        match_attribute(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            &AttributeMatch {
                key: "z".to_owned(),
                operator: AttributeMatchOperator::NotEqual as i32,
                operand: Some(string_value("7")),
            },
        )
        .unwrap()
        .is_none()
    );

    harness.set_attributes(
        vec![AttributeWrite {
            key: "secret".to_owned(),
            value: Some(string_value("private")),
            is_hard_delete_on_null: true,
            ..AttributeWrite::default()
        }],
        None,
        vec![HardDeleteObjectReference {
            write_index: 0,
            object_id: "object-1".to_owned(),
            size_bytes: 7,
            is_string_value: true,
        }],
    );
    let secret = get_attributes(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        &["secret".to_owned()],
        false,
    )
    .unwrap();
    assert_eq!(secret.hard_delete_attributes.len(), 1);
    assert_eq!(
        secret.hard_delete_attributes[0].object.object_id,
        "object-1"
    );
    assert!(secret.response.attributes[0].value.is_none());
    let secret_state =
        get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let secret_reference = secret_state
        .attributes
        .iter()
        .find(|attribute| attribute.key == "secret")
        .and_then(|attribute| attribute.value.clone())
        .expect("hard-delete Attribute remains visible as a reference");
    assert!(matches!(
        secret_reference.kind.as_ref(),
        Some(value::Kind::InternalBlobIdForStringValue(reference)) if reference.starts_with("hd1|")
    ));
    assert!(
        load_blobs(
            &harness.state,
            &PartitionHasher::new(&[7; 16], 1024).unwrap(),
            TenantId::DEFAULT,
            &[LoadBlobRequestEntry {
                flow_id: "order-1".to_owned(),
                blob_value: Some(secret_reference),
            }],
        )
        .unwrap()
        .values
        .is_empty()
    );

    harness.apply(Command::ChannelPublish(ChannelPublishCommand {
        request: Some(PublishToChannelRequest {
            messages: vec![
                ChannelMessage {
                    channel_name: "updates".to_owned(),
                    message_id: "message-1".to_owned(),
                    value: Some(string_value("one")),
                },
                ChannelMessage {
                    channel_name: "updates".to_owned(),
                    message_id: "message-2".to_owned(),
                    value: Some(string_value("two")),
                },
            ],
            ..PublishToChannelRequest::default()
        }),
    }));
    let channel = get_channel_messages(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        "updates",
    )
    .unwrap();
    assert_eq!(
        channel
            .messages
            .iter()
            .map(|message| message.message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["message-1", "message-2"]
    );
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert_eq!(state.attributes[0].key, "a");
    assert_eq!(state.active_step_executions.len(), 1);
    assert_eq!(state.pending_channel_messages["updates"].messages.len(), 2);

    harness.start_attempt(StepMethod::WaitFor);
    harness.complete_wait_for();
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision::default());
    assert!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap()
            == StepCompletionState::Completed
    );
    harness.stop();
    assert!(is_flow_closed(&harness.state, harness.context.flow_hash, harness.run_id).unwrap());
    let closed_summary =
        get_flow_summary(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert!(closed_summary.close_time.is_some());
}

/// Completes a WaitFor attempt with an all-completed wait on 60-second timers.
fn wait_on_timers(harness: &mut Harness, step_execution_id: &str, condition_ids: &[&str]) {
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: step_execution_id.to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                waiting_condition: Some(WaitingCondition {
                    waiting_condition_type: WaitingConditionType::AllCompleted as i32,
                    timer_conditions: condition_ids
                        .iter()
                        .map(|condition_id| TimerCondition {
                            condition_id: (*condition_id).to_owned(),
                            duration_seconds: 60,
                            ..TimerCondition::default()
                        })
                        .collect(),
                    ..WaitingCondition::default()
                }),
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
}

fn fire_wait_timer(harness: &mut Harness, step_execution_id: &str, timer_index: u32) {
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::WaitCondition(WaitConditionTimerId {
                step_execution_id: step_execution_id.to_owned(),
                timer_index,
            })),
        }],
    }));
}

fn active_timer_statuses(harness: &Harness, step_execution_id: &str) -> Vec<i32> {
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id)
        .expect("the Flow state reads");
    state
        .active_step_executions
        .iter()
        .find(|step| step.step_execution_id == step_execution_id)
        .expect("the Step is active")
        .timers
        .iter()
        .map(|timer| timer.status)
        .collect()
}

fn completed_timer_statuses(harness: &Harness, step_execution_id: &str) -> BTreeMap<i32, i32> {
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id)
        .expect("the Flow state reads");
    state
        .active_step_executions
        .iter()
        .find(|step| step.step_execution_id == step_execution_id)
        .expect("the Step is active")
        .completed_conditions
        .as_ref()
        .expect("the Execute Step keeps its completed conditions")
        .completed_timer_conditions
        .clone()
}

#[test]
fn flow_state_reports_a_skipped_timer_as_skipped_through_execute_retries() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            execute_retry_policy: Some(RetryPolicy {
                maximum_attempts: 2,
                ..RetryPolicy::default()
            }),
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::WaitFor);
    wait_on_timers(&mut harness, "ChargeStep-1", &["skipped", "fired"]);
    let skipped = harness.apply(Command::TimerSkip(TimerSkipCommand {
        request: Some(SkipTimerRequest {
            flow_id: harness.flow_id.clone(),
            step_execution_id: "ChargeStep-1".to_owned(),
            timer_condition_id: "skipped".to_owned(),
            ..SkipTimerRequest::default()
        }),
    }));
    assert!(
        matches!(skipped.reply.reply, Some(command_reply::Reply::Ok(_))),
        "SkipTimer: {:?}",
        skipped.reply
    );
    assert_eq!(
        active_timer_statuses(&harness, "ChargeStep-1"),
        [
            InternalTimerStatus::Skipped as i32,
            InternalTimerStatus::Pending as i32
        ]
    );

    fire_wait_timer(&mut harness, "ChargeStep-1", 1);
    let skipped_then_fired = BTreeMap::from([
        (0, InternalTimerStatus::Skipped as i32),
        (1, InternalTimerStatus::Fired as i32),
    ]);
    harness.start_attempt(StepMethod::Execute);
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert_eq!(
        state.active_step_executions[0].phase,
        ActiveStepPhase::Active as i32
    );
    assert_eq!(
        completed_timer_statuses(&harness, "ChargeStep-1"),
        skipped_then_fired
    );

    let execute_key = StepInvocationKey {
        step_execution_id: "ChargeStep-1".to_owned(),
        method: StepMethod::Execute as i32,
    };
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(execute_key.clone()),
        attempt: 1,
        kind: StepAttemptFailureKind::WorkerError as i32,
        worker_error: Some(WorkerErrorResponse {
            detail: "execute retry".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    }));
    assert_eq!(
        completed_timer_statuses(&harness, "ChargeStep-1"),
        skipped_then_fired,
        "the retry backoff keeps the statuses"
    );
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::RetryBackoff(RetryBackoffTimerId {
                invocation: Some(execute_key.clone()),
                next_attempt: 2,
            })),
        }],
    }));
    harness.apply(Command::StepAttemptStarted(StepAttemptStartedCommand {
        invocation: Some(execute_key.clone()),
        attempt: 2,
        task_id: vec![3; 16],
        pull_routing: None,
    }));
    assert_eq!(
        completed_timer_statuses(&harness, "ChargeStep-1"),
        skipped_then_fired,
        "the retried Execute keeps the statuses"
    );

    // The next Step of the same type reuses timer index 0 without the skip.
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(execute_key),
        attempt: 2,
        response: Some(step_method_completed_command::Response::Execute(
            InvokeExecuteMethodResponse {
                step_decision: Some(StepDecision {
                    next_steps: vec![StepMovement {
                        step_type: "ChargeStep".to_owned(),
                        ..StepMovement::default()
                    }],
                    ..StepDecision::default()
                }),
                ..InvokeExecuteMethodResponse::default()
            },
        )),
        ..StepMethodCompletedCommand::default()
    }));
    harness.start_attempt_for("ChargeStep-2", StepMethod::WaitFor);
    wait_on_timers(&mut harness, "ChargeStep-2", &["fired"]);
    assert_eq!(
        active_timer_statuses(&harness, "ChargeStep-2"),
        [InternalTimerStatus::Pending as i32]
    );
    fire_wait_timer(&mut harness, "ChargeStep-2", 0);
    harness.start_attempt_for("ChargeStep-2", StepMethod::Execute);
    assert_eq!(
        completed_timer_statuses(&harness, "ChargeStep-2"),
        BTreeMap::from([(0, InternalTimerStatus::Fired as i32)])
    );
}

#[test]
fn active_step_keeps_wait_for_routing_until_it_finishes() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    let wait_for_routing = PullRouting {
        sticky_app_worker_id: "wait-worker".to_owned(),
        served_by_app_worker_id: "wait-worker".to_owned(),
        source: PullRoutingSource::StickyQueue as i32,
        task_queue: String::new(),
    };
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                waiting_condition: Some(WaitingCondition {
                    waiting_condition_type: WaitingConditionType::AllCompleted as i32,
                    timer_conditions: vec![TimerCondition {
                        condition_id: "delay".to_owned(),
                        duration_seconds: 60,
                        ..TimerCondition::default()
                    }],
                    ..WaitingCondition::default()
                }),
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        app_worker_id: "wait-worker".to_owned(),
        pull_routing: Some(wait_for_routing.clone()),
        ..StepMethodCompletedCommand::default()
    }));

    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let waiting_step = &state.active_step_executions[0];
    assert_eq!(waiting_step.phase, ActiveStepPhase::Waiting as i32);
    assert_eq!(
        waiting_step.wait_for_pull_routing,
        Some(wait_for_routing.clone())
    );
    assert_eq!(
        wait_for_routing.served_by_app_worker_id.as_str(),
        state.sticky_app_worker_id.as_str()
    );
    assert!(waiting_step.execute_pull_routing.is_none());

    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::WaitCondition(WaitConditionTimerId {
                step_execution_id: "ChargeStep-1".to_owned(),
                timer_index: 0,
            })),
        }],
    }));
    harness.start_attempt(StepMethod::Execute);
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let executing_step = &state.active_step_executions[0];
    assert_eq!(executing_step.phase, ActiveStepPhase::Active as i32);
    assert_eq!(executing_step.wait_for_pull_routing, Some(wait_for_routing));
    assert!(executing_step.execute_pull_routing.is_none());

    harness.complete_execute(StepDecision::default());
    assert!(
        harness.step_row_if_present("ChargeStep-1").is_none(),
        "the finished Step's row, with its WaitFor routing, is deleted"
    );
}

fn dispatch_routing(sticky_app_worker_id: &str) -> PullRouting {
    PullRouting {
        sticky_app_worker_id: sticky_app_worker_id.to_owned(),
        ..PullRouting::default()
    }
}

fn served_routing(app_worker_id: &str) -> PullRouting {
    PullRouting {
        sticky_app_worker_id: String::new(),
        served_by_app_worker_id: app_worker_id.to_owned(),
        source: PullRoutingSource::FlowTypeQueue as i32,
        task_queue: String::new(),
    }
}

#[test]
fn running_attempts_report_their_dispatch_routing_until_a_result_replaces_it() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt_with_routing(
        "ChargeStep-1",
        StepMethod::WaitFor,
        Some(dispatch_routing("")),
    );
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let step = &state.active_step_executions[0];
    assert_eq!(step.wait_for_pull_routing, Some(dispatch_routing("")));
    assert!(step.execute_pull_routing.is_none());

    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse::default(),
        )),
        app_worker_id: "worker-a".to_owned(),
        pull_routing: Some(served_routing("worker-a")),
        ..StepMethodCompletedCommand::default()
    }));
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let step = &state.active_step_executions[0];
    assert_eq!(step.wait_for_pull_routing, Some(served_routing("worker-a")));
    assert!(
        step.execute_pull_routing.is_none(),
        "Execute is not running"
    );

    harness.start_attempt_with_routing(
        "ChargeStep-1",
        StepMethod::Execute,
        Some(dispatch_routing("worker-a")),
    );
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let step = &state.active_step_executions[0];
    assert_eq!(step.wait_for_pull_routing, Some(served_routing("worker-a")));
    assert_eq!(
        step.execute_pull_routing,
        Some(dispatch_routing("worker-a"))
    );
}

#[test]
fn a_result_rejected_by_apply_keeps_its_routing_on_the_attempt_failure() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    let unknown_reference = Value {
        kind: Some(value::Kind::InternalBlobIdForStringValue(
            "zd1|not-a-reference".to_owned(),
        )),
    };
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse {
                upsert_attributes: vec![AttributeWrite {
                    key: "report".to_owned(),
                    value: Some(unknown_reference),
                    ..AttributeWrite::default()
                }],
                ..InvokeWaitForMethodResponse::default()
            },
        )),
        app_worker_id: "worker-a".to_owned(),
        pull_routing: Some(served_routing("worker-a")),
        ..StepMethodCompletedCommand::default()
    }));
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let failure_routings: Vec<_> = events
        .iter()
        .filter_map(|event| match event.payload.as_ref() {
            Some(flow_history_event::Payload::StepWaitForFailed(failed)) => Some(
                failed
                    .output
                    .as_ref()
                    .and_then(|output| output.failure.as_ref())
                    .and_then(|failure| failure.pull_routing.clone()),
            ),
            _ => None,
        })
        .collect();
    assert_eq!(failure_routings, vec![Some(served_routing("worker-a"))]);
}

#[test]
fn a_step_canceled_by_cancel_close_is_reported_as_completed() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.stop();
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap(),
        StepCompletionState::Completed
    );
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            2,
        )
        .unwrap(),
        StepCompletionState::EndedWithoutCompletion
    );
}

#[test]
fn a_step_canceled_by_a_decision_is_completed_even_after_terminate() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision {
        next_steps: vec![
            StepMovement {
                step_type: "CancelStep".to_owned(),
                ..StepMovement::default()
            },
            StepMovement {
                step_type: "DecidingStep".to_owned(),
                step_options: Some(StepOptions {
                    skip_wait_for: true,
                    ..StepOptions::default()
                }),
                ..StepMovement::default()
            },
        ],
        ..StepDecision::default()
    });
    harness.start_attempt_for("DecidingStep-1", StepMethod::Execute);
    harness.complete_execute_for(
        "DecidingStep-1",
        StepDecision {
            cancel_step_types: vec!["CancelStep".to_owned()],
            ..StepDecision::default()
        },
    );
    assert!(!is_flow_closed(&harness.state, harness.context.flow_hash, harness.run_id).unwrap());
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "CancelStep",
            1,
        )
        .unwrap(),
        StepCompletionState::Completed
    );
    harness.stop_with(StopType::Terminate);
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "CancelStep",
            1,
        )
        .unwrap(),
        StepCompletionState::Completed
    );
}

#[test]
fn a_step_canceled_by_terminate_close_ends_without_completion() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.stop_with(StopType::Terminate);
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap(),
        StepCompletionState::EndedWithoutCompletion
    );
    harness.apply(Command::FlowConfigUpdate(FlowConfigUpdateCommand::default()));
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap(),
        StepCompletionState::EndedWithoutCompletion
    );
}

/// Fails every History column family read, as when history rows are no longer local.
struct NoHistoryReader<'state> {
    state: &'state MemoryState,
}

impl FlowStateReader for NoHistoryReader<'_> {
    fn get(
        &self,
        column_family: ColumnFamily,
        key: &[u8],
    ) -> Result<Option<Vec<u8>>, StateReadError> {
        assert_ne!(
            column_family,
            ColumnFamily::History,
            "a History row was read"
        );
        self.state.get(column_family, key)
    }

    fn scan(
        &self,
        column_family: ColumnFamily,
        start: &[u8],
        end: &[u8],
        limit: usize,
    ) -> Result<Vec<StateRow>, StateReadError> {
        assert_ne!(
            column_family,
            ColumnFamily::History,
            "History rows were scanned"
        );
        self.state.scan(column_family, start, end, limit)
    }
}

impl Harness {
    fn step_row(&self, step_execution_id: &str) -> StepExecutionRecord {
        self.step_row_if_present(step_execution_id)
            .expect("Step row exists")
    }

    /// Returns the Step's row, or None after a completion or plain cancellation deleted it.
    fn step_row_if_present(&self, step_execution_id: &str) -> Option<StepExecutionRecord> {
        let key = run_named_key(
            self.context.flow_hash,
            self.run_id,
            RunTable::StepExecution,
            step_execution_id,
        );
        self.state
            .rows
            .get(&(ColumnFamily::Flow, key))
            .map(|bytes| StepExecutionRecord::decode(bytes.as_slice()).expect("valid Step row"))
    }

    /// Writes an unmarked Canceled row, as older binaries kept, for a cancel at `completed_seq`.
    fn insert_unmarked_canceled_row(&mut self, step_type: &str, completed_seq: u64) {
        let step_execution_id = format!("{step_type}-1");
        let key = run_named_key(
            self.context.flow_hash,
            self.run_id,
            RunTable::StepExecution,
            &step_execution_id,
        );
        let step = StepExecutionRecord {
            step_execution_id,
            step_type: step_type.to_owned(),
            step_number: 1,
            phase: StepExecutionPhase::Canceled as i32,
            completed_seq,
            ..StepExecutionRecord::default()
        };
        self.state
            .rows
            .insert((ColumnFamily::Flow, key), step.encode_to_vec());
    }

    /// Clears the flow close marker of every Step row, as rows written before it existed.
    fn strip_flow_close_markers(&mut self) {
        let prefix = run_table_prefix(self.context.flow_hash, self.run_id, RunTable::StepExecution);
        strip_flow_close_markers_of(&mut self.state, &prefix);
    }

    fn remove_history_rows(&mut self) {
        self.state
            .rows
            .retain(|(column_family, _), _| *column_family != ColumnFamily::History);
    }

    fn completion_of(&self, reader: &dyn FlowStateReader, step_type: &str) -> StepCompletionState {
        step_completion_state(reader, self.context.flow_hash, self.run_id, step_type, 1)
            .expect("the Step completion state reads")
    }

    fn run_record(&self) -> RunRecord {
        let key = run_singleton_key(self.context.flow_hash, self.run_id, RunTable::RunRecord);
        RunRecord::decode(self.state.rows[&(ColumnFamily::Flow, key)].as_slice())
            .expect("valid run row")
    }

    /// Starts CancelStep, WaitingStep, and DecidingStep; DecidingStep cancels CancelStep, then
    /// StopFlow terminates the Flow while WaitingStep waits.
    fn cancel_by_decision_then_terminate(&mut self) {
        self.start(
            FlowStartOptions::default(),
            Some(StepOptions {
                skip_wait_for: true,
                ..StepOptions::default()
            }),
        );
        self.start_attempt(StepMethod::Execute);
        self.complete_execute(StepDecision {
            next_steps: step_movements(&["CancelStep", "WaitingStep"], "DecidingStep"),
            ..StepDecision::default()
        });
        self.start_attempt_for("DecidingStep-1", StepMethod::Execute);
        self.complete_execute_for(
            "DecidingStep-1",
            StepDecision {
                cancel_step_types: vec!["CancelStep".to_owned()],
                ..StepDecision::default()
            },
        );
        self.stop_with(StopType::Terminate);
    }
}

/// Moves to each waiting Step type and to `executing_step_type`, which skips WaitFor.
fn step_movements(waiting_step_types: &[&str], executing_step_type: &str) -> Vec<StepMovement> {
    let mut movements: Vec<StepMovement> = waiting_step_types
        .iter()
        .map(|step_type| StepMovement {
            step_type: (*step_type).to_owned(),
            ..StepMovement::default()
        })
        .collect();
    movements.push(StepMovement {
        step_type: executing_step_type.to_owned(),
        step_options: Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
        ..StepMovement::default()
    });
    movements
}

/// Clears the flow close marker of every Step row under `prefix`, as rows written before it existed.
fn strip_flow_close_markers_of(state: &mut MemoryState, prefix: &[u8]) {
    let (start, end) = prefix_range(prefix);
    for (_, bytes) in state
        .rows
        .range_mut((ColumnFamily::Flow, start)..(ColumnFamily::Flow, end))
    {
        let mut step = StepExecutionRecord::decode(bytes.as_slice()).expect("valid Step row");
        step.is_canceled_by_flow_close = None;
        *bytes = step.encode_to_vec();
    }
}

impl Harness {
    /// Time travels to the first semantic point at or after `timestamp_micros` of the current
    /// attempt and returns the new attempt.
    fn travel_to(&mut self, timestamp_micros: i64) -> u32 {
        let outcome = self.apply(Command::TimeTravel(TimeTravelCommand {
            staging_id: Vec::new(),
            computed_through_seq: 0,
            target_run_attempt: 0,
            target_run_seq: 0,
            should_restore_running_as_pending: false,
            should_reject_publication_during_pending_close: false,
            request: Some(ResetFlowRequest {
                flow_id: self.flow_id.clone(),
                reset_type: FlowResetType::HistoryEventTime as i32,
                reason: "test".to_owned(),
                history_event_time: (i128::from(timestamp_micros) * 1000).to_string(),
                ..ResetFlowRequest::default()
            }),
        }));
        match &outcome.reply.reply {
            Some(command_reply::Reply::TimeTravel(reply)) => reply.run_attempt,
            other => panic!("time travel was rejected: {other:?}"),
        }
    }

    fn checkpoint_seqs(&self, attempt: u32) -> Vec<u64> {
        let key = attempt_record_key(self.context.flow_hash, self.run_id, attempt);
        AttemptRecord::decode(self.state.rows[&(ColumnFamily::Flow, key)].as_slice())
            .expect("valid attempt row")
            .checkpoint_seqs
    }

    /// Requires the marker answer to equal the old answer, which reads the FlowClosed record
    /// at `completed_seq`, and to stay the same without History rows.
    fn assert_markers_match_record_oracle(&self, step_types: &[&str], scenario: &str) {
        let mut legacy = MemoryState {
            rows: self.state.rows.clone(),
        };
        let prefix = run_table_prefix(self.context.flow_hash, self.run_id, RunTable::StepExecution);
        strip_flow_close_markers_of(&mut legacy, &prefix);
        let without_history = MemoryState {
            rows: self
                .state
                .rows
                .iter()
                .filter(|((column_family, _), _)| *column_family != ColumnFamily::History)
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        };
        let no_history_reader = NoHistoryReader {
            state: &without_history,
        };
        for step_type in step_types {
            let step = self.step_row_if_present(&format!("{step_type}-1"));
            if let Some(step) =
                step.filter(|step| step.phase == StepExecutionPhase::Canceled as i32)
            {
                assert_eq!(
                    step.is_canceled_by_flow_close,
                    Some(true),
                    "{scenario}: only a Step the close canceled keeps its Canceled row"
                );
            }
            let expected = self.completion_of(&legacy, step_type);
            assert_eq!(
                self.completion_of(&self.state, step_type),
                expected,
                "{scenario}: {step_type} with History"
            );
            assert_eq!(
                self.completion_of(&no_history_reader, step_type),
                expected,
                "{scenario}: {step_type} without History"
            );
        }
    }

    /// Runs [`Self::cancel_by_decision_then_terminate`], then time travels back to the
    /// termination and to the decision before it, and terminates again.
    fn travel_around_a_canceled_and_terminated_flow(&mut self, scenario: &str) {
        let step_types = ["CancelStep", "WaitingStep", "DecidingStep"];
        self.cancel_by_decision_then_terminate();
        let terminated_at = self.now_micros;
        self.assert_markers_match_record_oracle(&step_types, &format!("{scenario}, terminated"));
        assert_eq!(self.travel_to(terminated_at), 2);
        assert_eq!(self.run_record().status, FlowStatus::Terminated as i32);
        assert!(
            self.step_row_if_present("CancelStep-1").is_none(),
            "the decision's cancellation deleted the row"
        );
        assert_eq!(
            self.step_row("WaitingStep-1").is_canceled_by_flow_close,
            Some(true)
        );
        self.assert_markers_match_record_oracle(
            &step_types,
            &format!("{scenario}, restored at the termination"),
        );
        // The DecidingStep decision is the semantic point right before the termination.
        let decided_at = terminated_at - 1000;
        assert_eq!(self.travel_to(decided_at), 3);
        assert_eq!(self.run_record().status, FlowStatus::Running as i32);
        assert!(
            self.step_row_if_present("CancelStep-1").is_none(),
            "the decision's cancellation deleted the row"
        );
        assert_eq!(
            self.step_row("WaitingStep-1").is_canceled_by_flow_close,
            None
        );
        self.assert_markers_match_record_oracle(
            &step_types,
            &format!("{scenario}, restored before the termination"),
        );
        self.stop_with(StopType::Terminate);
        assert_eq!(
            self.step_row("WaitingStep-1").is_canceled_by_flow_close,
            Some(true)
        );
        self.assert_markers_match_record_oracle(
            &step_types,
            &format!("{scenario}, terminated again"),
        );
    }
}

#[test]
fn step_rows_restored_from_checkpoints_keep_markers_that_match_the_record_oracle() {
    let mut harness = Harness::new();
    harness.checkpoint_command_threshold = 1;
    harness.travel_around_a_canceled_and_terminated_flow("checkpoint restore");
    let terminate_seq = harness.step_row("WaitingStep-1").completed_seq;
    assert!(
        harness.checkpoint_seqs(1).len() > 3,
        "attempt 1 checkpoints after every command: {:?}",
        harness.checkpoint_seqs(1)
    );
    assert!(terminate_seq > 0);
}

#[test]
fn step_rows_restored_through_replay_keep_markers_that_match_the_record_oracle() {
    let mut harness = Harness::new();
    harness.checkpoint_row_write_bytes_threshold = 1 << 30;
    harness.travel_around_a_canceled_and_terminated_flow("replay restore");
    assert_eq!(
        harness.checkpoint_seqs(1).len(),
        1,
        "attempt 1 keeps only its start checkpoint, so travels replay"
    );
}

#[test]
fn a_sibling_canceled_by_a_closing_decision_matches_the_record_oracle() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision {
        next_steps: step_movements(&["SiblingStep", "WaitingStep"], "ClosingStep"),
        ..StepDecision::default()
    });
    harness.start_attempt_for("ClosingStep-1", StepMethod::Execute);
    harness.complete_execute_for(
        "ClosingStep-1",
        StepDecision {
            cancel_sibling_step_types: vec!["SiblingStep".to_owned()],
            close_decision: Some(CloseDecision {
                close_decision_type: CloseDecisionType::ForceComplete as i32,
                ..CloseDecision::default()
            }),
            ..StepDecision::default()
        },
    );
    let closed_at = harness.now_micros;
    assert_eq!(harness.run_record().status, FlowStatus::Completed as i32);
    let sibling = harness.step_row("SiblingStep-1");
    assert_eq!(sibling.phase, StepExecutionPhase::Canceled as i32);
    assert_eq!(
        sibling.is_canceled_by_flow_close,
        Some(true),
        "the sibling was canceled by the command that recorded FlowClosed"
    );
    let step_types = ["SiblingStep", "WaitingStep", "ClosingStep"];
    harness.assert_markers_match_record_oracle(&step_types, "closed");
    assert_eq!(harness.travel_to(closed_at), 2);
    assert_eq!(harness.run_record().status, FlowStatus::Completed as i32);
    assert_eq!(
        harness.step_row("SiblingStep-1").is_canceled_by_flow_close,
        Some(true)
    );
    harness.assert_markers_match_record_oracle(&step_types, "restored at the close");
}

#[test]
fn step_waits_on_a_terminated_flow_read_the_flow_close_marker_without_history() {
    let mut harness = Harness::new();
    harness.cancel_by_decision_then_terminate();
    assert!(
        harness.step_row_if_present("CancelStep-1").is_none(),
        "the decision's cancellation deleted the row"
    );
    assert_eq!(
        harness.step_row("WaitingStep-1").is_canceled_by_flow_close,
        Some(true)
    );
    assert!(
        harness.step_row_if_present("DecidingStep-1").is_none(),
        "the completion deleted the row"
    );
    harness.remove_history_rows();
    let reader = NoHistoryReader {
        state: &harness.state,
    };
    assert_eq!(
        harness.completion_of(&reader, "CancelStep"),
        StepCompletionState::Completed
    );
    assert_eq!(
        harness.completion_of(&reader, "WaitingStep"),
        StepCompletionState::EndedWithoutCompletion
    );
    assert_eq!(
        harness.completion_of(&reader, "DecidingStep"),
        StepCompletionState::Completed
    );
}

#[test]
fn canceled_step_rows_without_the_marker_read_history_or_infer_from_the_close() {
    let mut harness = Harness::new();
    harness.cancel_by_decision_then_terminate();
    // An older binary kept the row of the Step that the decision before the termination canceled.
    let decision_seq = harness.run_record().next_run_seq - 2;
    harness.insert_unmarked_canceled_row("CancelStep", decision_seq);
    harness.strip_flow_close_markers();
    assert_eq!(
        harness.completion_of(&harness.state, "CancelStep"),
        StepCompletionState::Completed,
        "the retained record of the cancel has no FlowClosed"
    );
    assert_eq!(
        harness.completion_of(&harness.state, "WaitingStep"),
        StepCompletionState::EndedWithoutCompletion
    );
    harness.remove_history_rows();
    assert_eq!(
        harness.completion_of(&harness.state, "CancelStep"),
        StepCompletionState::EndedWithoutCompletion,
        "without the record, a canceled Step of a terminated Flow ended without completion"
    );
    assert_eq!(
        harness.completion_of(&harness.state, "WaitingStep"),
        StepCompletionState::EndedWithoutCompletion
    );
}

#[test]
fn a_step_canceled_by_a_pending_close_stays_completed_after_terminate() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            skip_wait_for: true,
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision {
        next_steps: step_movements(&["WaitingStep"], "ClosingStep"),
        ..StepDecision::default()
    });
    harness.start_attempt_for("ClosingStep-1", StepMethod::Execute);
    harness.is_transactional_rpc_in_flight = true;
    harness.complete_execute_for(
        "ClosingStep-1",
        StepDecision {
            close_decision: Some(CloseDecision {
                close_decision_type: CloseDecisionType::ForceComplete as i32,
                ..CloseDecision::default()
            }),
            ..StepDecision::default()
        },
    );
    harness.is_transactional_rpc_in_flight = false;
    assert!(
        harness.run_record().pending_close.is_some(),
        "the natural close is pending"
    );
    assert!(
        harness.step_row_if_present("WaitingStep-1").is_none(),
        "a cancellation without FlowClosed deletes the row"
    );
    harness.stop_with(StopType::Terminate);
    assert_eq!(harness.run_record().status, FlowStatus::Terminated as i32);
    assert!(harness.step_row_if_present("WaitingStep-1").is_none());
    assert_eq!(
        harness.completion_of(&harness.state, "WaitingStep"),
        StepCompletionState::Completed,
        "the record that canceled it has no FlowClosed"
    );
    harness.strip_flow_close_markers();
    assert_eq!(
        harness.completion_of(&harness.state, "WaitingStep"),
        StepCompletionState::Completed,
        "the history read agrees with the marker"
    );
}

#[test]
fn a_failed_step_ends_without_completion() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap(),
        StepCompletionState::NotCompleted
    );
    harness.start_attempt(StepMethod::WaitFor);
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        kind: 1,
        worker_error: Some(WorkerErrorResponse {
            detail: "unrecoverable".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        is_non_retryable: true,
        ..StepAttemptFailedCommand::default()
    }));
    assert_eq!(
        step_completion_state(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            "ChargeStep",
            1,
        )
        .unwrap(),
        StepCompletionState::EndedWithoutCompletion
    );
}

/// Fails ChargeStep's only Execute attempt and returns the Flow's closing event.
fn close_after_final_execute_failure(step_options: StepOptions) -> FlowClosedHistoryEvent {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), Some(step_options));
    harness.start_attempt(StepMethod::Execute);
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::Execute as i32,
        }),
        attempt: 1,
        kind: StepAttemptFailureKind::WorkerError as i32,
        worker_error: Some(WorkerErrorResponse {
            error_type: "UserError".to_owned(),
            detail: "failed".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        is_non_retryable: true,
        ..StepAttemptFailedCommand::default()
    }));
    let recovery_step_key = run_named_key(
        harness.context.flow_hash,
        harness.run_id,
        RunTable::StepExecution,
        "RecoverStep-1",
    );
    assert!(
        harness
            .state
            .get(ColumnFamily::Flow, &recovery_step_key)
            .expect("the Step row reads")
            .is_none(),
        "no recovery Step starts"
    );
    let summary = get_flow_summary(&harness.state, harness.context.flow_hash, harness.run_id)
        .expect("the Flow summary reads");
    assert_eq!(summary.flow_status, FlowStatus::Failed as i32);
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .expect("the history reads")
    .events;
    match events.last().and_then(|event| event.payload.clone()) {
        Some(flow_history_event::Payload::FlowClosed(closed)) => closed,
        payload => panic!("the Flow closes after the final failure, got {payload:?}"),
    }
}

#[test]
fn execute_failure_without_a_usable_recovery_target_fails_the_flow_like_an_unset_policy() {
    let unset_policy = close_after_final_execute_failure(StepOptions {
        skip_wait_for: true,
        ..StepOptions::default()
    });
    assert_eq!(unset_policy.error_type, FlowErrorType::WorkerApiFail as i32);
    let unusable_targets = [
        StepOptions {
            skip_wait_for: true,
            execute_failure_policy: ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            ..StepOptions::default()
        },
        StepOptions {
            skip_wait_for: true,
            execute_failure_proceed_step_type: "RecoverStep".to_owned(),
            execute_failure_proceed_step_options: Some(Box::new(StepOptions::default())),
            ..StepOptions::default()
        },
    ];
    for step_options in unusable_targets {
        assert_eq!(
            close_after_final_execute_failure(step_options.clone()),
            unset_policy,
            "{step_options:?}"
        );
    }
}

#[test]
fn exhausted_attempt_recovery_error_type_matches_failure_kind() {
    let cases = [
        (
            StepAttemptFailureKind::WorkerError,
            "UserError",
            "UserError",
        ),
        (
            StepAttemptFailureKind::WorkerError,
            "",
            "FLOW_ERROR_TYPE_WORKER_API_FAIL",
        ),
        (StepAttemptFailureKind::MethodTimeout, "", "StartToClose"),
        (StepAttemptFailureKind::HeartbeatTimeout, "", "Heartbeat"),
        (StepAttemptFailureKind::RetryDeadline, "", "ScheduleToClose"),
        (
            StepAttemptFailureKind::DispatchError,
            "",
            "FLOW_ERROR_TYPE_INTERNAL",
        ),
        (
            StepAttemptFailureKind::InvalidResponse,
            "",
            "FLOW_ERROR_TYPE_INTERNAL",
        ),
        (
            StepAttemptFailureKind::UnsupportedFeature,
            "",
            "UnsupportedFeature",
        ),
        (StepAttemptFailureKind::ValueTooLarge, "", "ValueTooLarge"),
        (
            StepAttemptFailureKind::RequestTooLarge,
            "",
            "FLOW_ERROR_TYPE_INTERNAL",
        ),
    ];
    for (kind, worker_error_type, expected_error_type) in cases {
        let worker_error = WorkerErrorResponse {
            error_type: worker_error_type.to_owned(),
            detail: "failed".to_owned(),
            ..WorkerErrorResponse::default()
        };
        assert_eq!(
            recovery_error_after_final_failure(kind, worker_error, "").error_type,
            expected_error_type,
            "{kind:?}"
        );
    }
}

#[test]
fn worker_dispatch_recovery_error_type_matches_flow_close_classification() {
    let cases = [
        (
            "DISPATCH_TASK_ERROR_REASON_NO_WORKER_AVAILABLE: no Worker accepted the task",
            "FLOW_ERROR_TYPE_WORKER_API_FAIL",
        ),
        (
            "DISPATCH_TASK_ERROR_REASON_WORKER_DISCONNECTED: Worker stream disconnected",
            "FLOW_ERROR_TYPE_WORKER_API_FAIL",
        ),
        (
            "DISPATCH_TASK_ERROR_REASON_UNKNOWN_NAME: no pull Worker registered the Step",
            "FLOW_ERROR_TYPE_WORKER_API_FAIL",
        ),
        (
            "DISPATCH_TASK_ERROR_REASON_UNSPECIFIED: unknown failure",
            "FLOW_ERROR_TYPE_INTERNAL",
        ),
        (
            "server error: object storage is unavailable",
            "FLOW_ERROR_TYPE_INTERNAL",
        ),
    ];
    for (server_detail, expected_error_type) in cases {
        let recovery_error = recovery_error_after_final_failure(
            StepAttemptFailureKind::DispatchError,
            WorkerErrorResponse::default(),
            server_detail,
        );
        assert_eq!(
            recovery_error.error_type, expected_error_type,
            "{server_detail}"
        );
    }
}

#[test]
fn flow_state_movement_carries_the_recovery_error_of_a_recovery_step_only() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            wait_for_retry_policy: Some(RetryPolicy {
                maximum_attempts: 1,
                ..RetryPolicy::default()
            }),
            wait_for_failure_policy: WaitForMethodFailurePolicy::ProceedOnFailure as i32,
            execute_retry_policy: Some(RetryPolicy {
                maximum_attempts: 1,
                ..RetryPolicy::default()
            }),
            execute_failure_policy: ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            execute_failure_proceed_step_type: "RecoverStep".to_owned(),
            execute_failure_proceed_step_options: Some(Box::new(StepOptions {
                skip_wait_for: true,
                ..StepOptions::default()
            })),
            ..StepOptions::default()
        }),
    );
    let fail = |harness: &mut Harness, method: StepMethod, error_type: &str| {
        harness.start_attempt(method);
        harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
            invocation: Some(StepInvocationKey {
                step_execution_id: "ChargeStep-1".to_owned(),
                method: method as i32,
            }),
            attempt: 1,
            kind: StepAttemptFailureKind::WorkerError as i32,
            worker_error: Some(WorkerErrorResponse {
                error_type: error_type.to_owned(),
                detail: "failed".to_owned(),
                ..WorkerErrorResponse::default()
            }),
            ..StepAttemptFailedCommand::default()
        }));
    };
    let active_movement = |harness: &Harness, step_execution_id: &str| {
        get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id)
            .unwrap()
            .active_step_executions
            .into_iter()
            .find(|step| step.step_execution_id == step_execution_id)
            .and_then(|step| step.movement)
            .expect("the Step is active")
    };
    fail(&mut harness, StepMethod::WaitFor, "WaitFailure");
    assert_eq!(
        active_movement(&harness, "ChargeStep-1").recovery_error_internal_only,
        None,
        "a WaitFor failure reaches only Execute"
    );
    fail(&mut harness, StepMethod::Execute, "ExecuteFailure");
    let recovery_error = active_movement(&harness, "RecoverStep-1")
        .recovery_error_internal_only
        .expect("the recovery Step movement carries the error");
    assert_eq!(recovery_error.error_type, "ExecuteFailure");
    assert_eq!(recovery_error.detail, "failed");
}

#[test]
fn worker_error_without_detail_recovers_with_the_go_status_text() {
    let cases = [
        (0, "rpc error: code = Unknown desc = "),
        (13, "rpc error: code = Internal desc = "),
        (99, "rpc error: code = Unknown desc = "),
    ];
    for (grpc_status, expected_detail) in cases {
        let worker_error = WorkerErrorResponse {
            error_type: "UserError".to_owned(),
            grpc_status,
            ..WorkerErrorResponse::default()
        };
        let recovery_error = recovery_error_after_final_failure(
            StepAttemptFailureKind::WorkerError,
            worker_error,
            "",
        );
        assert_eq!(recovery_error.detail, expected_detail, "{grpc_status}");
        assert_eq!(recovery_error.error_type, "UserError");
    }
}

/// Fails ChargeStep's only Execute attempt and returns its recovery Step's error.
fn recovery_error_after_final_failure(
    kind: StepAttemptFailureKind,
    worker_error: WorkerErrorResponse,
    server_detail: &str,
) -> RecoveryErrorInfo {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            skip_wait_for: true,
            execute_failure_policy: ExecuteMethodFailurePolicy::ProceedToConfiguredStep as i32,
            execute_failure_proceed_step_type: "RecoverStep".to_owned(),
            execute_failure_proceed_step_options: Some(Box::new(StepOptions {
                skip_wait_for: true,
                ..StepOptions::default()
            })),
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::Execute);
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::Execute as i32,
        }),
        attempt: 1,
        kind: kind as i32,
        worker_error: Some(worker_error),
        server_detail: server_detail.to_owned(),
        is_non_retryable: true,
        ..StepAttemptFailedCommand::default()
    }));
    let step_key = run_named_key(
        harness.context.flow_hash,
        harness.run_id,
        RunTable::StepExecution,
        "RecoverStep-1",
    );
    let step_row = harness
        .state
        .get(ColumnFamily::Flow, &step_key)
        .expect("the Step row reads")
        .expect("recovery Step row exists");
    StepExecutionRecord::decode(step_row.as_slice())
        .expect("the Step row decodes")
        .recovery_error
        .expect("the recovery Step carries the error")
}

#[test]
fn attribute_wait_rejects_a_stored_nonfinite_double_for_any_operand() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.set_attributes(
        vec![AttributeWrite {
            key: "ratio".to_owned(),
            value: Some(Value {
                kind: Some(value::Kind::DoubleValue(f64::NAN)),
            }),
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    assert!(matches!(
        match_attribute(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            &AttributeMatch {
                key: "ratio".to_owned(),
                operator: AttributeMatchOperator::Equal as i32,
                operand: Some(string_value("not-a-number")),
            },
        ),
        Err(ReadModelError::UnsupportedAttributeValue { .. })
    ));
}

#[test]
fn flow_state_orders_active_steps_by_type_then_execution_number() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.complete_wait_for();
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision {
        next_steps: vec![
            StepMovement {
                step_type: "ZStep".to_owned(),
                ..StepMovement::default()
            },
            StepMovement {
                step_type: "AStep".to_owned(),
                ..StepMovement::default()
            },
            StepMovement {
                step_type: "ZStep".to_owned(),
                ..StepMovement::default()
            },
        ],
        ..StepDecision::default()
    });
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert_eq!(
        state
            .active_step_executions
            .iter()
            .map(|step| step.step_execution_id.as_str())
            .collect::<Vec<_>>(),
        ["AStep-1", "ZStep-1", "ZStep-2"]
    );
    harness.stop();
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let pending: Vec<_> = events
        .iter()
        .filter_map(|event| match event.payload.as_ref() {
            Some(flow_history_event::Payload::StepWaitForPending(method)) => Some((
                event.event_id,
                method.context.as_ref().unwrap().step_execution_id.as_str(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(pending, [(4, "AStep-1"), (5, "ZStep-1"), (6, "ZStep-2")]);
}

#[test]
fn load_blobs_resolves_each_entry_under_its_own_flow() {
    let mut first = Harness::new();
    first.start(FlowStartOptions::default(), None);
    first.set_attributes(
        vec![AttributeWrite {
            key: "blob".to_owned(),
            value: Some(string_value(&"a".repeat(500))),
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    let first_reference = get_attributes(
        &first.state,
        first.context.flow_hash,
        first.run_id,
        &["blob".to_owned()],
        false,
    )
    .unwrap()
    .response
    .attributes[0]
        .value
        .clone()
        .unwrap();
    let mut second = Harness::new_for_flow("order-2", RunId([2; 16]));
    second.state = first.state;
    second.start(FlowStartOptions::default(), None);
    second.set_attributes(
        vec![AttributeWrite {
            key: "blob".to_owned(),
            value: Some(string_value(&"b".repeat(500))),
            ..AttributeWrite::default()
        }],
        None,
        Vec::new(),
    );
    let second_reference = get_attributes(
        &second.state,
        second.context.flow_hash,
        second.run_id,
        &["blob".to_owned()],
        false,
    )
    .unwrap()
    .response
    .attributes[0]
        .value
        .clone()
        .unwrap();
    let hasher = PartitionHasher::new(&[7; 16], 1024).unwrap();
    let entries = [
        LoadBlobRequestEntry {
            flow_id: "order-1".to_owned(),
            blob_value: Some(first_reference.clone()),
        },
        LoadBlobRequestEntry {
            flow_id: "order-2".to_owned(),
            blob_value: Some(second_reference),
        },
    ];
    let loaded = load_blobs(&second.state, &hasher, TenantId::DEFAULT, &entries).unwrap();
    assert_eq!(loaded.values.len(), 2);
    assert!(
        loaded
            .values
            .values()
            .any(|value| value == &string_value(&"a".repeat(500)))
    );
    assert!(
        loaded
            .values
            .values()
            .any(|value| value == &string_value(&"b".repeat(500)))
    );
    let mismatch = load_blobs(
        &second.state,
        &hasher,
        TenantId::DEFAULT,
        &[LoadBlobRequestEntry {
            flow_id: "order-2".to_owned(),
            blob_value: Some(first_reference),
        }],
    );
    assert!(matches!(
        mismatch,
        Err(ReadModelError::InvalidRequest { .. })
    ));
}

#[test]
fn history_pages_a_full_flow_and_allocates_pending_ids_at_close() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.complete_wait_for();
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision {
        close_decision: Some(CloseDecision {
            close_decision_type: CloseDecisionType::ForceComplete as i32,
            close_input: Some(string_value("done")),
            ..CloseDecision::default()
        }),
        ..StepDecision::default()
    });
    let first = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        2,
        &[],
        0,
        usize::MAX,
    )
    .unwrap();
    assert_eq!(
        first
            .events
            .iter()
            .map(|event| event.event_id)
            .collect::<Vec<_>>(),
        [1, 2]
    );
    assert_eq!(first.next_internal_event_id, 3);
    assert!(!first.next_page_token.is_empty());
    let second = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        2,
        &first.next_page_token,
        0,
        usize::MAX,
    )
    .unwrap();
    assert_eq!(
        second
            .events
            .iter()
            .map(|event| event.event_id)
            .collect::<Vec<_>>(),
        [3, 4]
    );
    assert!(second.next_page_token.is_empty());
    let all = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap();
    assert!(matches!(
        all.events[0].payload,
        Some(flow_history_event::Payload::FlowStartedOrContinued(_))
    ));
    assert!(matches!(
        all.events[1].payload,
        Some(flow_history_event::Payload::StepWaitForCompleted(_))
    ));
    assert!(matches!(
        all.events[2].payload,
        Some(flow_history_event::Payload::StepExecuteCompleted(_))
    ));
    assert!(matches!(
        all.events[3].payload,
        Some(flow_history_event::Payload::FlowClosed(_))
    ));
    assert!(all.events.iter().all(|event| event.run_attempt == 1));
    let wait =
        is_history_event_available(&harness.state, harness.context.flow_hash, harness.run_id, 3)
            .unwrap();
    assert!(wait.event_available);
    assert_eq!(wait.available_internal_event_id, 3);

    for is_running in [false, true] {
        let mut pending = Harness::new();
        pending.start(FlowStartOptions::default(), None);
        let scheduled_at = pending.now_micros;
        if is_running {
            pending.start_attempt(StepMethod::WaitFor);
        }
        let started_at = if is_running {
            pending.now_micros
        } else {
            scheduled_at
        };
        pending.stop();
        let events = get_history_events(
            &pending.state,
            pending.context.flow_hash,
            pending.run_id,
            0,
            0,
            &[],
            0,
            usize::MAX,
        )
        .unwrap()
        .events;
        assert_eq!(
            events
                .iter()
                .map(|event| event.event_id)
                .collect::<Vec<_>>(),
            [1, 2, 3]
        );
        let Some(flow_history_event::Payload::StepWaitForPending(method)) = &events[1].payload
        else {
            panic!("close must project a pending WaitFor call");
        };
        assert_eq!(
            method.phase,
            if is_running {
                dexzd_protocol::dex::PendingStepMethodPhase::Started as i32
            } else {
                dexzd_protocol::dex::PendingStepMethodPhase::Scheduled as i32
            }
        );
        assert!(!method.input.as_ref().unwrap().unavailable);
        assert_eq!(
            method.input.as_ref().unwrap().step_input,
            Some(string_value("input"))
        );
        assert_eq!(
            without_scheduled_time(&method.context),
            Some(StepMethodEventContext {
                step_execution_id: "ChargeStep-1".to_owned(),
                from_step_execution_id: "__start__".to_owned(),
                step_type: "ChargeStep".to_owned(),
                durability: StepDurability::Sync as i32,
                final_attempt: 1,
                started_time: Some(test_timestamp(started_at)),
                duration: Some(test_duration(started_at, pending.now_micros)),
                method_options: Some(StepMethodOptions {
                    timeout_seconds: 7_200,
                    heartbeat_timeout_seconds: 60,
                    retry_policy: Some(RetryPolicy {
                        initial_interval_seconds: 1,
                        backoff_coefficient: 2.0,
                        maximum_interval_seconds: 100,
                        maximum_attempts: 0,
                        total_duration_seconds: 14_400,
                    }),
                }),
                from_event_id: 1,
                ..StepMethodEventContext::default()
            })
        );
        assert!(matches!(
            events[2].payload,
            Some(flow_history_event::Payload::FlowClosed(_))
        ));
    }
}

#[test]
fn completed_method_contexts_include_effective_options_and_timing() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            flow_config_override: Some(FlowConfig {
                step_durability: Some(StepDurability::Async as i32),
                ..FlowConfig::default()
            }),
            ..FlowStartOptions::default()
        },
        Some(StepOptions {
            wait_for_timeout_seconds: 17,
            heartbeat_timeout_seconds: 9,
            wait_for_durability_override: StepDurability::Sync as i32,
            wait_for_retry_policy: Some(RetryPolicy {
                maximum_attempts: 3,
                ..RetryPolicy::default()
            }),
            execute_retry_policy: Some(RetryPolicy {
                maximum_interval_seconds: 25,
                ..RetryPolicy::default()
            }),
            ..StepOptions::default()
        }),
    );
    harness.start_attempt(StepMethod::WaitFor);
    let wait_for_started_at = harness.now_micros;
    let wait_for_routing = PullRouting {
        sticky_app_worker_id: "worker-a".to_owned(),
        served_by_app_worker_id: "worker-a".to_owned(),
        source: PullRoutingSource::StickyQueue as i32,
        task_queue: String::new(),
    };
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse::default(),
        )),
        app_worker_id: "worker-a".to_owned(),
        pull_routing: Some(wait_for_routing.clone()),
        ..StepMethodCompletedCommand::default()
    }));
    let wait_for_completed_at = harness.now_micros;
    harness.start_attempt(StepMethod::Execute);
    let execute_started_at = harness.now_micros;
    let execute_routing = PullRouting {
        sticky_app_worker_id: "worker-a".to_owned(),
        served_by_app_worker_id: "worker-b".to_owned(),
        source: PullRoutingSource::FlowTypeQueue as i32,
        task_queue: String::new(),
    };
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::Execute as i32,
        }),
        attempt: 1,
        response: Some(step_method_completed_command::Response::Execute(
            InvokeExecuteMethodResponse {
                step_decision: Some(StepDecision::default()),
                ..InvokeExecuteMethodResponse::default()
            },
        )),
        app_worker_id: "worker-b".to_owned(),
        pull_routing: Some(execute_routing.clone()),
        ..StepMethodCompletedCommand::default()
    }));
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let Some(flow_history_event::Payload::StepWaitForCompleted(wait_for)) = &events[1].payload
    else {
        panic!("WaitFor completion event exists");
    };
    assert_eq!(
        without_scheduled_time(&wait_for.context),
        Some(StepMethodEventContext {
            step_execution_id: "ChargeStep-1".to_owned(),
            from_step_execution_id: "__start__".to_owned(),
            step_type: "ChargeStep".to_owned(),
            durability: StepDurability::Sync as i32,
            final_attempt: 1,
            started_time: Some(test_timestamp(wait_for_started_at)),
            duration: Some(prost_types::Duration {
                seconds: 0,
                nanos: 1_000_000,
            }),
            method_options: Some(StepMethodOptions {
                timeout_seconds: 17,
                heartbeat_timeout_seconds: 9,
                retry_policy: Some(RetryPolicy {
                    initial_interval_seconds: 1,
                    backoff_coefficient: 2.0,
                    maximum_interval_seconds: 100,
                    maximum_attempts: 3,
                    total_duration_seconds: 14_400,
                }),
            }),
            pull_routing: Some(wait_for_routing),
            from_event_id: 1,
            ..StepMethodEventContext::default()
        })
    );
    assert_eq!(events[1].event_id, 2);
    let Some(flow_history_event::Payload::StepExecuteCompleted(execute)) = &events[2].payload
    else {
        panic!("Execute completion event exists");
    };
    assert_eq!(
        without_scheduled_time(&execute.context),
        Some(StepMethodEventContext {
            step_execution_id: "ChargeStep-1".to_owned(),
            from_step_execution_id: "__start__".to_owned(),
            step_type: "ChargeStep".to_owned(),
            durability: StepDurability::Async as i32,
            final_attempt: 1,
            started_time: Some(test_timestamp(execute_started_at)),
            duration: Some(prost_types::Duration {
                seconds: 0,
                nanos: 1_000_000,
            }),
            method_options: Some(StepMethodOptions {
                timeout_seconds: 7_200,
                heartbeat_timeout_seconds: 9,
                retry_policy: Some(RetryPolicy {
                    initial_interval_seconds: 1,
                    backoff_coefficient: 2.0,
                    maximum_interval_seconds: 25,
                    maximum_attempts: 0,
                    total_duration_seconds: 14_400,
                }),
            }),
            pull_routing: Some(execute_routing),
            from_event_id: 1,
            wait_for_completed_event_id: 2,
            wait_for_completed_time: Some(test_timestamp(wait_for_completed_at)),
            ..StepMethodEventContext::default()
        })
    );
}

#[test]
fn method_context_keeps_durability_from_the_method_schedule() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions {
            flow_config_override: Some(FlowConfig {
                step_durability: Some(StepDurability::Async as i32),
                ..FlowConfig::default()
            }),
            ..FlowStartOptions::default()
        },
        None,
    );
    let update_durability = |durability| {
        Command::FlowConfigUpdate(FlowConfigUpdateCommand {
            request: Some(UpdateFlowConfigRequest {
                flow_config: Some(FlowConfig {
                    step_durability: Some(durability as i32),
                    ..FlowConfig::default()
                }),
                ..UpdateFlowConfigRequest::default()
            }),
        })
    };
    harness.apply(update_durability(StepDurability::Sync));
    harness.start_attempt(StepMethod::WaitFor);
    harness.complete_wait_for();
    harness.apply(update_durability(StepDurability::Async));
    harness.start_attempt(StepMethod::Execute);
    harness.complete_execute(StepDecision::default());
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let Some(flow_history_event::Payload::StepWaitForCompleted(wait_for)) = &events[1].payload
    else {
        panic!("WaitFor completion event exists");
    };
    assert_eq!(
        wait_for.context.as_ref().unwrap().durability,
        StepDurability::Async as i32
    );
    let Some(flow_history_event::Payload::StepExecuteCompleted(execute)) = &events[2].payload
    else {
        panic!("Execute completion event exists");
    };
    assert_eq!(
        execute.context.as_ref().unwrap().durability,
        StepDurability::Sync as i32
    );
}

#[test]
fn retried_method_contexts_keep_the_previous_failure_and_final_start() {
    let mut harness = Harness::new();
    harness.start(
        FlowStartOptions::default(),
        Some(StepOptions {
            wait_for_retry_policy: Some(RetryPolicy {
                maximum_attempts: 2,
                ..RetryPolicy::default()
            }),
            execute_retry_policy: Some(RetryPolicy {
                maximum_attempts: 2,
                ..RetryPolicy::default()
            }),
            ..StepOptions::default()
        }),
    );
    let invocation_key = |method| StepInvocationKey {
        step_execution_id: "ChargeStep-1".to_owned(),
        method: method as i32,
    };
    let failure_routing = |served_by: &str| PullRouting {
        sticky_app_worker_id: "worker-a".to_owned(),
        served_by_app_worker_id: served_by.to_owned(),
        source: PullRoutingSource::FlowTypeQueue as i32,
        task_queue: String::new(),
    };
    let failure_command = |method, attempt, detail: &str| {
        Command::StepAttemptFailed(StepAttemptFailedCommand {
            invocation: Some(invocation_key(method)),
            attempt,
            kind: StepAttemptFailureKind::WorkerError as i32,
            worker_error: Some(WorkerErrorResponse {
                detail: detail.to_owned(),
                ..WorkerErrorResponse::default()
            }),
            pull_routing: Some(failure_routing(detail)),
            ..StepAttemptFailedCommand::default()
        })
    };
    let retry_timer = |method| {
        Command::TimersFired(TimersFiredCommand {
            timers: vec![TimerId {
                run_attempt: 1,
                kind: Some(timer_id::Kind::RetryBackoff(RetryBackoffTimerId {
                    invocation: Some(invocation_key(method)),
                    next_attempt: 2,
                })),
            }],
        })
    };
    let start_second_attempt = |method| {
        Command::StepAttemptStarted(StepAttemptStartedCommand {
            invocation: Some(invocation_key(method)),
            attempt: 2,
            task_id: vec![3; 16],
            pull_routing: None,
        })
    };

    harness.start_attempt(StepMethod::WaitFor);
    let wait_for_started_at = harness.now_micros;
    harness.apply(failure_command(StepMethod::WaitFor, 1, "wait retry"));
    harness.apply(retry_timer(StepMethod::WaitFor));
    harness.apply(start_second_attempt(StepMethod::WaitFor));
    let wait_for_retry_started_at = harness.now_micros;
    harness.apply(Command::StepMethodCompleted(StepMethodCompletedCommand {
        invocation: Some(invocation_key(StepMethod::WaitFor)),
        attempt: 2,
        response: Some(step_method_completed_command::Response::WaitFor(
            InvokeWaitForMethodResponse::default(),
        )),
        ..StepMethodCompletedCommand::default()
    }));
    let wait_for_completed_at = harness.now_micros;

    harness.start_attempt(StepMethod::Execute);
    let execute_started_at = harness.now_micros;
    harness.apply(failure_command(StepMethod::Execute, 1, "execute retry"));
    harness.apply(retry_timer(StepMethod::Execute));
    harness.apply(start_second_attempt(StepMethod::Execute));
    let execute_retry_started_at = harness.now_micros;
    harness.apply(failure_command(StepMethod::Execute, 2, "execute final"));
    let execute_failed_at = harness.now_micros;

    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let Some(flow_history_event::Payload::StepWaitForCompleted(wait_for)) = &events[1].payload
    else {
        panic!("retried WaitFor completion event exists");
    };
    let wait_for_context = wait_for.context.as_ref().unwrap();
    assert_eq!(wait_for_context.step_execution_id, "ChargeStep-1");
    assert_eq!(wait_for_context.from_step_execution_id, "__start__");
    assert_eq!(wait_for_context.step_type, "ChargeStep");
    assert_eq!(wait_for_context.durability, StepDurability::Sync as i32);
    assert_eq!(wait_for_context.final_attempt, 2);
    assert_ne!(wait_for_started_at, wait_for_retry_started_at);
    assert_eq!(
        wait_for_context.started_time,
        Some(test_timestamp(wait_for_retry_started_at))
    );
    assert_eq!(
        wait_for_context.duration,
        Some(test_duration(
            wait_for_retry_started_at,
            wait_for_completed_at
        ))
    );
    assert_eq!(
        wait_for_context.method_options,
        Some(expected_default_method_options(2))
    );
    let wait_for_failure = wait_for_context.last_failure_info.as_ref().unwrap();
    assert_eq!(
        wait_for_failure
            .details
            .as_ref()
            .unwrap()
            .original_worker_error_detail,
        "wait retry"
    );
    assert_eq!(wait_for_failure.attempt, 1);
    assert_eq!(
        wait_for_failure.pull_routing,
        Some(failure_routing("wait retry"))
    );
    assert!(wait_for_context.pull_routing.is_none());

    let Some(flow_history_event::Payload::StepExecuteFailed(execute)) = &events[2].payload else {
        panic!("retried Execute failure event exists");
    };
    let execute_context = execute.context.as_ref().unwrap();
    assert_eq!(execute_context.step_execution_id, "ChargeStep-1");
    assert_eq!(execute_context.from_step_execution_id, "__start__");
    assert_eq!(execute_context.step_type, "ChargeStep");
    assert_eq!(execute_context.durability, StepDurability::Sync as i32);
    assert_eq!(execute_context.final_attempt, 2);
    assert_ne!(execute_started_at, execute_retry_started_at);
    assert_eq!(
        execute_context.started_time,
        Some(test_timestamp(execute_retry_started_at))
    );
    assert_eq!(
        execute_context.duration,
        Some(test_duration(execute_retry_started_at, execute_failed_at))
    );
    assert_eq!(
        execute_context.method_options,
        Some(expected_default_method_options(2))
    );
    let previous_failure = execute_context.last_failure_info.as_ref().unwrap();
    assert_eq!(
        previous_failure
            .details
            .as_ref()
            .unwrap()
            .original_worker_error_detail,
        "execute retry"
    );
    assert_eq!(previous_failure.attempt, 1);
    assert_eq!(
        previous_failure.pull_routing,
        Some(failure_routing("execute retry"))
    );
    assert_eq!(
        execute_context.pull_routing,
        Some(failure_routing("execute final"))
    );
    let final_failure = execute.output.as_ref().unwrap().failure.as_ref().unwrap();
    assert_eq!(
        final_failure
            .details
            .as_ref()
            .unwrap()
            .original_worker_error_detail,
        "execute final"
    );
    assert_eq!(final_failure.attempt, 2);
}

#[test]
fn exhausted_first_attempt_has_no_previous_failure_in_history_context() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    let started_at = harness.now_micros;
    harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
        invocation: Some(StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        }),
        attempt: 1,
        kind: StepAttemptFailureKind::WorkerError as i32,
        is_non_retryable: true,
        worker_error: Some(WorkerErrorResponse {
            detail: "first failure".to_owned(),
            ..WorkerErrorResponse::default()
        }),
        ..StepAttemptFailedCommand::default()
    }));
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let Some(flow_history_event::Payload::StepWaitForFailed(failed)) = &events[1].payload else {
        panic!("first attempt failure event exists");
    };
    let context = failed.context.as_ref().unwrap();
    assert_eq!(context.final_attempt, 1);
    assert_eq!(context.started_time, Some(test_timestamp(started_at)));
    assert_eq!(
        context.duration,
        Some(test_duration(started_at, harness.now_micros))
    );
    assert!(context.last_failure_info.is_none());
    let failure = failed.output.as_ref().unwrap().failure.as_ref().unwrap();
    assert_eq!(failure.attempt, 1);
    assert_eq!(
        failure
            .details
            .as_ref()
            .unwrap()
            .original_worker_error_detail,
        "first failure"
    );
}

#[test]
fn pending_retry_context_reports_the_last_started_attempt() {
    for is_retry_running in [false, true] {
        let mut harness = Harness::new();
        harness.start(
            FlowStartOptions::default(),
            Some(StepOptions {
                wait_for_retry_policy: Some(RetryPolicy {
                    maximum_attempts: 3,
                    ..RetryPolicy::default()
                }),
                ..StepOptions::default()
            }),
        );
        let first_attempt_at = harness.now_micros;
        harness.start_attempt(StepMethod::WaitFor);
        let invocation = StepInvocationKey {
            step_execution_id: "ChargeStep-1".to_owned(),
            method: StepMethod::WaitFor as i32,
        };
        harness.apply(Command::StepAttemptFailed(StepAttemptFailedCommand {
            invocation: Some(invocation.clone()),
            attempt: 1,
            kind: StepAttemptFailureKind::WorkerError as i32,
            worker_error: Some(WorkerErrorResponse {
                detail: "retry later".to_owned(),
                ..WorkerErrorResponse::default()
            }),
            ..StepAttemptFailedCommand::default()
        }));
        harness.apply(Command::TimersFired(TimersFiredCommand {
            timers: vec![TimerId {
                run_attempt: 1,
                kind: Some(timer_id::Kind::RetryBackoff(RetryBackoffTimerId {
                    invocation: Some(invocation.clone()),
                    next_attempt: 2,
                })),
            }],
        }));
        if is_retry_running {
            harness.apply(Command::StepAttemptStarted(StepAttemptStartedCommand {
                invocation: Some(invocation),
                attempt: 2,
                task_id: vec![3; 16],
                pull_routing: None,
            }));
        }
        let expected_started_at = if is_retry_running {
            harness.now_micros
        } else {
            first_attempt_at
        };
        harness.stop();
        let events = get_history_events(
            &harness.state,
            harness.context.flow_hash,
            harness.run_id,
            0,
            0,
            &[],
            0,
            usize::MAX,
        )
        .unwrap()
        .events;
        let Some(flow_history_event::Payload::StepWaitForPending(pending)) = &events[1].payload
        else {
            panic!("retry pending event exists");
        };
        assert_eq!(
            pending.phase,
            if is_retry_running {
                dexzd_protocol::dex::PendingStepMethodPhase::Started as i32
            } else {
                dexzd_protocol::dex::PendingStepMethodPhase::Scheduled as i32
            }
        );
        let context = pending.context.as_ref().unwrap();
        assert_eq!(context.step_execution_id, "ChargeStep-1");
        assert_eq!(context.from_step_execution_id, "__start__");
        assert_eq!(context.step_type, "ChargeStep");
        assert_eq!(context.durability, StepDurability::Sync as i32);
        assert_eq!(context.final_attempt, if is_retry_running { 2 } else { 1 });
        assert_eq!(
            context.started_time,
            Some(test_timestamp(expected_started_at))
        );
        assert_eq!(
            context.duration,
            Some(test_duration(expected_started_at, harness.now_micros))
        );
        assert_eq!(
            context.method_options,
            Some(expected_default_method_options(3))
        );
        let previous_failure = context.last_failure_info.as_ref().unwrap();
        assert_eq!(
            previous_failure
                .details
                .as_ref()
                .unwrap()
                .original_worker_error_detail,
            "retry later"
        );
        assert_eq!(previous_failure.attempt, 1);
        assert!(context.pull_routing.is_none());
    }
}

fn expected_default_method_options(maximum_attempts: i32) -> StepMethodOptions {
    StepMethodOptions {
        timeout_seconds: 7_200,
        heartbeat_timeout_seconds: 60,
        retry_policy: Some(RetryPolicy {
            initial_interval_seconds: 1,
            backoff_coefficient: 2.0,
            maximum_interval_seconds: 100,
            maximum_attempts,
            total_duration_seconds: 14_400,
        }),
    }
}

fn test_timestamp(micros: i64) -> prost_types::Timestamp {
    prost_types::Timestamp {
        seconds: micros.div_euclid(1_000_000),
        nanos: i32::try_from(micros.rem_euclid(1_000_000) * 1000)
            .expect("fractional microseconds fit i32"),
    }
}

fn test_duration(started_at_micros: i64, ended_at_micros: i64) -> prost_types::Duration {
    let duration_micros = ended_at_micros - started_at_micros;
    prost_types::Duration {
        seconds: duration_micros / 1_000_000,
        nanos: i32::try_from(duration_micros % 1_000_000).expect("fractional microseconds fit i32")
            * 1000,
    }
}

#[test]
fn failed_close_drops_pending_step_method_events() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.apply(Command::FlowStop(FlowStopCommand {
        request: Some(StopFlowRequest {
            stop_type: StopType::Fail as i32,
            ..StopFlowRequest::default()
        }),
    }));
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    assert_eq!(events.len(), 2);
    assert!(matches!(
        events[1].payload,
        Some(flow_history_event::Payload::FlowClosed(_))
    ));
}

#[test]
fn fail_policy_flow_timeout_drops_pending_step_method_events() {
    let mut harness = Harness::new();
    harness.start_with_timeout(FlowStartOptions::default(), None, 30);
    harness.start_attempt(StepMethod::WaitFor);
    harness.apply(Command::TimersFired(TimersFiredCommand {
        timers: vec![TimerId {
            run_attempt: 1,
            kind: Some(timer_id::Kind::FlowTimeout(FlowTimeoutTimerId {})),
        }],
    }));
    let summary =
        get_flow_summary(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    assert_eq!(summary.flow_status, FlowStatus::Failed as i32);
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    assert_eq!(events.len(), 2);
    assert!(matches!(
        events[1].payload,
        Some(flow_history_event::Payload::FlowClosed(_))
    ));
}

#[test]
fn pending_execute_includes_condition_results_and_state_only_lists_completed_conditions() {
    let mut harness = Harness::new();
    harness.start(FlowStartOptions::default(), None);
    harness.start_attempt(StepMethod::WaitFor);
    harness.complete_wait_for();
    harness.set_step_condition_results(ConditionResultsRecord {
        timer_results: vec![
            TimerResult {
                condition_id: "pending-timer".to_owned(),
                condition_status: ConditionStatus::Waiting as i32,
            },
            TimerResult {
                condition_id: "done-timer".to_owned(),
                condition_status: ConditionStatus::Completed as i32,
            },
        ],
        sub_flow_results: vec![
            StoredFlowResult {
                flow_status: FlowStatus::Running as i32,
                ..StoredFlowResult::default()
            },
            StoredFlowResult {
                flow_status: FlowStatus::Completed as i32,
                ..StoredFlowResult::default()
            },
        ],
        ..ConditionResultsRecord::default()
    });
    harness.start_attempt(StepMethod::Execute);
    let execute_started_at = harness.now_micros;
    let state = get_flow_state(&harness.state, harness.context.flow_hash, harness.run_id).unwrap();
    let completed = state.active_step_executions[0]
        .completed_conditions
        .as_ref()
        .unwrap();
    assert_eq!(completed.completed_timer_conditions.len(), 1);
    assert!(completed.completed_timer_conditions.contains_key(&1));
    assert_eq!(completed.completed_sub_flow_results.len(), 1);
    assert!(completed.completed_sub_flow_results.contains_key(&1));
    harness.stop();
    let events = get_history_events(
        &harness.state,
        harness.context.flow_hash,
        harness.run_id,
        0,
        0,
        &[],
        0,
        usize::MAX,
    )
    .unwrap()
    .events;
    let Some(flow_history_event::Payload::StepExecutePending(method)) = &events[2].payload else {
        panic!("close must project a pending Execute call");
    };
    let context = method.context.as_ref().unwrap();
    assert_eq!(context.step_execution_id, "ChargeStep-1");
    assert_eq!(context.from_step_execution_id, "__start__");
    assert_eq!(context.step_type, "ChargeStep");
    assert_eq!(context.durability, StepDurability::Sync as i32);
    assert_eq!(context.final_attempt, 1);
    assert_eq!(
        context.started_time,
        Some(test_timestamp(execute_started_at))
    );
    assert_eq!(
        context.duration,
        Some(test_duration(execute_started_at, harness.now_micros))
    );
    assert_eq!(
        context.method_options,
        Some(expected_default_method_options(0))
    );
    assert!(context.last_failure_info.is_none());
    assert!(context.pull_routing.is_none());
    let input = method.input.as_ref().unwrap();
    assert!(!input.unavailable);
    assert_eq!(
        input
            .condition_results
            .as_ref()
            .unwrap()
            .timer_results
            .len(),
        2
    );
    assert_eq!(
        input
            .condition_results
            .as_ref()
            .unwrap()
            .sub_flow_results
            .len(),
        2
    );
}

/// Returns `context` without its scheduled time, after checking it does not follow the start.
fn without_scheduled_time(
    context: &Option<StepMethodEventContext>,
) -> Option<StepMethodEventContext> {
    let mut context = context.clone()?;
    let scheduled = context
        .scheduled_time
        .take()
        .expect("method contexts carry a scheduled time");
    let started = context.started_time.expect("method contexts carry a start");
    assert!((scheduled.seconds, scheduled.nanos) <= (started.seconds, started.nanos));
    Some(context)
}
