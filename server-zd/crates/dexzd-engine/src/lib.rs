// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Runtime that proposes, commits, and applies server-zd commands and runs their effects: dispatch, timers, deliveries, and recovery.

mod attribute_sync;
mod blocking_work;
mod command_applier;
mod commit;
mod effects;
mod engine_id_source;
mod engine_node;
mod flow_coordination;
mod hot_standby;
mod long_poll;
mod recovery;
mod snapshots;

pub use attribute_sync::{
    AttributeSyncConfig, AttributeSyncDependencies, AttributeSyncFence, AttributeSyncItem,
    AttributeSyncProjector, AttributeSyncProjectorHandle, AttributeSyncRetryPolicy,
    AttributeSyncWaker, AttributeSyncWriteError, AttributeSyncWriter,
};
pub use blocking_work::BlockingWorkPlacement;
pub use command_applier::{CommandApplier, DeterministicCommandApplier};
pub use commit::{
    CommandCommitter, CommitConfig, CommittedRecordHandling, CommittedRecordSink,
    CommittedStateView, EngineLocalStore, ExtensionApplied, ExtensionApplyHalt,
    ExtensionCommitTicket, ExtensionCommitted, ExtensionRecordApplier, ExtensionRecordOutcome,
    ExtensionRecordSink, ExtensionStamp, ExtensionSubmitError, NodeStopReason,
    PublishedExtensionRecord, ReplayCheck, ReplayMismatch,
};
pub use effects::{
    AttemptDrainProgress, EffectDependencies, EffectError, EffectRunner, EffectTasks,
    EffectTasksHandle, EffectsConfig, FlowEffectOperationError, FlowEffectOperations,
    HARD_DELETE_OBJECT_KEY_PREFIX, HardDeleteObjectOwner, HardDeleteObjects,
    HardDeletePrefixListing, HardDeleteUploadLedger, HardDeleteUploads, HistoryUploadLimits,
    InvocationLockCheck, InvocationStartOutcome, MethodClaim, MethodDispatchSession,
    MethodDispatcher, MethodRequest, MethodStreamRequest, MethodStreamReservation, MethodTask,
    NodeMetaUploadLedger, ReservedMethodStream, StartCommit, decode_hard_delete_value,
    encode_hard_delete_value, hard_delete_placeholder_value,
};
#[cfg(feature = "test-util")]
pub use engine_id_source::SeededEngineIdSourceForTest;
pub use engine_id_source::{EngineIdSource, SystemEngineIdSource};
pub use engine_node::{
    ApplicationVersionSeal, ApplicationVersionSealError, ApplicationVersionSealFailure, EngineNode,
    EngineNodeConfig, EngineNodeDependencies, HotStandbyTakeover, HotStandbyTakeoverError,
    LocalStoreCloseWaiter, NodeAfterFailedSeal,
};
pub use flow_coordination::HardDeleteUploads as FlowCoordinationHardDeleteUploads;
pub use flow_coordination::ReplayMismatch as SpeculativeOutcomeMismatch;
pub use flow_coordination::{
    CommitError, CommitTicket, CommitTicketSender, CommitUrgency, CommittedCommand,
    CommittedFlowCommand, FlowAddress, FlowCommandCommitter, FlowCoordinationConfig,
    FlowCoordinationEffectSink, FlowCoordinationError, FlowCoordinatorDependencies,
    FlowCoordinatorRegistry, HardDeleteReadError, HardDeleteUploadError, HardDeleteUploadOutcome,
    HardDeleteValueReader, HardDeleteValueUploader, HistoryReadsConfig, HistorySegmentReader,
    LoadedOffloadedValues, PendingInvocation, ProposalResult, RpcInvokeError, RpcWorkerInvoker,
    SegmentedTimeTravelHistory, StepQueueStatus, TimeTravelHistoryError, TimeTravelHistoryOpener,
    TimeTravelRunHistory, WorkerRpcInvocation, WorkerRpcResult, default_run_settings, grpc_code,
};
#[cfg(feature = "test-util")]
pub use hot_standby::HotStandbyProbeForTest;
pub use hot_standby::{
    HotStandby, HotStandbyConfig, HotStandbyDependencies, HotStandbyLag, HotStandbyState,
    HotStandbyStatus, HotStandbyStatusReader,
};
pub use long_poll::{
    ATTRIBUTE_REQUEST_TIMEOUT_MESSAGE, STEP_COMPLETION_REQUEST_TIMEOUT_MESSAGE,
    WAIT_CALL_DEADLINE_MESSAGE, WAIT_FOR_FLOW_TIMEOUT_MESSAGE,
    WAIT_FOR_HISTORY_EVENT_TIMEOUT_MESSAGE,
};
pub use recovery::{
    CommittedCommandSink, EngineCommandAndEffectHooks, EngineServices, EngineStartError,
    LocalStoreConfig, PartitionEffectRebuildError, PartitionEffectRebuilder, RecoveryConfig,
};
pub use snapshots::{SnapshotConfig, SnapshotError};
