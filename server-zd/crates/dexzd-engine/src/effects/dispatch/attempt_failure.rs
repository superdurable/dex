// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use dexzd_protocol::dex::{DispatchTaskErrorReason, WorkerErrorResponse};
use dexzd_protocol::dexzd::v1::{StepAttemptFailureKind, StepAttemptInvalidResponseReason};

use crate::effects::method_request::RequestValueSlot;
use crate::flow_coordination::grpc_code;

pub(super) struct AttemptFailure {
    pub(super) kind: StepAttemptFailureKind,
    pub(super) worker_error: Option<WorkerErrorResponse>,
    pub(super) server_detail: String,
    pub(super) is_non_retryable: bool,
    pub(super) served_by_app_worker_id: String,
    /// Slots of the values a Worker reported LoadBlobs omitted; `None` for other failures.
    pub(super) omitted_value_slots: Option<Vec<RequestValueSlot>>,
    /// Whether the Worker certainly never ran the handler, such as an unbuildable request.
    pub(super) is_not_run: bool,
    /// Why the server rejected the Worker's response; unspecified for other failures.
    pub(super) invalid_response_reason: StepAttemptInvalidResponseReason,
}

impl AttemptFailure {
    pub(super) fn server(kind: StepAttemptFailureKind, detail: impl Into<String>) -> Self {
        Self {
            kind,
            worker_error: None,
            server_detail: detail.into(),
            is_non_retryable: false,
            served_by_app_worker_id: String::new(),
            omitted_value_slots: None,
            is_not_run: false,
            invalid_response_reason: StepAttemptInvalidResponseReason::Unspecified,
        }
    }

    /// Returns the failure of an attempt whose Worker disconnected after the task frame went out.
    pub(super) fn worker_disconnected(detail: &str) -> Self {
        Self::server(
            StepAttemptFailureKind::DispatchError,
            format!(
                "{}: {detail}",
                DispatchTaskErrorReason::WorkerDisconnected.as_str_name()
            ),
        )
    }

    /// Returns a server failure of an attempt the Worker certainly never ran.
    pub(super) fn not_run(kind: StepAttemptFailureKind, detail: impl Into<String>) -> Self {
        Self {
            is_not_run: true,
            ..Self::server(kind, detail)
        }
    }

    /// Returns true for an error from the Step's code: SDKs report those with gRPC `UNKNOWN`.
    pub(super) fn is_step_error(&self) -> bool {
        matches!(&self.worker_error, Some(error) if error.grpc_status == grpc_code::UNKNOWN)
            && self.omitted_value_slots.is_none()
    }
}
