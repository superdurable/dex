// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Tests SubFlow start rejection for invalid Worker parameters and inherited FlowConfig.

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use dexzd_protocol::dex::{
    FlowConfig, FlowErrorType, FlowStartOptions, FlowStatus, InvokeWaitForMethodResponse,
    RetryPolicy, StepOptions, SubFlowCondition, SubFlowOptions, WaitingCondition,
    WaitingConditionType, WorkerTarget,
};
use dexzd_protocol::dexzd::v1::{
    StepAttemptFailedCommand, StepAttemptFailureKind, StepAttemptInvalidResponseReason,
    flow_command,
};
use dexzd_request_validation::ValidationConfig;

use super::{DurableState, EffectHarness, is_attempt_failed, settings, start_request};
use crate::effects::{EffectsConfig, NodeMetaUploadLedger};

const DASH_STEP_TYPE_DETAIL: &str = "Step type \"Charge-Step\" contains \"-\" and cannot start \
     SubFlows: the child Flow ID joins the parent Flow ID, Step execution ID, and SubFlow index \
     with \"-\", so a dash makes it ambiguous. Rename the Step type.";

#[tokio::test(start_paused = true)]
async fn an_empty_sub_flow_target_fails_the_flow_as_invalid_user_flow_code() {
    let harness = EffectHarness::new();
    let empty_target = FlowConfig {
        worker_target: Some(WorkerTarget::default()),
        ..FlowConfig::default()
    };
    let (failure, close) = fail_with_sub_flow_wait(
        &harness,
        "empty-target",
        "ChargeStep",
        Some(empty_target),
        1,
    )
    .await;
    assert_eq!(failure.kind, StepAttemptFailureKind::InvalidResponse as i32);
    assert_eq!(
        failure.invalid_response_reason,
        StepAttemptInvalidResponseReason::InvalidSubFlowStart as i32
    );
    assert_eq!(
        failure.server_detail,
        "waiting_condition.sub_flow_conditions[0].options.flow_config_override.worker_target: \
         worker_target is empty"
    );
    assert!(!failure.is_non_retryable, "the retry policy still applies");
    assert_eq!(close.0, FlowErrorType::InvalidUserFlowCode as i32);
    assert_eq!(close.1, "worker_target is empty");
    harness.shutdown().await;
}

#[tokio::test(start_paused = true)]
async fn a_dash_step_type_that_starts_sub_flows_fails_before_the_result_is_recorded() {
    let harness = EffectHarness::new();
    // A second allowed attempt shows that the rejection itself, not the policy, ends the WaitFor.
    let (failure, close) = fail_with_sub_flow_wait(&harness, "dash", "Charge-Step", None, 2).await;
    assert_eq!(failure.attempt, 1);
    assert_eq!(
        harness.dispatcher.dispatch_count.load(Ordering::SeqCst),
        1,
        "no second WaitFor attempt is dispatched"
    );
    assert_eq!(failure.kind, StepAttemptFailureKind::InvalidResponse as i32);
    assert_eq!(
        failure.invalid_response_reason,
        StepAttemptInvalidResponseReason::InvalidSubFlowStart as i32
    );
    assert_eq!(failure.server_detail, DASH_STEP_TYPE_DETAIL);
    assert!(failure.is_non_retryable);
    assert_eq!(close.0, FlowErrorType::InvalidUserFlowCode as i32);
    assert_eq!(close.1, DASH_STEP_TYPE_DETAIL);
    harness.shutdown().await;
}

/// The same window is the server's fault when inherited and the application's when explicit.
#[tokio::test(start_paused = true)]
async fn an_inherited_window_above_a_lowered_limit_stays_internal() {
    for is_explicit in [false, true] {
        let harness = harness_with_max_history_window_events(500);
        let flow_id = if is_explicit {
            "explicit-window"
        } else {
            "inherited-window"
        };
        let override_config = is_explicit.then(|| FlowConfig {
            history_window_events: Some(1000),
            ..FlowConfig::default()
        });
        let parent_window = (!is_explicit).then_some(1000);
        let (failure, close) =
            fail_with_window(&harness, flow_id, parent_window, override_config).await;
        assert_eq!(
            failure.server_detail,
            "waiting_condition.sub_flow_conditions[0].options.flow_config_override.\
             history_window_events: a finite history_window_events must be at most 500, got \
             1000; 0 or 2147483647 disables event-count pruning under any maximum"
        );
        let (expected_reason, expected_type) = if is_explicit {
            (
                StepAttemptInvalidResponseReason::InvalidSubFlowStart,
                FlowErrorType::InvalidUserFlowCode,
            )
        } else {
            (
                StepAttemptInvalidResponseReason::Unspecified,
                FlowErrorType::Internal,
            )
        };
        assert_eq!(
            failure.invalid_response_reason, expected_reason as i32,
            "{flow_id}"
        );
        assert_eq!(close.0, expected_type as i32, "{flow_id}");
        harness.shutdown().await;
    }
}

async fn fail_with_sub_flow_wait(
    harness: &EffectHarness,
    flow_id: &str,
    step_type: &str,
    override_config: Option<FlowConfig>,
    wait_for_maximum_attempts: i32,
) -> (StepAttemptFailedCommand, (i32, String)) {
    harness.rebuild_all_partitions().await;
    let mut request = start_request(flow_id);
    request.start_step_type = step_type.to_owned();
    request.step_options = Some(wait_for_with_maximum_attempts(wait_for_maximum_attempts));
    let run_id = harness.start_flow(request, settings());
    complete_with_sub_flow_wait(harness, flow_id, run_id, override_config).await
}

async fn fail_with_window(
    harness: &EffectHarness,
    flow_id: &str,
    parent_window: Option<i32>,
    override_config: Option<FlowConfig>,
) -> (StepAttemptFailedCommand, (i32, String)) {
    harness.rebuild_all_partitions().await;
    let mut request = start_request(flow_id);
    request.step_options = Some(wait_for_with_maximum_attempts(1));
    request.flow_start_options = Some(FlowStartOptions {
        flow_config_override: Some(FlowConfig {
            history_window_events: parent_window,
            ..FlowConfig::default()
        }),
        ..FlowStartOptions::default()
    });
    let run_id = harness.start_flow(request, settings());
    complete_with_sub_flow_wait(harness, flow_id, run_id, override_config).await
}

async fn complete_with_sub_flow_wait(
    harness: &EffectHarness,
    flow_id: &str,
    run_id: dexzd_keyspace::RunId,
    override_config: Option<FlowConfig>,
) -> (StepAttemptFailedCommand, (i32, String)) {
    let dispatch = harness.dispatcher.next_dispatch().await;
    dispatch.complete_wait_for(InvokeWaitForMethodResponse {
        waiting_condition: Some(WaitingCondition {
            waiting_condition_type: WaitingConditionType::AllCompleted as i32,
            sub_flow_conditions: vec![SubFlowCondition {
                sub_flow_type: "ChildFlow".to_owned(),
                start_step_type: "ChildStep".to_owned(),
                options: Some(SubFlowOptions {
                    flow_config_override: override_config,
                    ..SubFlowOptions::default()
                }),
                ..SubFlowCondition::default()
            }],
            ..WaitingCondition::default()
        }),
        ..InvokeWaitForMethodResponse::default()
    });
    harness.settle().await;
    let failures = harness
        .flow_effect_operations
        .commands_matching(is_attempt_failed);
    assert_eq!(failures.len(), 1, "{flow_id}");
    let Some(flow_command::Command::StepAttemptFailed(failure)) = &failures[0].command.command
    else {
        panic!("expected an attempt failure");
    };
    let record = harness.run_record(flow_id, run_id);
    assert_eq!(record.status, FlowStatus::Failed as i32, "{flow_id}");
    let close = record.close.expect("the Flow closed");
    (failure.clone(), (close.error_type, close.error_message))
}

fn wait_for_with_maximum_attempts(maximum_attempts: i32) -> StepOptions {
    StepOptions {
        wait_for_retry_policy: Some(RetryPolicy {
            maximum_attempts,
            ..RetryPolicy::default()
        }),
        ..StepOptions::default()
    }
}

fn harness_with_max_history_window_events(max_history_window_events: u32) -> EffectHarness {
    let durable = DurableState::new();
    let ledger = Arc::new(NodeMetaUploadLedger::new(
        durable.local_store.clone(),
        Arc::new(Mutex::new(())),
    ));
    EffectHarness::with_validation(
        durable,
        EffectsConfig::default(),
        ledger,
        ValidationConfig {
            has_blob_store: true,
            max_history_window_events,
            ..ValidationConfig::default()
        },
    )
}
