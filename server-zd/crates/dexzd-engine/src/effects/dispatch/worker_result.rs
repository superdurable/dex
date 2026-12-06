// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Checks a Worker's final method frame before the owner proposes it: shape, request
//! validation, the per-run value size limit, and the Step type rule for starting SubFlows.

use dexzd_apply::sub_flow_start_step_type_rejection;
use dexzd_protocol::dex::{
    AttributeWrite, ErrorSubStatus, FlowConfig, InvokeExecuteMethodResponse,
    InvokeWaitForMethodResponse, Kv, PollWorkerTaskFrame, PullRouting, Value,
    invoke_execute_method_output, invoke_wait_for_method_output, poll_worker_task_frame, value,
};
use dexzd_protocol::dexzd::v1::{
    HardDeleteObjectReference, StepAttemptFailureKind, StepAttemptInvalidResponseReason,
    StepInvocationKey, StepMethod, StepMethodCompletedCommand, step_method_completed_command,
};
use dexzd_protocol::history_window::record_unlimited_sub_flow_history_windows;
use dexzd_request_validation::{ValidationConfig, WorkerResponse, validate_worker_response};

use super::attempt_failure::AttemptFailure;
use crate::effects::hard_delete_objects::StepResultUploads;
use crate::effects::{EffectError, HardDeleteObjectOwner, HardDeleteObjects};
use crate::engine_id_source::EngineIdSource;

/// A Worker method result that passed every check.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum MethodResult {
    WaitFor(InvokeWaitForMethodResponse),
    Execute(InvokeExecuteMethodResponse),
}

impl MethodResult {
    pub(crate) async fn upload_attributes(
        &mut self,
        objects: &HardDeleteObjects,
        owner: HardDeleteObjectOwner,
    ) -> Result<StepResultUploads, EffectError> {
        let run_attribute_keys: Vec<String> = match self {
            Self::WaitFor(response) => &response.upsert_attributes,
            Self::Execute(response) => &response.upsert_attributes,
        }
        .iter()
        .map(|write| write.key.clone())
        .collect();
        let mut writes: Vec<_> = self
            .attribute_writes_mut()
            .map(|write| AttributeWrite {
                value: write.value.take(),
                is_hard_delete_on_null: write.is_hard_delete_on_null,
                ..AttributeWrite::default()
            })
            .collect();
        let result = objects.upload_attribute_writes(owner, &mut writes).await;
        for (write, uploaded) in self.attribute_writes_mut().zip(writes) {
            write.value = uploaded.value;
        }
        Ok(StepResultUploads::new(result?, &run_attribute_keys))
    }

    /// Builds the command that records this result.
    pub(crate) fn into_command(
        self,
        invocation: StepInvocationKey,
        attempt: u32,
        app_worker_id: String,
        hard_delete_objects: Vec<HardDeleteObjectReference>,
        pull_routing: PullRouting,
        task_id: Vec<u8>,
    ) -> StepMethodCompletedCommand {
        let response = match self {
            Self::WaitFor(response) => step_method_completed_command::Response::WaitFor(response),
            Self::Execute(response) => step_method_completed_command::Response::Execute(response),
        };
        StepMethodCompletedCommand {
            invocation: Some(invocation),
            attempt,
            response: Some(response),
            app_worker_id,
            hard_delete_objects,
            pull_routing: Some(pull_routing),
            task_id,
        }
    }

    /// Replaces every channel publication's message ID with a new UUIDv7, like the Go
    /// Server's `channelmessage.AssignIDs`.
    pub(crate) fn assign_channel_message_ids(&mut self, id_source: &dyn EngineIdSource) {
        let publications = match self {
            Self::WaitFor(response) => &mut response.publish_to_channel,
            Self::Execute(response) => &mut response.publish_to_channel,
        };
        for publication in publications {
            publication.message_id = id_source.channel_message_id().hyphenated().to_string();
        }
    }

    fn attribute_writes_mut(&mut self) -> Box<dyn Iterator<Item = &mut AttributeWrite> + '_> {
        match self {
            Self::WaitFor(response) => Box::new(
                response.upsert_attributes.iter_mut().chain(
                    response
                        .waiting_condition
                        .iter_mut()
                        .flat_map(|condition| &mut condition.sub_flow_conditions)
                        .filter_map(|condition| condition.options.as_mut())
                        .flat_map(|options| &mut options.attributes),
                ),
            ),
            Self::Execute(response) => Box::new(response.upsert_attributes.iter_mut()),
        }
    }
}

/// Outcome of checking a Worker's final frame.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum WorkerResultCheck {
    Valid(Box<MethodResult>),
    Invalid {
        kind: StepAttemptFailureKind,
        detail: String,
        is_non_retryable: bool,
        invalid_response_reason: StepAttemptInvalidResponseReason,
    },
}

/// Checks the final frame of a `method` attempt of a `step_type` Step served by `app_worker_id`.
///
/// Returns the valid result to record. Otherwise returns the failure to propose: the invalid
/// result's failure, or a Worker disconnect when `injected_result_loss` drops a valid result.
#[expect(
    clippy::too_many_arguments,
    reason = "each input is a distinct part of the attempt being checked"
)]
pub(crate) fn accept_worker_result(
    frame: PollWorkerTaskFrame,
    method: i32,
    step_type: &str,
    validation_config: &ValidationConfig,
    flow_config: &FlowConfig,
    max_value_bytes: u64,
    app_worker_id: &str,
    injected_result_loss: Option<&str>,
) -> Result<MethodResult, Box<AttemptFailure>> {
    let check = check_worker_result(
        frame,
        method,
        step_type,
        validation_config,
        flow_config,
        max_value_bytes,
    );
    match (check, injected_result_loss) {
        (WorkerResultCheck::Valid(_), Some(detail)) => {
            Err(Box::new(AttemptFailure::worker_disconnected(detail)))
        }
        (WorkerResultCheck::Valid(result), None) => Ok(*result),
        (
            WorkerResultCheck::Invalid {
                kind,
                detail,
                is_non_retryable,
                invalid_response_reason,
            },
            _,
        ) => Err(Box::new(AttemptFailure {
            kind,
            worker_error: None,
            server_detail: detail,
            is_non_retryable,
            served_by_app_worker_id: app_worker_id.to_owned(),
            omitted_value_slots: None,
            is_not_run: false,
            invalid_response_reason,
        })),
    }
}

/// Checks the final frame of a `method` attempt of a `step_type` Step.
fn check_worker_result(
    frame: PollWorkerTaskFrame,
    method: i32,
    step_type: &str,
    validation_config: &ValidationConfig,
    flow_config: &FlowConfig,
    max_value_bytes: u64,
) -> WorkerResultCheck {
    let mut result = match (method, frame.output) {
        (method, Some(poll_worker_task_frame::Output::WaitFor(output)))
            if method == StepMethod::WaitFor as i32 =>
        {
            match output.output {
                Some(invoke_wait_for_method_output::Output::Result(response)) => {
                    MethodResult::WaitFor(response)
                }
                _ => return invalid_shape("WaitFor frame carries no result"),
            }
        }
        (method, Some(poll_worker_task_frame::Output::Execute(output)))
            if method == StepMethod::Execute as i32 =>
        {
            match output.output {
                Some(invoke_execute_method_output::Output::Result(response)) => {
                    MethodResult::Execute(response)
                }
                _ => return invalid_shape("Execute frame carries no result"),
            }
        }
        _ => return invalid_shape("final frame does not match the dispatched method"),
    };
    let validation = match &result {
        MethodResult::WaitFor(response) => {
            let response = WorkerResponse::WaitFor {
                response: Some(response),
                parent_flow_config: flow_config,
            };
            validate_worker_response(response, validation_config)
        }
        MethodResult::Execute(response) => {
            validate_worker_response(WorkerResponse::Execute(Some(response)), validation_config)
        }
    };
    if let Err(error) = validation {
        if error.sub_status == ErrorSubStatus::IndexedKeywordTooLong {
            return WorkerResultCheck::Invalid {
                kind: StepAttemptFailureKind::ValueTooLarge,
                detail: error.message,
                is_non_retryable: true,
                invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
            };
        }
        let invalid_response_reason = if error.is_invalid_sub_flow_start {
            StepAttemptInvalidResponseReason::InvalidSubFlowStart
        } else {
            StepAttemptInvalidResponseReason::Unspecified
        };
        return WorkerResultCheck::Invalid {
            kind: StepAttemptFailureKind::InvalidResponse,
            // Apply shows applications only the message; history and logs keep the field path.
            detail: format!("{}: {}", error.field_path, error.message),
            is_non_retryable: false,
            invalid_response_reason,
        };
    }
    let largest_value_bytes = result_values(&result)
        .map(value_size_bytes)
        .max()
        .unwrap_or(0);
    if largest_value_bytes > max_value_bytes {
        return WorkerResultCheck::Invalid {
            kind: StepAttemptFailureKind::ValueTooLarge,
            detail: format!(
                "a value of {largest_value_bytes} bytes exceeds the {max_value_bytes} byte limit"
            ),
            is_non_retryable: true,
            invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
        };
    }
    if let MethodResult::WaitFor(response) = &result
        && let Some(detail) = sub_flow_start_step_type_rejection(step_type, response)
    {
        // Retrying cannot help: the Step type, not the Worker, makes the child Flow ID ambiguous.
        return WorkerResultCheck::Invalid {
            kind: StepAttemptFailureKind::InvalidResponse,
            detail,
            is_non_retryable: true,
            invalid_response_reason: StepAttemptInvalidResponseReason::InvalidSubFlowStart,
        };
    }
    if let MethodResult::WaitFor(response) = &mut result
        && let Some(waiting) = response.waiting_condition.as_mut()
    {
        record_unlimited_sub_flow_history_windows(waiting);
    }
    WorkerResultCheck::Valid(Box::new(result))
}

fn invalid_shape(detail: &str) -> WorkerResultCheck {
    WorkerResultCheck::Invalid {
        kind: StepAttemptFailureKind::InvalidResponse,
        detail: detail.to_owned(),
        is_non_retryable: false,
        invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
    }
}

/// Every value a result writes or passes on.
fn result_values(result: &MethodResult) -> Box<dyn Iterator<Item = &Value> + '_> {
    fn key_values(values: &[Kv]) -> impl Iterator<Item = &Value> {
        values.iter().filter_map(|kv| kv.value.as_ref())
    }
    match result {
        MethodResult::WaitFor(response) => Box::new(
            response
                .upsert_attributes
                .iter()
                .filter_map(|write| write.value.as_ref())
                .chain(
                    response
                        .waiting_condition
                        .iter()
                        .flat_map(|condition| &condition.sub_flow_conditions)
                        .flat_map(|condition| {
                            condition.step_input.iter().chain(
                                condition
                                    .options
                                    .iter()
                                    .flat_map(|options| &options.attributes)
                                    .filter_map(|write| write.value.as_ref()),
                            )
                        }),
                )
                .chain(key_values(&response.upsert_step_exe_locals))
                .chain(key_values(&response.record_events))
                .chain(
                    response
                        .publish_to_channel
                        .iter()
                        .filter_map(|message| message.value.as_ref()),
                ),
        ),
        MethodResult::Execute(response) => {
            let decision = response.step_decision.as_ref();
            Box::new(
                response
                    .upsert_attributes
                    .iter()
                    .filter_map(|write| write.value.as_ref())
                    .chain(key_values(&response.upsert_step_exe_locals))
                    .chain(key_values(&response.record_events))
                    .chain(
                        response
                            .publish_to_channel
                            .iter()
                            .filter_map(|message| message.value.as_ref()),
                    )
                    .chain(
                        decision
                            .into_iter()
                            .flat_map(|decision| &decision.next_steps)
                            .filter_map(|step| step.step_input.as_ref()),
                    )
                    .chain(
                        decision
                            .and_then(|decision| decision.close_decision.as_ref())
                            .and_then(|close| close.close_input.as_ref()),
                    ),
            )
        }
    }
}

/// Returns the size that the value limit applies to: string bytes or object payload bytes.
fn value_size_bytes(value: &Value) -> u64 {
    match value.kind.as_ref() {
        Some(value::Kind::StringValue(text)) => text.len() as u64,
        Some(value::Kind::ObjValue(object)) => object.payload.len() as u64,
        _ => 0,
    }
}
