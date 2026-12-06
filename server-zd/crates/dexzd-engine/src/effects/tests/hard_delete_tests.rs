// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use dexzd_keyspace::row_keys::{
    HARD_DELETE_PENDING_OBJECT, hard_delete_current_key, run_named_key,
};
use dexzd_keyspace::{ColumnFamily, IndexKind, RunId, RunTable, run_table_prefix};
use dexzd_object_store::{FaultAction, ObjectStore, ObjectStoreOperation};
use dexzd_protocol::dex::{
    AttributeWrite, InvokeWaitForMethodResponse, SetAttributesRequest, StepOptions, Value,
};
use dexzd_protocol::dexzd::v1::{
    AttributesSetCommand, FlowCommand, HardDeleteObjectRecord, PendingHardDeleteUpload,
    StepAttemptFailureKind, flow_command, step_method_completed_command,
};
use dexzd_storage::LocalReadView;
use prost::Message;

use super::{
    DurableState, EffectHarness, MemoryState, SwitchableFault, error_reply, is_attempt_failed,
    is_error_reply, is_method_completed, ok_reply, settings, start_request, string_value,
};
use crate::effects::state_reads::{RunLocation, decode_row, read_step_execution};
use crate::effects::{
    EffectError, EffectsConfig, HardDeleteUploadLedger, MethodRequest, NodeMetaUploadLedger,
    decode_hard_delete_value, hard_delete_placeholder_value,
};
use crate::flow_coordination::CommitUrgency;

fn hard_delete_write(key: &str, value: Value) -> AttributeWrite {
    AttributeWrite {
        key: key.to_owned(),
        value: Some(value),
        is_hard_delete_on_null: true,
        ..AttributeWrite::default()
    }
}

/// Sets a hard-delete Attribute through the client path: upload, then commit.
pub(super) async fn set_hard_delete_attribute(
    harness: &EffectHarness,
    flow_id: &str,
    run_id: RunId,
    key: &str,
    text: &str,
) -> String {
    let mut writes = vec![hard_delete_write(key, string_value(text))];
    let flow = EffectHarness::flow(flow_id);
    let uploads = harness
        .hard_delete_objects
        .upload_attribute_writes(
            harness.hard_delete_objects.owner_of(&flow, run_id),
            &mut writes,
        )
        .await
        .expect("upload succeeds");
    let object_id = uploads.references[0].object_id.clone();
    let command = FlowCommand {
        flow_id: flow_id.to_owned(),
        run_id: run_id.as_bytes().to_vec(),
        command: Some(flow_command::Command::AttributesSet(AttributesSetCommand {
            request: Some(SetAttributesRequest {
                flow_id: flow_id.to_owned(),
                attributes: writes,
                request_id: uuid::Uuid::now_v7().to_string(),
                ..SetAttributesRequest::default()
            }),
            hard_delete_objects: uploads.references.clone(),
            request_fingerprint: vec![1],
        })),
        ..FlowCommand::default()
    };
    let reply = harness
        .flow_effect_operations
        .commit(&flow, command, CommitUrgency::Prompt)
        .expect("set commits");
    assert!(!is_error_reply(&reply), "set failed: {reply:?}");
    harness
        .hard_delete_objects
        .finish_uploads(uploads, true)
        .await
        .expect("finish succeeds");
    object_id
}

fn pending_upload_count(harness: &EffectHarness) -> usize {
    harness
        .durable
        .local_store
        .node_meta()
        .expect("read node meta")
        .expect("node meta exists")
        .pending_hard_delete_uploads
        .len()
}

async fn object_value(
    harness: &EffectHarness,
    flow_id: &str,
    run_id: RunId,
    object_id: &str,
) -> Option<Value> {
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow(flow_id), run_id);
    let key = owner.object_key(object_id);
    harness
        .durable
        .objects
        .get(&key)
        .await
        .expect("object read succeeds")
        .map(|content| decode_hard_delete_value(&key, &content.bytes).expect("decodes"))
}

#[tokio::test(start_paused = true)]
async fn result_hard_delete_writes_are_uploaded_before_the_command_and_reach_the_next_attempt() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    let run_id = harness.start_flow(start_request("order-1"), settings());
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    let execute = harness.dispatcher.next_dispatch().await;

    let completed = harness
        .flow_effect_operations
        .commands_matching(is_method_completed);
    let Some(flow_command::Command::StepMethodCompleted(command)) = &completed[0].command.command
    else {
        panic!("expected a completion");
    };
    let Some(step_method_completed_command::Response::WaitFor(response)) = &command.response else {
        panic!("expected a WaitFor response");
    };
    assert_eq!(
        response.upsert_attributes[0].value,
        Some(hard_delete_placeholder_value()),
        "the value never enters the log"
    );
    let reference = &command.hard_delete_objects[0];
    assert_eq!(reference.write_index, 0);
    assert!(reference.is_string_value);
    assert_eq!(
        object_value(&harness, "order-1", run_id, &reference.object_id).await,
        Some(string_value("card-4242"))
    );
    assert_eq!(pending_upload_count(&harness), 0);

    let MethodRequest::Execute(request) = execute.method_request() else {
        panic!("expected an Execute request");
    };
    let secret = request
        .attributes
        .iter()
        .find(|attribute| attribute.key == "secret")
        .expect("the hard-delete Attribute is hydrated");
    assert_eq!(secret.value, Some(string_value("card-4242")));
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn rejected_results_delete_their_uploaded_objects() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    let run_id = harness.start_flow(start_request("order-1"), settings());
    harness
        .flow_effect_operations
        .add_override(Box::new(|command, _| {
            command
                .command
                .as_ref()
                .is_some_and(is_method_completed)
                .then(|| error_reply("stale attempt"))
        }));
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    harness.settle().await;
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let listing = harness
        .durable
        .objects
        .list(&owner.object_key_prefix(), None, 1000)
        .await
        .expect("list succeeds");
    assert!(listing.objects.is_empty());
    assert_eq!(pending_upload_count(&harness), 0);
    harness.shutdown().await;
}

/// Returns the keys of every hard-delete object of the run.
async fn run_object_keys(harness: &EffectHarness, flow_id: &str, run_id: RunId) -> Vec<String> {
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow(flow_id), run_id);
    harness
        .durable
        .objects
        .list(&owner.object_key_prefix(), None, 1000)
        .await
        .expect("list succeeds")
        .objects
        .into_iter()
        .map(|object| object.key)
        .collect()
}

/// Gives the Step's running invocation another task ID, as a newer start of the attempt would.
fn replace_running_task_id(state: &mut MemoryState, run: RunLocation, step_execution_id: &str) {
    let mut step = read_step_execution(&*state, run, step_execution_id)
        .expect("state reads succeed")
        .expect("the Step execution exists");
    step.invocation.as_mut().expect("the Step runs").task_id = vec![0xFF; 16];
    let key = run_named_key(
        run.flow_hash,
        run.run_id,
        RunTable::StepExecution,
        step_execution_id,
    );
    state.put_message(ColumnFamily::Flow, key, &step);
}

fn completed_hard_delete_object_ids(recorded: &super::RecordedCommand) -> Vec<String> {
    let Some(flow_command::Command::StepMethodCompleted(command)) = &recorded.command.command
    else {
        panic!("expected a completion");
    };
    command
        .hard_delete_objects
        .iter()
        .map(|object| object.object_id.clone())
        .collect()
}

/// Completes order-1's WaitFor with a hard-delete Attribute. The completion makes the next
/// `failing_reads` state reads fail.
async fn complete_with_hard_delete(
    harness: &EffectHarness,
    is_stale: bool,
    failing_reads: usize,
) -> RunId {
    harness.rebuild_all_partitions().await;
    let run_id = harness.start_flow(start_request("order-1"), settings());
    let run = harness.run_location("order-1", run_id);
    let reader_failures = Arc::clone(&harness.flow_effect_operations.flow_state_reader_failures);
    harness
        .flow_effect_operations
        .add_override(Box::new(move |command, state| {
            if command.command.as_ref().is_some_and(is_method_completed) {
                if is_stale {
                    // The real apply then finds the attempt held by another task ID.
                    replace_running_task_id(state, run, "ChargeStep-1");
                }
                reader_failures.store(failing_reads, Ordering::SeqCst);
            }
            None
        }));
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    harness.settle().await;
    run_id
}

/// Apply ignores a stale result with an OK reply; its uploaded objects are deleted at once.
#[tokio::test(start_paused = true)]
async fn ignored_stale_results_delete_their_uploaded_objects() {
    let harness = EffectHarness::new();
    let run_id = complete_with_hard_delete(&harness, true, 0).await;

    let completed = harness
        .flow_effect_operations
        .commands_matching(is_method_completed);
    assert_eq!(completed.len(), 1);
    assert!(
        !is_error_reply(&completed[0].reply),
        "apply ignores the stale result with an OK reply"
    );
    assert_eq!(completed_hard_delete_object_ids(&completed[0]).len(), 1);
    assert_eq!(
        harness
            .step_execution("order-1", run_id, "ChargeStep-1")
            .invocation
            .expect("the attempt still runs")
            .task_id,
        vec![0xFF; 16],
        "the result changed nothing"
    );
    assert!(
        run_object_keys(&harness, "order-1", run_id)
            .await
            .is_empty(),
        "the ignored result's object is deleted"
    );
    assert_eq!(pending_upload_count(&harness), 0);
    harness.shutdown().await;
}

/// Cleanup of a committed result retries a failed state read in-process.
async fn assert_cleanup_retries_failed_reads(is_stale: bool) {
    let harness = EffectHarness::new();
    let run_id = complete_with_hard_delete(&harness, is_stale, usize::MAX).await;
    assert_eq!(run_object_keys(&harness, "order-1", run_id).await.len(), 1);
    assert_eq!(
        pending_upload_count(&harness),
        1,
        "the ledger keeps the upload"
    );

    harness
        .flow_effect_operations
        .flow_state_reader_failures
        .store(0, Ordering::SeqCst);
    tokio::time::advance(harness.effect_context().config.retry_initial_backoff).await;
    harness.settle().await;
    let remaining = usize::from(!is_stale);
    assert_eq!(
        run_object_keys(&harness, "order-1", run_id).await.len(),
        remaining
    );
    assert_eq!(pending_upload_count(&harness), 0);
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_stale_result_whose_cleanup_read_fails_deletes_its_object_once_reads_recover() {
    assert_cleanup_retries_failed_reads(true).await;
}

#[tokio::test(start_paused = true)]
async fn an_applied_result_whose_cleanup_read_fails_keeps_its_object_once_reads_recover() {
    assert_cleanup_retries_failed_reads(false).await;
}

/// Cleanup that fails until shutdown leaves the ledger, so a restart deletes the orphan.
#[tokio::test(start_paused = true)]
async fn a_stale_result_whose_cleanup_reads_fail_until_shutdown_is_cleaned_after_a_restart() {
    let first = EffectHarness::new();
    let run_id = complete_with_hard_delete(&first, true, usize::MAX).await;
    assert_eq!(pending_upload_count(&first), 1);
    let durable = first.durable.clone();
    first.shutdown().await;

    let second = EffectHarness::with_config(durable, EffectsConfig::default());
    assert_eq!(run_object_keys(&second, "order-1", run_id).await.len(), 1);
    second.rebuild_all_partitions().await;
    assert!(run_object_keys(&second, "order-1", run_id).await.is_empty());
    assert_eq!(pending_upload_count(&second), 0);
    second.shutdown().await;
}

/// Yields until `is_done` holds, for at most ten real seconds, while blocking reads run.
async fn yield_until(is_done: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !is_done() {
        assert!(
            std::time::Instant::now() < deadline,
            "the condition never held"
        );
        tokio::task::yield_now().await;
    }
}

/// Shutdown stops a cleanup retry blocked in a batch delete; the kept ledger recovers it.
#[tokio::test(start_paused = true)]
async fn shutdown_stops_a_cleanup_retry_blocked_in_object_deletion() {
    let delete_delay = Duration::from_secs(3600);
    let (durable, fault) = SwitchableFault::install_actions(
        "",
        vec![(
            ObjectStoreOperation::Delete,
            FaultAction::Delay(delete_delay),
        )],
    );
    let first = EffectHarness::with_config(durable, EffectsConfig::default());
    let run_id = complete_with_hard_delete(&first, true, usize::MAX).await;
    let reader_failures = Arc::clone(&first.flow_effect_operations.flow_state_reader_failures);
    yield_until(|| reader_failures.load(Ordering::SeqCst) < usize::MAX).await;
    fault.set_enabled(true);
    reader_failures.store(0, Ordering::SeqCst);
    let objects = Arc::clone(&first.durable.objects);
    let deletes_before = objects.call_count(ObjectStoreOperation::Delete, "");
    tokio::time::advance(first.effect_context().config.retry_initial_backoff).await;
    yield_until(|| objects.call_count(ObjectStoreOperation::Delete, "") == deletes_before + 1)
        .await;
    assert_eq!(run_object_keys(&first, "order-1", run_id).await.len(), 1);
    assert_eq!(
        pending_upload_count(&first),
        1,
        "the retry waits in its delete"
    );
    let durable = first.durable.clone();
    let shutdown_started = tokio::time::Instant::now();
    first.shutdown().await;
    assert!(
        shutdown_started.elapsed() < delete_delay,
        "shutdown does not wait for the pending delete"
    );

    fault.set_enabled(false);
    let second = EffectHarness::with_config(durable, EffectsConfig::default());
    assert_eq!(
        pending_upload_count(&second),
        1,
        "the ledger kept the batch"
    );
    second.rebuild_all_partitions().await;
    assert!(run_object_keys(&second, "order-1", run_id).await.is_empty());
    assert_eq!(pending_upload_count(&second), 0);
    second.shutdown().await;
}

/// A result proposed again after an unknown commit is ignored, yet its first commit keeps the
/// uploaded object.
#[tokio::test(start_paused = true)]
async fn a_result_retried_after_its_commit_keeps_its_uploaded_object() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    let run_id = harness.start_flow(start_request("order-1"), settings());
    harness
        .flow_effect_operations
        .unavailable_results_after_commit
        .store(1, Ordering::SeqCst);
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    let execute = harness.dispatcher.next_dispatch().await;
    // The proposal retries one backoff after its unavailable reply.
    tokio::time::advance(harness.effect_context().config.retry_initial_backoff).await;
    harness.settle().await;

    let completed = harness
        .flow_effect_operations
        .commands_matching(is_method_completed);
    assert_eq!(completed.len(), 2, "the result is proposed again");
    assert!(
        completed
            .iter()
            .all(|recorded| !is_error_reply(&recorded.reply))
    );
    let object_ids = completed_hard_delete_object_ids(&completed[0]);
    assert_eq!(completed_hard_delete_object_ids(&completed[1]), object_ids);
    assert_eq!(
        object_value(&harness, "order-1", run_id, &object_ids[0]).await,
        Some(string_value("card-4242")),
        "the committed Attribute still references the object"
    );
    assert_eq!(pending_upload_count(&harness), 0);
    let MethodRequest::Execute(request) = execute.method_request() else {
        panic!("expected an Execute request");
    };
    let secret = request
        .attributes
        .iter()
        .find(|attribute| attribute.key == "secret")
        .expect("the hard-delete Attribute is hydrated");
    assert_eq!(secret.value, Some(string_value("card-4242")));
    harness.shutdown().await;
}

/// Apply fails a result over the run state limit with an OK reply; its uploads are deleted.
#[tokio::test(start_paused = true)]
async fn a_result_failed_by_the_run_state_limit_deletes_its_uploaded_objects() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    let mut limited = settings();
    limited.max_run_state_bytes = 4096;
    let run_id = harness.start_flow(start_request("order-1"), limited);
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![
            hard_delete_write("secret", string_value("card-4242")),
            AttributeWrite {
                key: "notes".to_owned(),
                value: Some(string_value(&"x".repeat(8192))),
                ..AttributeWrite::default()
            },
        ],
        ..InvokeWaitForMethodResponse::default()
    });
    harness.settle().await;

    let completed = harness
        .flow_effect_operations
        .commands_matching(is_method_completed);
    assert_eq!(completed.len(), 1);
    assert!(!is_error_reply(&completed[0].reply));
    assert_eq!(completed_hard_delete_object_ids(&completed[0]).len(), 1);
    let run = harness.run_location("order-1", run_id);
    let current_key = hard_delete_current_key(run.flow_hash, run.run_id, "secret");
    assert!(
        !harness
            .flow_effect_operations
            .snapshot()
            .rows
            .contains_key(&(ColumnFamily::Flow, current_key)),
        "apply recorded a failure instead of the result"
    );
    assert!(
        run_object_keys(&harness, "order-1", run_id)
            .await
            .is_empty(),
        "the failed result's object is deleted"
    );
    assert_eq!(pending_upload_count(&harness), 0);
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn overwritten_hard_delete_objects_are_deleted_then_acknowledged() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    harness
        .flow_effect_operations
        .add_override(Box::new(|command, state| {
            let Some(flow_command::Command::HardDeleteObjectsDeleted(deleted)) = &command.command
            else {
                return None;
            };
            // Simulates apply: drop the pending rows and their index entries.
            state
                .rows
                .retain(|(column_family, key), value| match column_family {
                    ColumnFamily::Flow => HardDeleteObjectRecord::decode(value.as_slice())
                        .ok()
                        .and_then(|record| record.object)
                        .is_none_or(|object| {
                            !deleted.object_ids.contains(&object.object_id)
                                || !key.ends_with(object.object_id.as_bytes())
                        }),
                    ColumnFamily::PartitionIndex => {
                        key.get(2) != Some(&(IndexKind::HardDeletePending as u8))
                    }
                    _ => true,
                });
            Some(ok_reply())
        }));
    let run_id = harness.start_flow(start_request("order-1"), settings());
    let first = set_hard_delete_attribute(&harness, "order-1", run_id, "secret", "v1").await;
    let second = set_hard_delete_attribute(&harness, "order-1", run_id, "secret", "v2").await;
    harness.settle().await;

    assert_eq!(
        object_value(&harness, "order-1", run_id, &first).await,
        None
    );
    assert_eq!(
        object_value(&harness, "order-1", run_id, &second).await,
        Some(string_value("v2"))
    );
    let deleted = harness.flow_effect_operations.commands_matching(|command| {
        matches!(command, flow_command::Command::HardDeleteObjectsDeleted(_))
    });
    let Some(flow_command::Command::HardDeleteObjectsDeleted(command)) =
        &deleted[0].command.command
    else {
        panic!("expected HardDeleteObjectsDeleted");
    };
    assert_eq!(command.object_ids, vec![first]);
    let run = harness.run_location("order-1", run_id);
    let mut pending_prefix =
        run_table_prefix(run.flow_hash, run.run_id, RunTable::HardDeleteObject);
    pending_prefix.push(HARD_DELETE_PENDING_OBJECT);
    assert!(
        harness
            .flow_effect_operations
            .snapshot()
            .rows
            .keys()
            .all(|(_, key)| !key.starts_with(&pending_prefix))
    );
    let current_key = hard_delete_current_key(run.flow_hash, run.run_id, "secret");
    let current: HardDeleteObjectRecord = decode_row(
        "HardDeleteObject",
        &current_key,
        harness
            .flow_effect_operations
            .snapshot()
            .rows
            .get(&(ColumnFamily::Flow, current_key.clone()))
            .expect("current object row"),
    )
    .expect("decodes");
    assert_eq!(current.object.expect("object").object_id, second);
    harness.shutdown().await;
}

/// Fails the first `remaining` hard-delete object writes before they take effect.
struct FailHardDeletePuts {
    remaining: std::sync::atomic::AtomicUsize,
}

impl dexzd_object_store::FaultInjector for FailHardDeletePuts {
    fn action(
        &self,
        operation: dexzd_object_store::ObjectStoreOperation,
        key: &str,
    ) -> dexzd_object_store::FaultAction {
        let is_hard_delete_put = operation == dexzd_object_store::ObjectStoreOperation::Put
            && key.starts_with("hard-delete/");
        if is_hard_delete_put
            && self
                .remaining
                .fetch_update(
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                    |remaining| remaining.checked_sub(1),
                )
                .is_ok()
        {
            return dexzd_object_store::FaultAction::FailBeforeEffect;
        }
        dexzd_object_store::FaultAction::Proceed
    }
}

#[tokio::test(start_paused = true)]
async fn transient_upload_failures_are_retried_and_the_result_still_commits() {
    let mut durable = super::DurableState::new();
    durable.objects = std::sync::Arc::new(dexzd_object_store::InMemoryObjectStore::with_injector(
        std::sync::Arc::new(FailHardDeletePuts {
            remaining: std::sync::atomic::AtomicUsize::new(2),
        }),
    ));
    let harness = EffectHarness::with_config(durable, crate::effects::EffectsConfig::default());
    harness.rebuild_all_partitions().await;
    let run_id = harness.start_flow(start_request("order-1"), settings());
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    let execute = harness.dispatcher.next_dispatch().await;
    assert!(matches!(
        execute.method_request(),
        MethodRequest::Execute(_)
    ));
    let completed = harness
        .flow_effect_operations
        .commands_matching(is_method_completed);
    assert_eq!(completed.len(), 1);
    let Some(flow_command::Command::StepMethodCompleted(command)) = &completed[0].command.command
    else {
        panic!("expected a completion");
    };
    assert_eq!(
        object_value(
            &harness,
            "order-1",
            run_id,
            &command.hard_delete_objects[0].object_id
        )
        .await,
        Some(string_value("card-4242"))
    );
    // A failed put may have written, so each failed attempt's record waits for recovery.
    assert_eq!(pending_upload_count(&harness), 2);
    let durable = harness.durable.clone();
    harness.shutdown().await;
    let restarted = EffectHarness::with_config(durable, crate::effects::EffectsConfig::default());
    restarted.rebuild_all_partitions().await;
    assert_eq!(pending_upload_count(&restarted), 0);
    restarted.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn server_errors_before_dispatch_fail_the_attempt_so_it_retries() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    harness
        .flow_effect_operations
        .busy_lock_keys
        .lock()
        .expect("lock")
        .insert("secret".to_owned());
    let mut request = start_request("order-1");
    request.step_options = Some(dexzd_protocol::dex::StepOptions {
        wait_for_lock_attribute_keys: vec!["secret".to_owned()],
        ..dexzd_protocol::dex::StepOptions::default()
    });
    let run_id = harness.start_flow(request, settings());
    let object_id = set_hard_delete_attribute(&harness, "order-1", run_id, "secret", "v1").await;
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    harness
        .durable
        .objects
        .put(
            &owner.object_key(&object_id),
            bytes::Bytes::from_static(&[0xff, 0xff, 0xff]),
            dexzd_object_store::WriteCondition::Unconditional,
        )
        .await
        .expect("corrupt the object");
    harness
        .flow_effect_operations
        .busy_lock_keys
        .lock()
        .expect("lock")
        .clear();
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    harness.settle().await;
    let failures = harness
        .flow_effect_operations
        .commands_matching(super::is_attempt_failed);
    let Some(flow_command::Command::StepAttemptFailed(failure)) = &failures[0].command.command
    else {
        panic!("expected a failure");
    };
    assert_eq!(
        failure.kind,
        dexzd_protocol::dexzd::v1::StepAttemptFailureKind::DispatchError as i32
    );
    assert!(failure.server_detail.contains("server error"));
    assert!(!failure.is_non_retryable);
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_stalled_hard_delete_read_times_out_the_method_before_dispatch() {
    let (durable, object_fault) = super::SwitchableFault::install(
        vec![dexzd_object_store::ObjectStoreOperation::Get],
        dexzd_object_store::FaultAction::Delay(std::time::Duration::from_secs(24 * 3600)),
    );
    let harness = EffectHarness::with_config(durable, crate::effects::EffectsConfig::default());
    harness.rebuild_all_partitions().await;
    harness
        .flow_effect_operations
        .busy_lock_keys
        .lock()
        .expect("lock")
        .insert("secret".to_owned());
    let mut request = start_request("order-1");
    request.step_options = Some(dexzd_protocol::dex::StepOptions {
        wait_for_lock_attribute_keys: vec!["secret".to_owned()],
        wait_for_timeout_seconds: 30,
        ..dexzd_protocol::dex::StepOptions::default()
    });
    let run_id = harness.start_flow(request, settings());
    set_hard_delete_attribute(&harness, "order-1", run_id, "secret", "v1").await;
    object_fault.set_enabled(true);
    harness
        .flow_effect_operations
        .busy_lock_keys
        .lock()
        .expect("lock")
        .clear();
    // The parked start retries after one second; its hard-delete read then hangs.
    tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
    harness.settle().await;
    assert!(
        harness
            .flow_effect_operations
            .commands_matching(super::is_attempt_failed)
            .is_empty()
    );

    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
    harness.settle().await;
    let failures = harness
        .flow_effect_operations
        .commands_matching(super::is_attempt_failed);
    let Some(flow_command::Command::StepAttemptFailed(failure)) = &failures[0].command.command
    else {
        panic!("expected a failure");
    };
    assert_eq!(
        failure.kind,
        dexzd_protocol::dexzd::v1::StepAttemptFailureKind::MethodTimeout as i32
    );
    assert_eq!(
        harness
            .dispatcher
            .dispatch_count
            .load(std::sync::atomic::Ordering::SeqCst),
        0,
        "the Worker never received the attempt"
    );
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_result_whose_uploads_end_after_the_method_deadline_fails_and_deletes_them() {
    let (durable, object_fault) = super::SwitchableFault::install(
        vec![dexzd_object_store::ObjectStoreOperation::Put],
        dexzd_object_store::FaultAction::Delay(std::time::Duration::from_secs(10)),
    );
    let harness = EffectHarness::with_config(durable, crate::effects::EffectsConfig::default());
    harness.rebuild_all_partitions().await;
    let mut request = start_request("order-1");
    request.step_options = Some(dexzd_protocol::dex::StepOptions {
        wait_for_timeout_seconds: 5,
        heartbeat_timeout_seconds: 600,
        ..dexzd_protocol::dex::StepOptions::default()
    });
    let run_id = harness.start_flow(request, settings());
    let wait_for = harness.dispatcher.next_dispatch().await;
    object_fault.set_enabled(true);

    // The result arrives in time, but its hard-delete upload ends after the deadline.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    harness.settle().await;
    assert!(
        harness
            .flow_effect_operations
            .commands_matching(is_method_completed)
            .is_empty()
    );
    let failures = harness
        .flow_effect_operations
        .commands_matching(super::is_attempt_failed);
    let Some(flow_command::Command::StepAttemptFailed(failure)) = &failures[0].command.command
    else {
        panic!("expected a failure");
    };
    assert_eq!(failure.attempt, 1);
    assert_eq!(
        failure.kind,
        dexzd_protocol::dexzd::v1::StepAttemptFailureKind::MethodTimeout as i32
    );
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let listing = harness
        .durable
        .objects
        .list(&owner.object_key_prefix(), None, 1000)
        .await
        .expect("list succeeds");
    assert!(listing.objects.is_empty(), "the late upload is deleted");
    assert_eq!(pending_upload_count(&harness), 0);
    harness.shutdown().await;
}

/// Returns the failure kinds proposed for `attempt`.
fn attempt_failure_kinds(harness: &EffectHarness, attempt: u32) -> Vec<i32> {
    harness
        .flow_effect_operations
        .commands_matching(is_attempt_failed)
        .into_iter()
        .filter_map(|recorded| match recorded.command.command {
            Some(flow_command::Command::StepAttemptFailed(failure))
                if failure.attempt == attempt =>
            {
                Some(failure.kind)
            }
            _ => None,
        })
        .collect()
}

#[tokio::test(start_paused = true)]
async fn a_late_upload_whose_deletion_fails_proposes_only_the_method_timeout() {
    let (durable, object_fault) = SwitchableFault::install_actions(
        "",
        vec![
            (
                ObjectStoreOperation::Put,
                FaultAction::Delay(Duration::from_secs(10)),
            ),
            (ObjectStoreOperation::Delete, FaultAction::FailBeforeEffect),
        ],
    );
    let harness = EffectHarness::with_config(durable, EffectsConfig::default());
    harness.rebuild_all_partitions().await;
    let mut request = start_request("order-1");
    request.step_options = Some(StepOptions {
        wait_for_timeout_seconds: 5,
        heartbeat_timeout_seconds: 600,
        ..StepOptions::default()
    });
    let run_id = harness.start_flow(request, settings());
    let wait_for = harness.dispatcher.next_dispatch().await;
    object_fault.set_enabled(true);

    tokio::time::sleep(Duration::from_secs(1)).await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    tokio::time::sleep(Duration::from_secs(10)).await;
    harness.settle().await;
    assert_eq!(
        attempt_failure_kinds(&harness, 1),
        vec![StepAttemptFailureKind::MethodTimeout as i32],
        "a failed deletion must not propose a second failure for the attempt"
    );
    // The ledger keeps the upload, so recovery deletes the object after a restart.
    assert_eq!(pending_upload_count(&harness), 1);
    let owner = harness
        .hard_delete_objects
        .owner_of(&EffectHarness::flow("order-1"), run_id);
    let listing = harness
        .durable
        .objects
        .list(&owner.object_key_prefix(), None, 1000)
        .await
        .expect("list succeeds");
    assert_eq!(listing.objects.len(), 1);
    harness.shutdown().await;
}

/// Ledger whose record removals fail, as a local metadata write error would.
struct UnclearableUploadLedger {
    ledger: NodeMetaUploadLedger,
}

impl HardDeleteUploadLedger for UnclearableUploadLedger {
    fn record_pending_uploads(
        &self,
        uploads: &[PendingHardDeleteUpload],
    ) -> Result<(), EffectError> {
        self.ledger.record_pending_uploads(uploads)
    }

    fn clear_pending_uploads(&self, _object_keys: &[String]) -> Result<(), EffectError> {
        Err(EffectError::CorruptState {
            table: "NodeMeta",
            key: "node".to_owned(),
            detail: "injected write failure".to_owned(),
        })
    }

    fn pending_uploads(&self) -> Result<Vec<PendingHardDeleteUpload>, EffectError> {
        self.ledger.pending_uploads()
    }
}

#[tokio::test(start_paused = true)]
async fn a_committed_result_whose_ledger_cleanup_fails_proposes_no_failure() {
    let durable = DurableState::new();
    let ledger = Arc::new(UnclearableUploadLedger {
        ledger: NodeMetaUploadLedger::new(
            Arc::clone(&durable.local_store) as _,
            Arc::new(Mutex::new(())),
        ),
    });
    let harness = EffectHarness::with_ledger(durable, EffectsConfig::default(), ledger);
    harness.rebuild_all_partitions().await;
    harness.start_flow(start_request("order-1"), settings());
    let wait_for = harness.dispatcher.next_dispatch().await;
    wait_for.complete_wait_for(InvokeWaitForMethodResponse {
        upsert_attributes: vec![hard_delete_write("secret", string_value("card-4242"))],
        ..InvokeWaitForMethodResponse::default()
    });
    // The Execute dispatch stays open; dropping it would fail that attempt.
    let _execute = harness.dispatcher.next_dispatch().await;
    harness.settle().await;
    assert_eq!(
        harness
            .flow_effect_operations
            .commands_matching(is_method_completed)
            .len(),
        1
    );
    assert!(
        harness
            .flow_effect_operations
            .commands_matching(is_attempt_failed)
            .is_empty(),
        "a failed ledger cleanup must not fail the committed attempt"
    );
    // Recovery finds the object referenced and only clears its record.
    assert_eq!(pending_upload_count(&harness), 1);
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn sub_flow_hard_delete_values_obey_the_parent_value_limit_before_upload() {
    let harness = EffectHarness::new();
    harness.rebuild_all_partitions().await;
    let mut run_settings = settings();
    run_settings.max_value_bytes = 32;
    harness.start_flow(start_request("parent-value-limit"), run_settings);
    harness
        .dispatcher
        .next_dispatch()
        .await
        .complete_wait_for(InvokeWaitForMethodResponse {
            waiting_condition: Some(dexzd_protocol::dex::WaitingCondition {
                waiting_condition_type: dexzd_protocol::dex::WaitingConditionType::AllCompleted
                    as i32,
                sub_flow_conditions: vec![dexzd_protocol::dex::SubFlowCondition {
                    sub_flow_type: "ChildFlow".to_owned(),
                    start_step_type: "ChildStep".to_owned(),
                    options: Some(dexzd_protocol::dex::SubFlowOptions {
                        attributes: vec![hard_delete_write(
                            "secret",
                            string_value(&"oversized-secret".repeat(4)),
                        )],
                        ..dexzd_protocol::dex::SubFlowOptions::default()
                    }),
                    ..dexzd_protocol::dex::SubFlowCondition::default()
                }],
                ..dexzd_protocol::dex::WaitingCondition::default()
            }),
            ..InvokeWaitForMethodResponse::default()
        });
    harness.settle().await;
    assert_eq!(
        attempt_failure_kinds(&harness, 1),
        vec![StepAttemptFailureKind::ValueTooLarge as i32]
    );
    assert!(
        harness
            .durable
            .objects
            .list("hard-delete/", None, 100)
            .await
            .unwrap()
            .objects
            .is_empty()
    );
    assert!(
        harness
            .flow_effect_operations
            .commands_matching(|command| matches!(command, flow_command::Command::InboxMessage(_)))
            .is_empty()
    );
    harness.shutdown().await;
}
