// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use dexzd_engine::{
    CommitUrgency, DeterministicCommandApplier, EngineCommandAndEffectHooks, EngineNode,
    EngineNodeConfig, EngineNodeDependencies, EngineServices, LocalStoreConfig, NodeStopReason,
};
use dexzd_keyspace::row_keys::{checkpoint_key, history_record_key, run_named_key};
use dexzd_keyspace::{ColumnFamily, PartitionHasher, RunId, RunTable, TenantId};
use dexzd_object_store::{
    FaultAction, FaultInjector, InMemoryObjectStore, ObjectStore, ObjectStoreOperation,
    WriteCondition,
};
use dexzd_protocol::dex::{
    FlowResetType, FlowTimeoutPolicy, InvokeRpcRequest, InvokeWorkerRpcResponse, ResetFlowRequest,
    StartFlowRequest, StepDecision, StepMovement, WorkerTarget,
};
use dexzd_protocol::dexzd::v1::{
    CheckpointRecord, FlowCommand, FlowStartCommand, HistoryRecord, RpcCommittedCommand,
    RunSettings, SnapshotManifest, TimeTravelCommand, command_reply, flow_command::Command,
};
use dexzd_storage::{
    LocalReadView, LocalStore, RestoredLocalStore, RocksDbStoreOptions, WriteBatch,
};
use prost::Message;
use tokio::sync::Notify;

use crate::harness::{
    CountingApplier, PARTITION_COUNT, RecordingCommandAndEffectHooks, TestCluster,
};

pub(crate) async fn start_deterministic_node(
    cluster: &TestCluster,
    config: &EngineNodeConfig,
) -> (
    EngineNode,
    Arc<RestoredLocalStore>,
    PartitionHasher,
    Arc<RecordingCommandAndEffectHooks>,
) {
    let captured = Arc::new(Mutex::new(None));
    let captured_for_factory = captured.clone();
    let recording_hooks = Arc::new(RecordingCommandAndEffectHooks::default());
    let runtime_for_factory = recording_hooks.clone();
    let node = EngineNode::start(
        config,
        EngineNodeDependencies {
            metrics: Arc::new(dexzd_metrics::NodeMetrics::unregistered()),
            object_store: cluster.object_store.clone(),
            clock: cluster.clock.clone(),
            applier: Arc::new(DeterministicCommandApplier),
            id_source: Arc::new(dexzd_engine::SystemEngineIdSource),
            lease_validity_deadline: dexzd_cluster_metadata::LeaseValidityDeadline::disarmed(),
        },
        move |services: EngineServices| {
            *captured_for_factory.lock().expect("capture lock") =
                Some((services.local_store, services.partition_hasher));
            EngineCommandAndEffectHooks {
                committed_commands: runtime_for_factory.clone(),
                rebuilder: runtime_for_factory,
            }
        },
    )
    .await
    .expect("deterministic node starts");
    let (store, hasher) = captured
        .lock()
        .expect("capture lock")
        .take()
        .expect("services captured");
    (node, store, hasher, recording_hooks)
}

async fn commit_flow_start(node: &EngineNode, hasher: &PartitionHasher, flow_id: &str) -> RunId {
    commit_flow_start_with_settings(node, hasher, flow_id, replay_run_settings()).await
}

fn replay_run_settings() -> RunSettings {
    RunSettings {
        history_window_events: 10_000,
        history_prune_chunk_events: 1000,
        max_retained_superseded_bytes: 256 << 20,
        retention_after_close_micros: 7 * 24 * 3600 * 1_000_000,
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

async fn commit_flow_start_with_settings(
    node: &EngineNode,
    hasher: &PartitionHasher,
    flow_id: &str,
    settings: RunSettings,
) -> RunId {
    let flow_hash = hasher.flow_hash(TenantId::DEFAULT, flow_id);
    let context = dexzd_apply::ApplyContext {
        partition: hasher.partition_of(flow_hash),
        flow_hash,
    };
    let run_id = RunId([9; 16]);
    let command = FlowCommand {
        flow_id: flow_id.to_owned(),
        command: Some(Command::FlowStart(FlowStartCommand {
            new_run_id: run_id.0.to_vec(),
            request: Some(StartFlowRequest {
                flow_id: flow_id.to_owned(),
                flow_type: "ReplayFlow".to_owned(),
                start_step_type: "StartStep".to_owned(),
                request_id: "start-replay-flow".to_owned(),
                ..StartFlowRequest::default()
            }),
            settings: Some(settings),
            resolved_timeout_policy: FlowTimeoutPolicy::Fail as i32,
            worker_target: Some(WorkerTarget {
                is_pull_mode: true,
                ..WorkerTarget::default()
            }),
            hard_delete_objects: Vec::new(),
            request_fingerprint: Vec::new(),
            ..FlowStartCommand::default()
        })),
        ..FlowCommand::default()
    };
    let (_, ticket) = node
        .committer()
        .submit(context, command, CommitUrgency::Prompt)
        .expect("start submitted");
    let committed = ticket.wait().await.expect("start committed");
    assert!(matches!(
        committed.outcome.reply.reply,
        Some(command_reply::Reply::StartFlow(_))
    ));
    run_id
}

async fn submit_time_travel(
    node: &EngineNode,
    hasher: &PartitionHasher,
    flow_id: &str,
    run_id: RunId,
) -> (
    FlowCommand,
    Result<dexzd_engine::CommittedCommand, dexzd_engine::CommitError>,
) {
    let flow_hash = hasher.flow_hash(TenantId::DEFAULT, flow_id);
    let context = dexzd_apply::ApplyContext {
        partition: hasher.partition_of(flow_hash),
        flow_hash,
    };
    let command = FlowCommand {
        flow_id: flow_id.to_owned(),
        run_id: run_id.0.to_vec(),
        command: Some(Command::TimeTravel(TimeTravelCommand {
            staging_id: Vec::new(),
            computed_through_seq: 0,
            target_run_attempt: 0,
            target_run_seq: 0,
            should_restore_running_as_pending: false,
            should_reject_publication_during_pending_close: false,
            request: Some(ResetFlowRequest {
                flow_id: flow_id.to_owned(),
                reset_type: FlowResetType::Beginning as i32,
                run_attempt: 1,
                reason: "replay verification".to_owned(),
                skip_writes_reapply: true,
                ..ResetFlowRequest::default()
            }),
        })),
        ..FlowCommand::default()
    };
    // An owner stages the result it computed before it submits the TimeTravel.
    let mut commands = {
        let view = node.committer().committed_view().expect("view opens");
        dexzd_apply::stage_time_travel_for_test(&context, &view, &command)
            .expect("time travel computes")
            .expect("time travel is accepted")
            .commands
    };
    let time_travel = commands.pop().expect("staging ends with the TimeTravel");
    for stage in commands {
        let (_, ticket) = node
            .committer()
            .submit(context, stage, CommitUrgency::Prompt)
            .expect("stage submitted");
        let committed = ticket.wait().await.expect("stage committed");
        assert!(matches!(
            committed.outcome.reply.reply,
            Some(command_reply::Reply::Ok(_))
        ));
    }
    let (stamped, ticket) = node
        .committer()
        .submit(context, time_travel, CommitUrgency::Prompt)
        .expect("travel submitted");
    (stamped, ticket.wait().await)
}

#[derive(Default)]
struct DelayedSnapshotDelete {
    is_armed: AtomicBool,
    should_fail_manifest_put: AtomicBool,
    entered: Notify,
}

impl FaultInjector for DelayedSnapshotDelete {
    fn action(&self, operation: ObjectStoreOperation, key: &str) -> FaultAction {
        if operation == ObjectStoreOperation::Put
            && key.contains("/manifest/")
            && self.should_fail_manifest_put.swap(false, Ordering::SeqCst)
        {
            return FaultAction::FailBeforeEffect;
        }
        if operation == ObjectStoreOperation::Delete
            && key.is_empty()
            && self.is_armed.swap(false, Ordering::SeqCst)
        {
            self.entered.notify_one();
            return FaultAction::Delay(Duration::from_secs(30));
        }
        FaultAction::Proceed
    }
}

async fn snapshot_manifest_keys(cluster: &TestCluster) -> Vec<String> {
    cluster
        .object_store
        .list("snapshot/", None, 1000)
        .await
        .expect("list snapshots")
        .objects
        .into_iter()
        .map(|object| object.key)
        .filter(|key| key.contains("/manifest/"))
        .collect()
}

async fn log_batch_keys(cluster: &TestCluster) -> Vec<String> {
    cluster
        .object_store
        .list("log/", None, 1000)
        .await
        .expect("list log")
        .objects
        .into_iter()
        .map(|object| object.key)
        .collect()
}

#[tokio::test(start_paused = true)]
async fn snapshot_covers_every_partition_and_is_recorded_in_the_manifest() {
    let mut cluster = TestCluster::new();
    let test = cluster.start_in_memory().await;
    test.commit_prompt("snapshot-flow", 2).await;
    let reference = test.node.take_snapshot().await.expect("snapshot succeeds");
    let content = cluster
        .object_store
        .get(&reference.manifest_key)
        .await
        .expect("read manifest")
        .expect("manifest exists");
    let manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
    assert_eq!(manifest.partition_positions.len(), PARTITION_COUNT as usize);
    let cluster_manifest = dexzd_cluster_metadata::read_manifest(cluster.object_store.as_ref())
        .await
        .expect("read cluster manifest")
        .expect("cluster manifest exists");
    assert!(
        cluster_manifest
            .partitions
            .iter()
            .all(|partition| partition.snapshot.as_ref() == Some(&reference))
    );
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn snapshots_start_after_the_log_threshold_or_the_interval() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.log_threshold_bytes = 1;
    let test = cluster
        .start(
            &config,
            Arc::new(CountingApplier::default()),
            Arc::new(RecordingCommandAndEffectHooks::default()),
        )
        .await
        .expect("node starts");
    assert!(snapshot_manifest_keys(&cluster).await.is_empty());
    test.commit_prompt("threshold-flow", 1).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.node.shutdown().await.expect("lease released");

    let mut cluster = TestCluster::new();
    let test = cluster.start_in_memory().await;
    tokio::time::sleep(Duration::from_secs(9 * 60)).await;
    assert!(snapshot_manifest_keys(&cluster).await.is_empty());
    tokio::time::sleep(Duration::from_secs(61)).await;
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);

    // Nothing committed since that snapshot, so later intervals write nothing.
    let snapshot_writes = || {
        cluster
            .faults
            .count_operations(ObjectStoreOperation::Put, |key| {
                key.starts_with("snapshot/") || key == "manifest"
            })
    };
    let writes_after_first_snapshot = snapshot_writes();
    tokio::time::sleep(Duration::from_secs(35 * 60)).await;
    assert_eq!(snapshot_writes(), writes_after_first_snapshot);
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.commit_prompt("idle-flow", 1).await;
    tokio::time::sleep(Duration::from_secs(10 * 60 + 2)).await;
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 2);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn restart_restores_the_snapshot_and_replays_only_later_batches() {
    let mut cluster = TestCluster::new();
    let first = cluster.start_in_memory().await;
    first.commit_prompt("restore-flow", 3).await;
    first.node.take_snapshot().await.expect("snapshot succeeds");
    let mut last_committed_command = None;
    for _ in 0..2 {
        let (command, ticket) = first
            .submit("restore-flow", CommitUrgency::Prompt)
            .expect("submit tail command");
        ticket.wait().await.expect("tail command commits");
        last_committed_command = Some(command);
    }
    let last_committed_command = last_committed_command.expect("tail has a command");
    let continuous = first
        .node
        .committer()
        .committed_view()
        .expect("continuous state view");
    drop(first);

    let second = cluster.start_in_memory().await;
    assert_eq!(
        second.applier.applied_commands().len(),
        2 * (1 + usize::from(cfg!(debug_assertions)))
    );
    assert_eq!(second.committed_count("restore-flow").await, 5);
    let recovered = second
        .node
        .committer()
        .committed_view()
        .expect("recovered state view");
    dexzd_storage::compare_store_views(
        &continuous,
        &recovered,
        &[
            // Restoring a snapshot starts a new local store lineage.
            dexzd_storage::CanonicalizedStoreField::NodeLineageId,
            // The restored store starts a new snapshot sequence.
            dexzd_storage::CanonicalizedStoreField::NodeLastSnapshotNumber,
            // Recovery records progress under its new writer epoch.
            dexzd_storage::CanonicalizedStoreField::PartitionApplied,
            // Recovery acquires a new writer epoch.
            dexzd_storage::CanonicalizedStoreField::PartitionAppliedEpoch,
        ],
    )
    .unwrap_or_else(|error| {
        panic!(
            "snapshot plus log differs after Flow {} command {:?}: {error}",
            last_committed_command.flow_id, last_committed_command.command_id
        )
    });
    second.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn snapshot_only_time_travel_target_is_counted_as_unverifiable() {
    let cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.commit.debug_replay_checks = true;
    let (first, _, hasher, _) = start_deterministic_node(&cluster, &config).await;
    let run_id = commit_flow_start(&first, &hasher, "snapshot-only-flow").await;
    first.take_snapshot().await.expect("snapshot succeeds");
    drop(first);

    let (second, _, hasher, replayed_runtime) = start_deterministic_node(&cluster, &config).await;
    assert!(replayed_runtime.committed_commands().is_empty());
    let (_, result) = submit_time_travel(&second, &hasher, "snapshot-only-flow", run_id).await;
    let committed = result.expect("snapshot-only target remains usable");
    assert!(matches!(
        committed.outcome.reply.reply,
        Some(command_reply::Reply::TimeTravel(_))
    ));
    assert_eq!(second.time_travel_verification_counts(), (0, 1));
    second.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn snapshot_tail_replay_detects_a_corrupted_time_travel_rebuild() {
    let cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.commit.debug_replay_checks = true;
    let (first, _, hasher, _) = start_deterministic_node(&cluster, &config).await;
    first.take_snapshot().await.expect("snapshot succeeds");
    let run_id = commit_flow_start(&first, &hasher, "tail-replay-flow").await;
    drop(first);

    let (second, store, hasher, replayed_runtime) =
        start_deterministic_node(&cluster, &config).await;
    assert_eq!(
        replayed_runtime.committed_commands().len(),
        1,
        "the tail was replayed"
    );
    let (_, verified) = submit_time_travel(&second, &hasher, "tail-replay-flow", run_id).await;
    assert!(matches!(
        verified
            .expect("replayed point verifies")
            .outcome
            .reply
            .reply,
        Some(command_reply::Reply::TimeTravel(_))
    ));
    assert_eq!(second.time_travel_verification_counts(), (1, 0));
    let flow_hash = hasher.flow_hash(TenantId::DEFAULT, "tail-replay-flow");
    let history_bytes = store
        .get(
            ColumnFamily::History,
            &history_record_key(flow_hash, run_id, 1),
        )
        .expect("read replayed history")
        .expect("history exists");
    let history = HistoryRecord::decode(history_bytes.as_slice()).expect("history decodes");
    assert!(history.is_semantic);
    let checkpoint_key = checkpoint_key(flow_hash, run_id, history.attempt, history.seq);
    let checkpoint_bytes = store
        .get(ColumnFamily::History, &checkpoint_key)
        .expect("read checkpoint")
        .expect("replayed checkpoint exists");
    let mut checkpoint =
        CheckpointRecord::decode(checkpoint_bytes.as_slice()).expect("checkpoint decodes");
    checkpoint
        .run_status
        .as_mut()
        .expect("checkpoint has status")
        .closed_at_micros += 1;
    let mut batch = WriteBatch::new();
    batch.put(
        ColumnFamily::History,
        checkpoint_key,
        checkpoint.encode_to_vec(),
    );
    store.write(batch).expect("corrupt checkpoint");

    let (command, result) = submit_time_travel(&second, &hasher, "tail-replay-flow", run_id).await;
    let error = result.expect_err("the engine rejects a corrupted rebuild");
    assert!(crate::harness::is_partition_stopped(&error), "{error:?}");
    let error_report = error.to_string();
    let command_id_hex: String = command
        .command_id
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert!(error_report.contains("tail-replay-flow"), "{error_report}");
    assert!(error_report.contains(&command_id_hex), "{error_report}");
    assert!(error_report.contains("log seq"), "{error_report}");
    assert!(
        error_report.contains(&format!("semantic key ({run_id}, 1, 1)")),
        "{error_report}"
    );
    assert_eq!(
        second.halted_partitions(),
        vec![hasher.partition_of(flow_hash)]
    );
    assert_eq!(second.time_travel_verification_counts(), (1, 0));
    assert!(!command.command_id.is_empty());
    second.shutdown().await.expect("lease released");
}

/// Older binaries recorded a Step maximum of 1000 for top-level runs and 10000 for child Flows
/// without enforcing it; recovery must reapply their accepted commands unchanged.
#[tokio::test(start_paused = true)]
async fn older_binary_runs_recover_commands_over_their_step_maximum_from_snapshot_or_log() {
    for recorded_maximum in [1_000_usize, 10_000] {
        for is_snapshot_restore in [true, false] {
            let cluster = TestCluster::new();
            let config = cluster.config(LocalStoreConfig::InMemory);
            let (first, _, hasher, _) = start_deterministic_node(&cluster, &config).await;
            let run_id = commit_flow_start_with_settings(
                &first,
                &hasher,
                "older-binary-flow",
                RunSettings {
                    max_active_step_executions: recorded_maximum as u32,
                    ..replay_run_settings()
                },
            )
            .await;
            if is_snapshot_restore {
                first.take_snapshot().await.expect("snapshot succeeds");
            }
            commit_rpc_starting_steps(
                &first,
                &hasher,
                "older-binary-flow",
                run_id,
                recorded_maximum,
            )
            .await;
            let continuous = first
                .committer()
                .committed_view()
                .expect("continuous state view");
            drop(first);

            let (second, store, hasher, _) = start_deterministic_node(&cluster, &config).await;
            let recovered = second
                .committer()
                .committed_view()
                .expect("recovered state view");
            dexzd_storage::compare_store_views(
                &continuous,
                &recovered,
                &[
                    // Restoring a snapshot starts a new local store lineage.
                    dexzd_storage::CanonicalizedStoreField::NodeLineageId,
                    // The restored store starts a new snapshot sequence.
                    dexzd_storage::CanonicalizedStoreField::NodeLastSnapshotNumber,
                    // Recovery records progress under its new writer epoch.
                    dexzd_storage::CanonicalizedStoreField::PartitionApplied,
                    // Recovery acquires a new writer epoch.
                    dexzd_storage::CanonicalizedStoreField::PartitionAppliedEpoch,
                ],
            )
            .unwrap_or_else(|error| {
                panic!(
                    "recovery differs for a recorded maximum of {recorded_maximum} \
                     (snapshot restore: {is_snapshot_restore}): {error}"
                )
            });
            let flow_hash = hasher.flow_hash(TenantId::DEFAULT, "older-binary-flow");
            let last_step_key = run_named_key(
                flow_hash,
                run_id,
                RunTable::StepExecution,
                &format!("WorkStep-{recorded_maximum}"),
            );
            assert!(
                store
                    .get(ColumnFamily::Flow, &last_step_key)
                    .expect("read the last started Step")
                    .is_some(),
                "recovery kept every Step over the recorded maximum"
            );
            second.shutdown().await.expect("lease released");
        }
    }
}

/// Commits an RPC that starts `step_count` Steps and checks that it applied.
async fn commit_rpc_starting_steps(
    node: &EngineNode,
    hasher: &PartitionHasher,
    flow_id: &str,
    run_id: RunId,
    step_count: usize,
) {
    let flow_hash = hasher.flow_hash(TenantId::DEFAULT, flow_id);
    let context = dexzd_apply::ApplyContext {
        partition: hasher.partition_of(flow_hash),
        flow_hash,
    };
    let command = FlowCommand {
        flow_id: flow_id.to_owned(),
        run_id: run_id.0.to_vec(),
        command: Some(Command::RpcCommitted(RpcCommittedCommand {
            request: Some(InvokeRpcRequest {
                flow_id: flow_id.to_owned(),
                rpc_name: "startWork".to_owned(),
                request_id: "start-work".to_owned(),
                ..InvokeRpcRequest::default()
            }),
            response: Some(InvokeWorkerRpcResponse {
                step_decision: Some(StepDecision {
                    next_steps: (0..step_count)
                        .map(|_| StepMovement {
                            step_type: "WorkStep".to_owned(),
                            ..StepMovement::default()
                        })
                        .collect(),
                    ..StepDecision::default()
                }),
                ..InvokeWorkerRpcResponse::default()
            }),
            app_worker_id: "worker-rpc".to_owned(),
            ..RpcCommittedCommand::default()
        })),
        ..FlowCommand::default()
    };
    let (_, ticket) = node
        .committer()
        .submit(context, command, CommitUrgency::Prompt)
        .expect("RPC submitted");
    let committed = ticket.wait().await.expect("RPC committed");
    assert!(
        matches!(
            committed.outcome.reply.reply,
            Some(command_reply::Reply::Rpc(_))
        ),
        "{:?}",
        committed.outcome.reply
    );
}

#[tokio::test(start_paused = true)]
async fn log_batches_are_deleted_only_after_a_snapshot_is_old_enough() {
    let mut cluster = TestCluster::new();
    let test = cluster.start_in_memory().await;
    test.commit_prompt("cleanup-flow", 3).await;
    let batches_before = log_batch_keys(&cluster).await;
    test.node.take_snapshot().await.expect("first snapshot");
    assert_eq!(log_batch_keys(&cluster).await, batches_before);

    cluster.clock.shift(25 * 60 * 60 * 1_000_000);
    test.commit_prompt("cleanup-flow", 1).await;
    test.node.take_snapshot().await.expect("second snapshot");
    let batches_after = log_batch_keys(&cluster).await;
    let first_retained = batches_before.last().expect("batches exist");
    assert_eq!(batches_after.first(), Some(first_retained));
    let manifest = dexzd_cluster_metadata::read_manifest(cluster.object_store.as_ref())
        .await
        .expect("read manifest")
        .expect("manifest exists");
    let first_retained_seq: u64 = first_retained
        .rsplit('/')
        .next()
        .expect("seq segment")
        .parse()
        .expect("numeric seq");
    assert!(
        manifest
            .partitions
            .iter()
            .flat_map(|partition| &partition.segments)
            .all(|segment| segment.start_seq == first_retained_seq)
    );
    test.commit_prompt("cleanup-flow", 1).await;
    drop(test);

    let restarted = cluster.start_in_memory().await;
    assert_eq!(restarted.committed_count("cleanup-flow").await, 5);
    assert_eq!(
        restarted.applier.applied_commands().len(),
        1 + usize::from(cfg!(debug_assertions))
    );
    restarted.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_failed_snapshot_keeps_serving_and_succeeds_later() {
    let mut cluster = TestCluster::new();
    let test = cluster.start_in_memory().await;
    test.commit_prompt("retry-flow", 1).await;
    cluster.faults.fail_puts_under("snapshot/");
    test.node
        .take_snapshot()
        .await
        .expect_err("snapshot uploads fail");
    test.commit_prompt("retry-flow", 1).await;
    assert_eq!(test.node.stop_reason(), None);
    cluster.faults.fail_puts_under("never-matches/");
    test.node.take_snapshot().await.expect("snapshot succeeds");
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.node.shutdown().await.expect("lease released");
}

async fn snapshot_object_keys(cluster: &TestCluster) -> Vec<String> {
    cluster
        .object_store
        .list("snapshot/", None, 1000)
        .await
        .expect("list snapshots")
        .objects
        .into_iter()
        .map(|object| object.key)
        .collect()
}

fn lineage_of(snapshot_key: &str) -> String {
    snapshot_key
        .split('/')
        .nth(2)
        .expect("snapshot keys name a lineage")
        .to_owned()
}

#[tokio::test(start_paused = true)]
async fn retention_reclaims_the_lineage_that_a_restore_replaced() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::ZERO;
    let retained_count = config.snapshots.retained_count;
    let first = cluster.start_with(&config).await.expect("node starts");
    for _ in 0..2 {
        first.commit_prompt("lineage-flow", 1).await;
        first.node.take_snapshot().await.expect("snapshot succeeds");
    }
    let replaced_lineage = lineage_of(&snapshot_manifest_keys(&cluster).await[0]);
    drop(first);

    let second = cluster
        .start_with(&config)
        .await
        .expect("node restores the snapshot");
    for _ in 0..=retained_count {
        second.commit_prompt("lineage-flow", 1).await;
        second
            .node
            .take_snapshot()
            .await
            .expect("snapshot succeeds");
    }
    for _ in 0..2 {
        second
            .node
            .take_snapshot()
            .await
            .expect("complete orphan sweep");
    }
    let manifest_keys = snapshot_manifest_keys(&cluster).await;
    assert_eq!(manifest_keys.len(), retained_count, "{manifest_keys:?}");
    let objects = snapshot_object_keys(&cluster).await;
    assert!(
        objects
            .iter()
            .all(|key| lineage_of(key) != replaced_lineage),
        "{objects:?}"
    );
    for key in &manifest_keys {
        let content = cluster
            .object_store
            .get(key)
            .await
            .expect("read manifest")
            .expect("manifest exists");
        let manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
        assert!(
            manifest
                .files
                .iter()
                .all(|file| objects.contains(&file.object_key))
        );
    }
    drop(second);

    let restarted = cluster
        .start_with(&config)
        .await
        .expect("node restores the newest snapshot");
    assert_eq!(
        restarted.committed_count("lineage-flow").await,
        3 + retained_count as u64
    );
    restarted.node.shutdown().await.expect("lease released");
}

/// Each restart uploads a new lineage; no process outlives the deletion delay after old manifests go.
#[tokio::test(start_paused = true)]
async fn retention_deletes_displaced_lineage_files_when_every_process_is_short_lived() {
    const DELETION_DELAY: Duration = Duration::from_secs(60 * 60);
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = DELETION_DELAY;
    let retained_count = config.snapshots.retained_count;
    let incarnations = retained_count + 4;
    for _ in 0..incarnations {
        let test = cluster.start_with(&config).await.expect("node starts");
        test.commit_prompt("short-lived-flow", 1).await;
        test.node.take_snapshot().await.expect("snapshot succeeds");
        drop(test);
        cluster
            .clock
            .shift(i64::try_from(2 * DELETION_DELAY.as_micros()).expect("delay fits i64"));
    }

    let manifest_keys = snapshot_manifest_keys(&cluster).await;
    assert!(manifest_keys.len() < incarnations, "{manifest_keys:?}");
    let live_lineages: Vec<String> = manifest_keys.iter().map(|key| lineage_of(key)).collect();
    let objects = snapshot_object_keys(&cluster).await;
    let displaced_objects: Vec<&String> = objects
        .iter()
        .filter(|key| !live_lineages.contains(&lineage_of(key)))
        .collect();
    assert!(
        displaced_objects.is_empty(),
        "files of deleted snapshots remain: {displaced_objects:?}"
    );
    for key in &manifest_keys {
        let content = cluster
            .object_store
            .get(key)
            .await
            .expect("read manifest")
            .expect("manifest exists");
        let manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
        for file in &manifest.files {
            assert!(
                objects.contains(&file.object_key),
                "{} is missing",
                file.object_key
            );
        }
    }
    let restarted = cluster
        .start_with(&config)
        .await
        .expect("node restores the newest snapshot");
    assert_eq!(
        restarted.committed_count("short-lived-flow").await,
        incarnations as u64
    );
    restarted.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn retention_keeps_rocksdb_files_that_a_kept_snapshot_shares() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::RocksDb {
        directory: directory.path().join("store"),
        options: RocksDbStoreOptions::default(),
    });
    config.snapshots.deletion_delay = Duration::ZERO;
    let snapshot_count = config.snapshots.retained_count + 3;
    let test = cluster.start_with(&config).await.expect("node starts");
    let mut files_by_manifest = Vec::new();
    for _ in 0..snapshot_count {
        test.commit_prompt("shared-file-flow", 1).await;
        let reference = test.node.take_snapshot().await.expect("snapshot succeeds");
        let content = cluster
            .object_store
            .get(&reference.manifest_key)
            .await
            .expect("read manifest")
            .expect("manifest exists");
        let manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
        let files: Vec<String> = manifest
            .files
            .into_iter()
            .map(|file| file.object_key)
            .collect();
        files_by_manifest.push((reference.manifest_key, files));
    }
    test.node.shutdown().await.expect("lease released");

    let kept_keys = snapshot_manifest_keys(&cluster).await;
    let objects = snapshot_object_keys(&cluster).await;
    let (kept, deleted): (Vec<_>, Vec<_>) = files_by_manifest
        .iter()
        .partition(|(key, _)| kept_keys.contains(key));
    assert!(!deleted.is_empty(), "{kept_keys:?}");
    let kept_files: Vec<&String> = kept.iter().flat_map(|(_, files)| files).collect();
    let deleted_files: Vec<&String> = deleted.iter().flat_map(|(_, files)| files).collect();
    assert!(
        deleted_files.iter().any(|file| kept_files.contains(file)),
        "a deleted snapshot shares files with a kept one"
    );
    for file in &kept_files {
        assert!(objects.contains(file), "{file} is missing");
    }
    for file in deleted_files
        .iter()
        .filter(|file| !kept_files.contains(file))
    {
        assert!(!objects.contains(file), "{file} remains");
    }
    let restore_config = cluster.config(LocalStoreConfig::RocksDb {
        directory: directory.path().join("restored-store"),
        options: RocksDbStoreOptions::default(),
    });
    let restored = cluster
        .start_with(&restore_config)
        .await
        .expect("snapshot restores into a fresh RocksDB store");
    assert_eq!(
        restored.committed_count("shared-file-flow").await,
        snapshot_count as u64
    );
    restored.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn a_snapshot_reads_each_stored_snapshot_manifest_at_most_once() {
    let mut cluster = TestCluster::new();
    let test = cluster.start_in_memory().await;
    for _ in 0..4 {
        test.commit_prompt("catalog-flow", 1).await;
        test.node.take_snapshot().await.expect("snapshot succeeds");
    }
    let manifest_reads = || {
        cluster
            .faults
            .count_operations(ObjectStoreOperation::Get, |key| key.contains("/manifest/"))
    };
    let reads_before = manifest_reads();
    test.commit_prompt("catalog-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    assert_eq!(manifest_reads(), reads_before);
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 5);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn retention_deletes_only_old_snapshot_files_without_a_manifest() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::from_secs(60 * 60);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("orphan-flow", 1).await;
    let first = test.node.take_snapshot().await.expect("first snapshot");
    let first_content = cluster
        .object_store
        .get(&first.manifest_key)
        .await
        .expect("read first manifest")
        .expect("first manifest exists");
    let first_manifest = SnapshotManifest::decode(first_content.bytes).expect("decode manifest");
    assert!(!first_manifest.files.is_empty());
    let lineage = lineage_of(&first.manifest_key);
    let old_orphan = format!("snapshot/node-a/{lineage}/files/old-orphan");
    let young_orphan = format!("snapshot/node-a/{lineage}/files/young-orphan");
    cluster
        .object_store
        .put(
            &old_orphan,
            Bytes::from_static(b"old"),
            WriteCondition::CreateOnly,
        )
        .await
        .expect("upload old orphan");
    test.node.take_snapshot().await.expect("mark old orphan");
    cluster.clock.shift(2 * 60 * 60 * 1_000_000);
    tokio::time::sleep(Duration::from_secs(4)).await;
    cluster
        .object_store
        .put(
            &young_orphan,
            Bytes::from_static(b"young"),
            WriteCondition::CreateOnly,
        )
        .await
        .expect("upload young orphan");
    test.commit_prompt("orphan-flow", 1).await;
    test.node.take_snapshot().await.expect("sweep old orphan");

    assert!(
        cluster
            .object_store
            .get(&old_orphan)
            .await
            .expect("read old orphan")
            .is_none()
    );
    assert!(
        cluster
            .object_store
            .get(&young_orphan)
            .await
            .expect("read young orphan")
            .is_some()
    );
    for file in &first_manifest.files {
        assert!(
            cluster
                .object_store
                .get(&file.object_key)
                .await
                .expect("read retained file")
                .is_some(),
            "{} remains referenced by the first manifest",
            file.object_key
        );
    }
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn retention_limits_snapshot_listing_pages_per_run() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::ZERO;
    let test = cluster.start_with(&config).await.expect("node starts");
    for index in 0..10_001 {
        let key = format!("snapshot/node-a/zzzz/files/orphan-{index:05}");
        cluster
            .object_store
            .put(&key, Bytes::new(), WriteCondition::CreateOnly)
            .await
            .expect("upload orphan");
    }
    let lists_before = cluster
        .object_store
        .call_count(ObjectStoreOperation::List, "snapshot/node-a/");
    test.commit_prompt("bounded-list-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let lists_after = cluster
        .object_store
        .call_count(ObjectStoreOperation::List, "snapshot/node-a/");
    assert_eq!(lists_after - lists_before, 10);
    let first_orphan = "snapshot/node-a/zzzz/files/orphan-00000";
    assert!(
        cluster
            .object_store
            .get(first_orphan)
            .await
            .expect("read orphan before scan completes")
            .is_some()
    );
    test.commit_prompt("bounded-list-flow", 1).await;
    test.node
        .take_snapshot()
        .await
        .expect("second snapshot marks orphans");
    assert!(
        cluster
            .object_store
            .get(first_orphan)
            .await
            .expect("read marked orphan")
            .is_some()
    );
    test.node.take_snapshot().await.expect("start fresh scan");
    test.node
        .take_snapshot()
        .await
        .expect("complete fresh sweep");
    assert!(
        cluster
            .object_store
            .get(first_orphan)
            .await
            .expect("read swept orphan")
            .is_none()
    );
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn retention_resumes_a_backlog_with_a_bounded_candidate_budget() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::ZERO;
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("bounded-candidates-flow", 1).await;
    let retained_snapshot = test.node.take_snapshot().await.expect("first snapshot");
    let retained_manifest = cluster
        .object_store
        .get(&retained_snapshot.manifest_key)
        .await
        .expect("read retained manifest")
        .expect("retained manifest exists");
    let retained_files = SnapshotManifest::decode(retained_manifest.bytes)
        .expect("decode retained manifest")
        .files;
    assert!(!retained_files.is_empty());

    for index in 0..65 {
        let key = format!("snapshot/node-a/backlog/files/orphan-{index:03}");
        cluster
            .object_store
            .put(&key, Bytes::new(), WriteCondition::CreateOnly)
            .await
            .expect("upload orphan");
    }
    test.node.take_snapshot().await.expect("mark backlog");
    let head_count_before = cluster
        .object_store
        .call_count(ObjectStoreOperation::Head, "snapshot/node-a/backlog/files/");
    assert_eq!(head_count_before, 0);

    test.node.take_snapshot().await.expect("sweep first page");
    let head_count_after_first_sweep = cluster
        .object_store
        .call_count(ObjectStoreOperation::Head, "snapshot/node-a/backlog/files/");
    assert_eq!(head_count_after_first_sweep - head_count_before, 64);
    assert!(
        cluster
            .object_store
            .get("snapshot/node-a/backlog/files/orphan-000")
            .await
            .expect("read first orphan")
            .is_none()
    );
    assert!(
        cluster
            .object_store
            .get("snapshot/node-a/backlog/files/orphan-064")
            .await
            .expect("read pending orphan")
            .is_some()
    );
    for file in &retained_files {
        assert!(
            cluster
                .object_store
                .get(&file.object_key)
                .await
                .expect("read referenced file")
                .is_some(),
            "{} remains referenced by the retained manifest",
            file.object_key
        );
    }

    test.node
        .take_snapshot()
        .await
        .expect("resume backlog sweep");
    let head_count_after_second_sweep = cluster
        .object_store
        .call_count(ObjectStoreOperation::Head, "snapshot/node-a/backlog/files/");
    assert_eq!(
        head_count_after_second_sweep - head_count_after_first_sweep,
        1
    );
    assert!(
        cluster
            .object_store
            .get("snapshot/node-a/backlog/files/orphan-064")
            .await
            .expect("read final orphan")
            .is_none()
    );
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_orphan_cleanup_reconsiders_a_file_after_the_delay() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::from_secs(3);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("idle-orphan-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let orphan_key = "snapshot/node-a/idle/files/orphan";
    cluster
        .object_store
        .put(orphan_key, Bytes::new(), WriteCondition::CreateOnly)
        .await
        .expect("upload orphan");
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(
        cluster
            .object_store
            .get(orphan_key)
            .await
            .expect("read marked orphan")
            .is_some()
    );
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(
        cluster
            .object_store
            .get(orphan_key)
            .await
            .expect("read swept orphan")
            .is_none()
    );
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_orphan_cleanup_finishes_paginated_scans() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::ZERO;
    let test = cluster.start_with(&config).await.expect("node starts");
    for index in 0..10_001 {
        let key = format!("snapshot/node-a/zzzz/files/idle-{index:05}");
        cluster
            .object_store
            .put(&key, Bytes::new(), WriteCondition::CreateOnly)
            .await
            .expect("upload orphan");
    }
    test.commit_prompt("idle-pagination-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let first_orphan = "snapshot/node-a/zzzz/files/idle-00000";
    assert!(
        cluster
            .object_store
            .get(first_orphan)
            .await
            .expect("read orphan")
            .is_some()
    );
    tokio::time::sleep(Duration::from_secs(5)).await;
    assert!(
        cluster
            .object_store
            .get(first_orphan)
            .await
            .expect("read swept orphan")
            .is_none()
    );
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_orphan_cleanup_stops_after_losing_the_lease() {
    let mut cluster = TestCluster::new();
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::from_secs(3);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("stopped-orphan-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let orphan_key = "snapshot/node-a/stopped/files/orphan";
    cluster
        .object_store
        .put(orphan_key, Bytes::new(), WriteCondition::CreateOnly)
        .await
        .expect("upload orphan");
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(
        cluster
            .object_store
            .get(orphan_key)
            .await
            .expect("read marked orphan")
            .is_some()
    );
    cluster.expire_lease_of("node-a").await;
    assert!(matches!(
        test.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert!(
        cluster
            .object_store
            .get(orphan_key)
            .await
            .expect("read stopped orphan")
            .is_some()
    );
    test.node.shutdown().await.expect("stopped node shuts down");

    let successor = cluster.start_with(&config).await.expect("successor starts");
    tokio::time::sleep(Duration::from_secs(8)).await;
    assert!(
        cluster
            .object_store
            .get(orphan_key)
            .await
            .expect("read successor sweep")
            .is_none()
    );
    successor.node.shutdown().await.expect("lease released");
}

const IDLE_LOG_DELETION_DELAY: Duration = Duration::from_secs(60 * 60);
/// The cleanup timer period: the deletion delay capped at one minute.
const IDLE_LOG_CLEANUP_INTERVAL: Duration = Duration::from_secs(60);

/// Returns a config whose schedule takes no snapshot while a test waits.
fn idle_log_cleanup_config(cluster: &TestCluster) -> EngineNodeConfig {
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = IDLE_LOG_DELETION_DELAY;
    config.snapshots.interval = Duration::from_secs(24 * 60 * 60);
    config.snapshots.retry_delay = Duration::from_secs(24 * 60 * 60);
    config.snapshots.log_threshold_bytes = u64::MAX;
    config
}

fn age_snapshots_past_the_idle_deletion_delay(cluster: &TestCluster) {
    cluster
        .clock
        .shift(i64::try_from(2 * IDLE_LOG_DELETION_DELAY.as_micros()).expect("delay fits i64"));
}

/// Lets two periodic cleanup runs pass, for asserting that nothing more is deleted.
async fn wait_for_two_idle_cleanup_runs() {
    tokio::time::sleep(2 * IDLE_LOG_CLEANUP_INTERVAL + Duration::from_secs(1)).await;
}

async fn keys_under(cluster: &TestCluster, prefix: &str) -> Vec<String> {
    cluster
        .object_store
        .list(prefix, None, 1000)
        .await
        .expect("list keys")
        .objects
        .into_iter()
        .map(|object| object.key)
        .collect()
}

/// Advances paused time one second at a time until the keys under `prefix` satisfy `is_done`.
async fn wait_for_keys_under(
    cluster: &TestCluster,
    prefix: &str,
    is_done: impl Fn(&[String]) -> bool,
) {
    for _ in 0..(5 * IDLE_LOG_CLEANUP_INTERVAL.as_secs()) {
        if is_done(&keys_under(cluster, prefix).await) {
            return;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let keys = keys_under(cluster, prefix).await;
    panic!("keys under {prefix} did not converge: {keys:?}");
}

async fn rewrite_partition_snapshots(
    cluster: &TestCluster,
    mut edit: impl FnMut(&mut Vec<dexzd_protocol::dexzd::v1::PartitionAssignment>),
) {
    dexzd_cluster_metadata::update_manifest(
        cluster.object_store.as_ref(),
        cluster.clock.as_ref(),
        |manifest| {
            edit(&mut manifest.partitions);
            Ok(dexzd_cluster_metadata::ManifestChange::Changed)
        },
    )
    .await
    .expect("rewrite partition snapshots");
}

fn seq_of_batch(key: &str) -> u64 {
    key.rsplit('/')
        .next()
        .expect("seq segment")
        .parse()
        .expect("numeric seq")
}

#[tokio::test(start_paused = true)]
async fn idle_node_deletes_log_batches_once_its_snapshot_is_old_enough() {
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("idle-log-flow", 3).await;
    let batches_before = log_batch_keys(&cluster).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    assert_eq!(log_batch_keys(&cluster).await, batches_before);

    age_snapshots_past_the_idle_deletion_delay(&cluster);

    let first_retained = batches_before.last().expect("batches exist").clone();
    let expected = vec![first_retained.clone()];
    wait_for_keys_under(&cluster, "log/", |keys| keys == expected.as_slice()).await;
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    let first_retained_seq = seq_of_batch(&first_retained);
    assert!(
        cluster
            .cluster_manifest()
            .await
            .partitions
            .iter()
            .flat_map(|partition| &partition.segments)
            .all(|segment| segment.start_seq == first_retained_seq)
    );
    test.node.shutdown().await.expect("lease released");

    let restarted = cluster.start_with(&config).await.expect("node restarts");
    assert_eq!(restarted.committed_count("idle-log-flow").await, 3);
    restarted.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_log_cleanup_never_passes_the_published_snapshot() {
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("unpublished-flow", 3).await;
    test.node.take_snapshot().await.expect("published snapshot");
    let published_batches = log_batch_keys(&cluster).await;
    test.commit_prompt("unpublished-flow", 2).await;
    cluster.faults.fail_puts_of_after("manifest", 0);
    test.node
        .take_snapshot()
        .await
        .expect_err("the manifest rejects the newer snapshot");
    cluster.faults.clear();
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 2);
    let batches_before_cleanup = log_batch_keys(&cluster).await;

    age_snapshots_past_the_idle_deletion_delay(&cluster);

    let first_retained = published_batches.last().expect("batches exist");
    let expected: Vec<String> = batches_before_cleanup
        .into_iter()
        .filter(|key| key >= first_retained)
        .collect();
    assert!(expected.len() > 1, "{expected:?}");
    wait_for_keys_under(&cluster, "log/", |keys| keys == expected.as_slice()).await;
    wait_for_two_idle_cleanup_runs().await;
    assert_eq!(log_batch_keys(&cluster).await, expected);
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 2);
    assert_eq!(test.node.stop_reason(), None);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_log_cleanup_bounds_deletion_by_every_published_snapshot() {
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("mixed-reference-flow", 3).await;
    let older = test.node.take_snapshot().await.expect("older snapshot");
    let older_batches = log_batch_keys(&cluster).await;
    test.commit_prompt("mixed-reference-flow", 2).await;
    test.node.take_snapshot().await.expect("newer snapshot");
    let batches_before_cleanup = log_batch_keys(&cluster).await;
    rewrite_partition_snapshots(&cluster, |partitions| {
        partitions.last_mut().expect("partitions exist").snapshot = Some(older.clone());
    })
    .await;

    age_snapshots_past_the_idle_deletion_delay(&cluster);

    let first_retained = older_batches.last().expect("batches exist");
    let expected: Vec<String> = batches_before_cleanup
        .into_iter()
        .filter(|key| key >= first_retained)
        .collect();
    assert!(expected.len() > 1, "{expected:?}");
    wait_for_keys_under(&cluster, "log/", |keys| keys == expected.as_slice()).await;
    wait_for_two_idle_cleanup_runs().await;
    assert_eq!(log_batch_keys(&cluster).await, expected);
    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 2);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_log_cleanup_skips_a_partition_without_a_snapshot() {
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("missing-reference-flow", 3).await;
    let reference = test.node.take_snapshot().await.expect("snapshot succeeds");
    let batches_before = log_batch_keys(&cluster).await;
    rewrite_partition_snapshots(&cluster, |partitions| {
        partitions.last_mut().expect("partitions exist").snapshot = None;
    })
    .await;

    age_snapshots_past_the_idle_deletion_delay(&cluster);
    wait_for_two_idle_cleanup_runs().await;

    assert_eq!(log_batch_keys(&cluster).await, batches_before);
    rewrite_partition_snapshots(&cluster, |partitions| {
        partitions.last_mut().expect("partitions exist").snapshot = Some(reference.clone());
    })
    .await;
    let expected = vec![batches_before.last().expect("batches exist").clone()];
    wait_for_keys_under(&cluster, "log/", |keys| keys == expected.as_slice()).await;
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn idle_log_cleanup_stops_after_losing_the_lease() {
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("stopped-log-flow", 3).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let batches_before = log_batch_keys(&cluster).await;
    cluster.expire_lease_of("node-a").await;
    assert!(matches!(
        test.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));

    age_snapshots_past_the_idle_deletion_delay(&cluster);
    wait_for_two_idle_cleanup_runs().await;

    assert_eq!(log_batch_keys(&cluster).await, batches_before);
    test.node.shutdown().await.expect("stopped node shuts down");
}

#[tokio::test(start_paused = true)]
async fn log_cleanup_issues_no_delete_after_losing_the_lease_between_batches() {
    const HELD_DELETE: Duration = Duration::from_secs(10 * 60);
    let mut cluster = TestCluster::new();
    let config = idle_log_cleanup_config(&cluster);
    let test = cluster.start_with(&config).await.expect("node starts");
    test.commit_prompt("held-delete-flow", 3).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    let live_batches = log_batch_keys(&cluster).await;
    let old_incarnation_prefix = "log/node-a/0000000000/";
    for seq in 1..=1500_u64 {
        cluster
            .object_store
            .put(
                &format!("{old_incarnation_prefix}{seq:020}"),
                Bytes::new(),
                WriteCondition::CreateOnly,
            )
            .await
            .expect("upload old incarnation batch");
    }
    // delete_many reports an empty key, so this holds the first delete batch.
    cluster.faults.delay_next_batch_delete(HELD_DELETE);

    age_snapshots_past_the_idle_deletion_delay(&cluster);
    cluster.faults.wait_until_delayed_operation_entered().await;
    cluster.expire_lease_of("node-a").await;
    assert!(matches!(
        test.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));
    tokio::time::sleep(HELD_DELETE).await;
    wait_for_two_idle_cleanup_runs().await;

    assert_eq!(
        keys_under(&cluster, old_incarnation_prefix).await.len(),
        500
    );
    assert_eq!(
        keys_under(&cluster, "log/node-a/0000000001/").await,
        live_batches
    );
    test.node.shutdown().await.expect("stopped node shuts down");
}

#[tokio::test(start_paused = true)]
async fn log_cleanup_bounds_each_run_and_idle_cleanup_finishes_the_rest() {
    let mut cluster = TestCluster::new();
    let mut config = idle_log_cleanup_config(&cluster);
    config.snapshots.deletion_delay = Duration::ZERO;
    let test = cluster.start_with(&config).await.expect("node starts");
    let old_incarnation_prefix = "log/node-a/0000000000/";
    for seq in 1..=10_500_u64 {
        cluster
            .object_store
            .put(
                &format!("{old_incarnation_prefix}{seq:020}"),
                Bytes::new(),
                WriteCondition::CreateOnly,
            )
            .await
            .expect("upload old incarnation batch");
    }
    test.commit_prompt("bounded-log-flow", 1).await;
    test.node.take_snapshot().await.expect("snapshot succeeds");
    assert_eq!(
        keys_under(&cluster, old_incarnation_prefix).await.len(),
        500
    );

    wait_for_keys_under(&cluster, old_incarnation_prefix, <[String]>::is_empty).await;

    assert_eq!(snapshot_manifest_keys(&cluster).await.len(), 1);
    test.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn successor_snapshot_survives_old_owners_in_flight_delete() {
    let mut cluster = TestCluster::new();
    let delayed_delete = Arc::new(DelayedSnapshotDelete::default());
    cluster.object_store = Arc::new(InMemoryObjectStore::with_injector_and_clock(
        delayed_delete.clone(),
        cluster.clock.clone(),
    ));
    let mut config = cluster.config(LocalStoreConfig::InMemory);
    config.snapshots.deletion_delay = Duration::ZERO;
    let first = cluster
        .start_with(&config)
        .await
        .expect("first owner starts");
    first.commit_prompt("in-flight-delete-flow", 1).await;
    let first_reference = first.node.take_snapshot().await.expect("first snapshot");
    let first_lineage = lineage_of(&first_reference.manifest_key);
    let orphan_key = format!("snapshot/node-a/{first_lineage}/files/orphan");
    cluster
        .object_store
        .put(&orphan_key, Bytes::new(), WriteCondition::CreateOnly)
        .await
        .expect("upload orphan");
    first.node.take_snapshot().await.expect("mark orphan");

    delayed_delete.is_armed.store(true, Ordering::SeqCst);
    tokio::time::advance(Duration::from_secs(2)).await;
    delayed_delete.entered.notified().await;
    tokio::task::yield_now().await;
    assert!(
        cluster
            .object_store
            .get(&orphan_key)
            .await
            .expect("read in-flight orphan")
            .is_some()
    );
    cluster.expire_lease_of("node-a").await;
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(matches!(
        first.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));

    let mut successor_config = cluster.config(LocalStoreConfig::InMemory);
    successor_config.snapshots.deletion_delay = Duration::from_secs(24 * 60 * 60);
    let successor = cluster
        .start_with(&successor_config)
        .await
        .expect("successor starts while delete is in flight");
    successor.commit_prompt("in-flight-delete-flow", 1).await;
    let successor_reference = successor
        .node
        .take_snapshot()
        .await
        .expect("successor snapshot");
    let successor_lineage = lineage_of(&successor_reference.manifest_key);
    assert_ne!(successor_lineage, first_lineage);
    let content = cluster
        .object_store
        .get(&successor_reference.manifest_key)
        .await
        .expect("read successor manifest")
        .expect("successor manifest exists");
    let successor_manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
    assert!(!successor_manifest.files.is_empty());
    assert!(
        successor_manifest
            .files
            .iter()
            .all(|file| lineage_of(&file.object_key) == successor_lineage)
    );
    assert!(
        cluster
            .object_store
            .get(&orphan_key)
            .await
            .expect("read old in-flight file after successor snapshot")
            .is_some()
    );

    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::task::yield_now().await;
    assert!(
        cluster
            .object_store
            .get(&orphan_key)
            .await
            .expect("read deleted old orphan")
            .is_none()
    );
    for file in &successor_manifest.files {
        assert!(
            cluster
                .object_store
                .get(&file.object_key)
                .await
                .expect("read successor snapshot file")
                .is_some(),
            "{} survives the old owner's delete",
            file.object_key
        );
    }
    first
        .node
        .shutdown()
        .await
        .expect("stopped node shuts down");
    successor.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn reused_local_store_starts_a_new_snapshot_lineage() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let mut cluster = TestCluster::new();
    let config = cluster.config(LocalStoreConfig::RocksDb {
        directory: directory.path().join("store"),
        options: RocksDbStoreOptions::default(),
    });
    let first = cluster
        .start_with(&config)
        .await
        .expect("first owner starts");
    first.commit_prompt("reused-store-flow", 1).await;
    let first_reference = first.node.take_snapshot().await.expect("first snapshot");
    first.node.shutdown().await.expect("first lease released");

    let successor = cluster
        .start_with(&config)
        .await
        .expect("successor reuses the local store");
    successor.commit_prompt("reused-store-flow", 1).await;
    let successor_reference = successor
        .node
        .take_snapshot()
        .await
        .expect("successor snapshot");
    let first_lineage = lineage_of(&first_reference.manifest_key);
    let successor_lineage = lineage_of(&successor_reference.manifest_key);
    assert_ne!(successor_lineage, first_lineage);
    let content = cluster
        .object_store
        .get(&successor_reference.manifest_key)
        .await
        .expect("read successor manifest")
        .expect("successor manifest exists");
    let manifest = SnapshotManifest::decode(content.bytes).expect("decode successor manifest");
    assert!(!manifest.files.is_empty());
    assert!(
        manifest
            .files
            .iter()
            .all(|file| lineage_of(&file.object_key) == successor_lineage)
    );
    successor.node.shutdown().await.expect("lease released");
}

#[tokio::test(start_paused = true)]
async fn reused_rocksdb_store_snapshot_survives_old_owners_in_flight_orphan_delete() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let original_store_directory = directory.path().join("original-store");
    let reused_store_directory = directory.path().join("reused-store");
    let mut cluster = TestCluster::new();
    let delayed_delete = Arc::new(DelayedSnapshotDelete::default());
    cluster.object_store = Arc::new(InMemoryObjectStore::with_injector_and_clock(
        delayed_delete.clone(),
        cluster.clock.clone(),
    ));
    let mut original_config = cluster.config(LocalStoreConfig::RocksDb {
        directory: original_store_directory.clone(),
        options: RocksDbStoreOptions::default(),
    });
    original_config.snapshots.deletion_delay = Duration::ZERO;

    let initial_owner = cluster
        .start_with(&original_config)
        .await
        .expect("initial owner starts");
    initial_owner.commit_prompt("reused-orphan-flow", 1).await;
    delayed_delete
        .should_fail_manifest_put
        .store(true, Ordering::SeqCst);
    initial_owner
        .node
        .take_snapshot()
        .await
        .expect_err("manifest upload fails after file uploads");
    assert!(snapshot_manifest_keys(&cluster).await.is_empty());
    let orphan_keys = snapshot_object_keys(&cluster).await;
    let first_orphan_key = orphan_keys
        .first()
        .expect("failed upload left orphan files");
    let previous_lineage = lineage_of(first_orphan_key);
    initial_owner
        .node
        .shutdown()
        .await
        .expect("initial lease released");

    // A closed-store copy lets both owners hold the same RocksDB state during the overlapping DELETE.
    std::fs::create_dir(&reused_store_directory).expect("create reused store directory");
    for entry in
        std::fs::read_dir(&original_store_directory).expect("read original store directory")
    {
        let entry = entry.expect("read original store entry");
        // The reserved snapshot checkpoints directory holds no RocksDB state.
        if entry.file_name() == "dexzd-snapshot-checkpoints" {
            continue;
        }
        let destination = reused_store_directory.join(entry.file_name());
        std::fs::copy(entry.path(), destination).expect("copy closed RocksDB file");
    }

    let former_owner = cluster
        .start_with(&original_config)
        .await
        .expect("former owner reopens the original store");
    delayed_delete.is_armed.store(true, Ordering::SeqCst);
    tokio::time::advance(Duration::from_secs(3)).await;
    delayed_delete.entered.notified().await;
    assert!(
        cluster
            .object_store
            .get(first_orphan_key)
            .await
            .expect("read in-flight orphan")
            .is_some()
    );
    cluster.expire_lease_of("node-a").await;
    tokio::time::advance(Duration::from_secs(2)).await;
    assert!(matches!(
        former_owner.node.wait_for_stop().await,
        NodeStopReason::LeaseLost { .. }
    ));

    let object_keys_before_successor = snapshot_object_keys(&cluster).await;
    let mut successor_config = cluster.config(LocalStoreConfig::RocksDb {
        directory: reused_store_directory,
        options: RocksDbStoreOptions::default(),
    });
    successor_config.snapshots.deletion_delay = Duration::from_secs(24 * 60 * 60);
    let successor = cluster
        .start_with(&successor_config)
        .await
        .expect("successor reopens the existing RocksDB store");
    assert_eq!(successor.committed_count("reused-orphan-flow").await, 1);
    let successor_reference = successor
        .node
        .take_snapshot()
        .await
        .expect("successor snapshot");
    let successor_lineage = lineage_of(&successor_reference.manifest_key);
    assert_ne!(successor_lineage, previous_lineage);
    let newly_written_keys: Vec<String> = snapshot_object_keys(&cluster)
        .await
        .into_iter()
        .filter(|key| !object_keys_before_successor.contains(key))
        .collect();
    assert!(!newly_written_keys.is_empty());
    assert!(
        newly_written_keys
            .iter()
            .all(|key| lineage_of(key) == successor_lineage)
    );
    let content = cluster
        .object_store
        .get(&successor_reference.manifest_key)
        .await
        .expect("read successor manifest")
        .expect("successor manifest exists");
    let successor_manifest = SnapshotManifest::decode(content.bytes).expect("decode manifest");
    assert!(!successor_manifest.files.is_empty());
    assert!(
        successor_manifest
            .files
            .iter()
            .all(|file| lineage_of(&file.object_key) == successor_lineage)
    );

    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::task::yield_now().await;
    for key in &orphan_keys {
        assert!(
            cluster
                .object_store
                .get(key)
                .await
                .expect("read deleted orphan")
                .is_none(),
            "{key} was deleted"
        );
    }
    for file in &successor_manifest.files {
        assert!(
            cluster
                .object_store
                .get(&file.object_key)
                .await
                .expect("read successor file")
                .is_some(),
            "{} survives the old owner's delete",
            file.object_key
        );
    }
    former_owner
        .node
        .shutdown()
        .await
        .expect("stopped node shuts down");
    successor.node.shutdown().await.expect("lease released");

    let restore_config = cluster.config(LocalStoreConfig::RocksDb {
        directory: directory.path().join("restored-store"),
        options: RocksDbStoreOptions::default(),
    });
    let restored = cluster
        .start_with(&restore_config)
        .await
        .expect("snapshot restores into a fresh RocksDB store");
    assert_eq!(restored.committed_count("reused-orphan-flow").await, 1);
    restored.node.shutdown().await.expect("lease released");
}
