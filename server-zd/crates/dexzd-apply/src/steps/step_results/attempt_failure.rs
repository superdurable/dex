// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Flow error types and application texts of Step attempt failures.

use dexzd_protocol::dex::{
    DispatchTaskErrorReason, FlowErrorType, RecoveryErrorInfo, StepAttemptProgress,
    WorkerErrorResponse,
};
use dexzd_protocol::dexzd::v1::{
    StepAttemptFailedCommand, StepAttemptFailureKind, StepAttemptInvalidResponseReason,
};

/// Engine detail of a WaitFor final frame without a result; defensive, Workers cannot send one.
const ENGINE_WAIT_FOR_FRAME_WITHOUT_RESULT: &str = "WaitFor frame carries no result";
/// Engine detail of an Execute final frame without a result; defensive, Workers cannot send one.
const ENGINE_EXECUTE_FRAME_WITHOUT_RESULT: &str = "Execute frame carries no result";
/// Engine detail of a final frame for another method, such as an RPC frame.
const ENGINE_WRONG_METHOD_FRAME: &str = "final frame does not match the dispatched method";
/// Go Server text from `receiveWaitForMethodResponse` in `activityImpl.go`.
const GO_EMPTY_WAIT_FOR_OUTPUT: &str = "InvokeWaitForMethod emitted an empty output";
/// Go Server text from `receiveExecuteMethodResponse` in `activityImpl.go`.
const GO_EMPTY_EXECUTE_OUTPUT: &str = "InvokeExecuteMethod emitted an empty output";
/// Go Server text from `pullFrameError` wrapped by `matchingDispatchError` in `pullDispatch.go`.
const GO_UNEXPECTED_PULL_DISPATCH_FRAME: &str =
    "matching dispatch: rpc error: code = Internal desc = unexpected pull dispatch frame";
/// Go Server prefix from `pullFrameError` in `pullDispatch.go` for WORKER_DISCONNECTED.
const GO_WORKER_DISCONNECTED_PREFIX: &str = "Worker disconnected during pull dispatch";

pub(super) fn flow_error_type_for_attempt_failure(
    command: &StepAttemptFailedCommand,
) -> FlowErrorType {
    let kind = StepAttemptFailureKind::try_from(command.kind)
        .unwrap_or(StepAttemptFailureKind::Unspecified);
    match kind {
        StepAttemptFailureKind::DispatchError => {
            let is_worker_dispatch_failure = [
                DispatchTaskErrorReason::NoWorkerAvailable,
                DispatchTaskErrorReason::WorkerDisconnected,
                DispatchTaskErrorReason::UnknownName,
            ]
            .iter()
            .any(|reason| {
                command
                    .server_detail
                    .starts_with(&format!("{}: ", reason.as_str_name()))
            });
            if is_worker_dispatch_failure {
                FlowErrorType::WorkerApiFail
            } else {
                FlowErrorType::Internal
            }
        }
        // Issue #1009: the application asked to start a child Flow with invalid parameters.
        StepAttemptFailureKind::InvalidResponse
            if command.invalid_response_reason
                == StepAttemptInvalidResponseReason::InvalidSubFlowStart as i32 =>
        {
            FlowErrorType::InvalidUserFlowCode
        }
        StepAttemptFailureKind::InvalidResponse | StepAttemptFailureKind::RequestTooLarge => {
            FlowErrorType::Internal
        }
        StepAttemptFailureKind::WorkerError
        | StepAttemptFailureKind::MethodTimeout
        | StepAttemptFailureKind::HeartbeatTimeout
        | StepAttemptFailureKind::RetryDeadline
        | StepAttemptFailureKind::ValueTooLarge
        | StepAttemptFailureKind::UnsupportedFeature
        | StepAttemptFailureKind::StartedAttemptInterrupted
        | StepAttemptFailureKind::Unspecified => FlowErrorType::WorkerApiFail,
    }
}

/// Returns the text applications see for an exhausted attempt failure, in both the Flow close
/// message and `RecoveryErrorInfo.detail`: the Go Server's text for the same failure, or
/// `raw_detail` when the Go Server has no equivalent. Step history keeps `raw_detail`.
pub(super) fn application_failure_text(
    command: &StepAttemptFailedCommand,
    worker_error: &WorkerErrorResponse,
    raw_detail: &str,
    flow_type: &str,
) -> String {
    let kind = StepAttemptFailureKind::try_from(command.kind)
        .unwrap_or(StepAttemptFailureKind::Unspecified);
    let server_detail = command.server_detail.as_str();
    match kind {
        StepAttemptFailureKind::WorkerError if raw_detail.is_empty() => {
            go_worker_status_error(worker_error.grpc_status)
        }
        StepAttemptFailureKind::DispatchError => go_dispatch_failure_text(server_detail, flow_type)
            .unwrap_or_else(|| raw_detail.to_owned()),
        StepAttemptFailureKind::InvalidResponse => match server_detail {
            ENGINE_WAIT_FOR_FRAME_WITHOUT_RESULT => GO_EMPTY_WAIT_FOR_OUTPUT.to_owned(),
            ENGINE_EXECUTE_FRAME_WITHOUT_RESULT => GO_EMPTY_EXECUTE_OUTPUT.to_owned(),
            ENGINE_WRONG_METHOD_FRAME => GO_UNEXPECTED_PULL_DISPATCH_FRAME.to_owned(),
            _ => validation_message(server_detail)
                .unwrap_or(raw_detail)
                .to_owned(),
        },
        _ => raw_detail.to_owned(),
    }
}

/// Returns the reason named by a dispatch failure's `<reason name>: <detail>` server detail, or
/// `Unspecified` for another failure kind or an unrecognized prefix.
pub(super) fn dispatch_failure_reason(
    command: &StepAttemptFailedCommand,
) -> DispatchTaskErrorReason {
    if command.kind != StepAttemptFailureKind::DispatchError as i32 {
        return DispatchTaskErrorReason::Unspecified;
    }
    command
        .server_detail
        .split_once(": ")
        .and_then(|(reason, _)| DispatchTaskErrorReason::from_str_name(reason))
        .unwrap_or(DispatchTaskErrorReason::Unspecified)
}

/// Returns the Go Server's text for an engine dispatch failure, `<reason name>: <detail>`, or
/// `None` for a reason the Go Server reports differently.
pub(super) fn go_dispatch_failure_text(server_detail: &str, flow_type: &str) -> Option<String> {
    let reason_detail = |reason: DispatchTaskErrorReason| {
        server_detail
            .strip_prefix(reason.as_str_name())
            .and_then(|rest| rest.strip_prefix(": "))
    };
    if let Some(detail) = reason_detail(DispatchTaskErrorReason::NoWorkerAvailable) {
        // pullDispatch.go names the fallback queue, which is the Flow type.
        return Some(format!(
            "no Worker available for queue {flow_type}: {detail}"
        ));
    }
    if let Some(detail) = reason_detail(DispatchTaskErrorReason::WorkerDisconnected) {
        return Some(format!("{GO_WORKER_DISCONNECTED_PREFIX}: {detail}"));
    }
    // The Go Server reports UNKNOWN_NAME as a NotFound status carrying only the detail.
    reason_detail(DispatchTaskErrorReason::UnknownName).map(str::to_owned)
}

/// Returns the message of an engine validation detail, `<field path>: <message>`, or `None` when
/// `server_detail` does not start with a known validator field path.
///
/// The validation message already matches the Go Server's text; the field path is server-zd's.
fn validation_message(server_detail: &str) -> Option<&str> {
    let (field_path, message) = server_detail.split_once(": ")?;
    let has_validation_root = [
        "response",
        "output",
        "waiting_condition",
        "step_decision",
        "upsert_attributes",
        "record_events",
        "upsert_step_exe_locals",
        "publish_to_channel",
        "delete_from_channel",
        "action_permission_mappings",
    ]
    .iter()
    .any(|root| {
        field_path == *root
            || field_path.starts_with(&format!("{root}."))
            || field_path.starts_with(&format!("{root}["))
    });
    let is_field_path = has_validation_root
        && field_path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'[' | b']'));
    is_field_path.then_some(message)
}

pub(super) fn recovery_error(
    command: &StepAttemptFailedCommand,
    worker_error: &WorkerErrorResponse,
    detail: String,
    attempt_progress: StepAttemptProgress,
) -> RecoveryErrorInfo {
    let kind = StepAttemptFailureKind::try_from(command.kind)
        .unwrap_or(StepAttemptFailureKind::Unspecified);
    let error_type = match kind {
        StepAttemptFailureKind::WorkerError => {
            if worker_error.error_type.is_empty() {
                "FLOW_ERROR_TYPE_WORKER_API_FAIL"
            } else {
                &worker_error.error_type
            }
        }
        StepAttemptFailureKind::MethodTimeout => "StartToClose",
        StepAttemptFailureKind::HeartbeatTimeout => "Heartbeat",
        StepAttemptFailureKind::RetryDeadline => "ScheduleToClose",
        StepAttemptFailureKind::DispatchError
        | StepAttemptFailureKind::InvalidResponse
        | StepAttemptFailureKind::RequestTooLarge
        | StepAttemptFailureKind::StartedAttemptInterrupted => {
            flow_error_type_for_attempt_failure(command).as_str_name()
        }
        StepAttemptFailureKind::UnsupportedFeature => "UnsupportedFeature",
        StepAttemptFailureKind::ValueTooLarge => "ValueTooLarge",
        StepAttemptFailureKind::Unspecified => "UnknownStepFailure",
    };
    RecoveryErrorInfo {
        detail,
        error_type: error_type.to_owned(),
        attempt_progress: attempt_progress as i32,
    }
}

/// Returns the Go Server's text for a Worker gRPC status without a message, which it uses
/// as the detail of a Worker error that has none.
fn go_worker_status_error(grpc_status: i32) -> String {
    let code_name = match grpc_status {
        1 => "Canceled",
        3 => "InvalidArgument",
        4 => "DeadlineExceeded",
        5 => "NotFound",
        6 => "AlreadyExists",
        7 => "PermissionDenied",
        8 => "ResourceExhausted",
        9 => "FailedPrecondition",
        10 => "Aborted",
        11 => "OutOfRange",
        12 => "Unimplemented",
        13 => "Internal",
        14 => "Unavailable",
        15 => "DataLoss",
        16 => "Unauthenticated",
        _ => "Unknown",
    };
    format!("rpc error: code = {code_name} desc = ")
}
