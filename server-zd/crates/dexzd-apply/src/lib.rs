// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Deterministic state machine that applies one server-zd command to Flow state and returns its writes, effects, and reply.
//!
//! [`apply_flow_command`] is a pure function of (behavior version, state, command). It never
//! reads clocks, random numbers, configuration, or the network, and it iterates only ordered
//! collections. The same call on the same state always returns byte-identical writes, so a
//! node can replay the command log and the speculative overlay can be checked against the
//! committed result.

mod apply_context;
mod apply_outcome;
mod command_handlers;
mod cross_flow;
mod hard_delete_admission;
mod history;
mod history_offload;
mod projections;
pub mod read_model;
mod state_access;
mod steps;
pub mod values;

pub use apply_context::{ApplyContext, BehaviorVersion};
pub use apply_outcome::{ApplyEffect, ApplyError, ApplyOutcome, StateWrite, WaitableChange};
pub use command_handlers::command_replies::{CLOSED_RUN_STOP_MESSAGE, TERMINAL_CLEANUP_MESSAGE};
pub use command_handlers::flow_close::{TransactionalRpcHold, transactional_rpc_hold};
pub use cross_flow::sub_flow_start_step_type_rejection;
pub use hard_delete_admission::{HardDeleteAdmissionError, validate_hard_delete_command};
pub use history::{
    ChildFlowRead, ChildFlowReadMemory, ChildFlowRun, ChildFlowRunQuery, ChildFlowRuns,
    ChildFlowStartRead, CloneForkComputation, CloneForkComputationRequest,
    CloneForkHardDeleteAttribute, CloneForkStagedEntryTooLarge, ComputedCloneFork,
    SegmentedCloneForkComputation, compute_clone_fork, compute_clone_fork_from_segments,
};
pub use history::{
    ComputedTimeTravel, GoneChildFlowCondition, HistoryRecords, HistorySource, NoChildFlowRuns,
    SegmentedTimeTravelComputation, StagedEntryTooLarge, StateChildFlowRuns, StateHistorySource,
    TimeTravelComputation, TimeTravelComputationRequest, TimeTravelComputationSources,
    compute_time_travel, compute_time_travel_from_segments, diagnostics,
};
#[cfg(feature = "test-util")]
pub use history::{
    StagedTimeTravelForTest, apply_staged_time_travel_for_test, is_unstaged_time_travel_for_test,
    stage_computed_time_travel_for_test, stage_time_travel_for_test,
    stage_time_travel_reading_child_flows_for_test,
};
pub use history_offload::segment_expiry::is_expired_history_object_deletion_enabled;
pub use history_offload::segmented_history::{
    LoadedHistorySegments, MissingHistorySegments, SegmentCheckpoint,
};
pub use state_access::{BoundedRowSeek, FlowStateReader, StateReadError, StateRow};
pub use steps::dispatch_queue::{
    dispatch_queue_entry, effective_pending_since_micros, run_task_queue,
};

use dexzd_protocol::dexzd::v1::FlowCommand;

/// Applies `command` to the state of its Flow and returns the writes to commit atomically, the
/// effects for the runtime, and the reply for the proposer.
///
/// `state` must expose the committed (or speculative) state of the command's Flow. Rejections
/// that clients or Workers caused are not errors: they come back as a [`CommandReply`] error
/// with no state writes (except deduplication records where documented). An `Err` means the
/// stored state is corrupt or a trusted invariant is broken; the partition must stop.
pub fn apply_flow_command(
    context: &ApplyContext,
    state: &dyn FlowStateReader,
    command: &FlowCommand,
) -> Result<ApplyOutcome, ApplyError> {
    let behavior_version = BehaviorVersion::from_command(command.behavior_version)?;
    command_handlers::apply_command(context, state, command, behavior_version)
}
