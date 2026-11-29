// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bytes::Bytes;
use dexzd_apply::{ApplyContext, ApplyEffect, ApplyOutcome, StateWrite, WaitableChange};
use dexzd_keyspace::row_keys::SEARCH_ORDER_INDEX_VERSION;
use dexzd_keyspace::{
    ColumnFamily, PartitionHasher, PartitionId, RunTable, TenantId, parse_run_key,
};
use dexzd_log::{DecodedBatch, StreamIdentity};
use dexzd_metrics::{
    FlowCloseStatus, NodeMetrics, StepDurability as MetricStepDurability, StepFailureKind,
};
use dexzd_protocol::dex::{FlowStatus, StepDurability, flow_history_event};
use dexzd_protocol::dexzd::v1::{
    FlowCommand, HistoryRecord, LogPosition, LogRecord, PartitionMeta, StepAttemptFailedCommand,
    StepAttemptFailureKind, StepExecutionRecord, command_reply, flow_command::Command, log_record,
};
use dexzd_storage::{LocalReadView, LocalStore};
use prost::Message;
use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::blocking_work::{BlockingWorkFailure, BlockingWorkPlacement};
use crate::command_applier::CommandApplier;
use crate::commit::commit_state::{
    CommitState, FramePublication, NodeStopReason, PendingCommand, PendingCommit,
    PublicationRefusal, partition_stopped_error,
};
use crate::commit::extension_record::{
    AppliedExtensionRecord, ExtensionFrameApplier, FrameRecordHandling,
};
use crate::commit::replay_checks::compare_repeated_apply;
use crate::commit::staged_state_reader::StagedStateReader;
use crate::commit::{CommitProgress, EngineLocalStore};
use crate::flow_coordination::{CommitError, CommittedCommand, CommittedFlowCommand};
use crate::recovery::CommittedCommandSink;

mod flow_replay_diagnostics;
#[path = "partition_applier_metrics.rs"]
mod metrics;

pub(crate) use flow_replay_diagnostics::FlowReplayDiagnostics;

/// The records of one partition in one committed log batch.
pub(crate) struct PartitionFrame {
    pub(crate) partition: PartitionId,
    pub(crate) position: LogPosition,
    /// Epoch of the batch that holds the frame.
    pub(crate) epoch: u64,
    pub(crate) records: Vec<Bytes>,
}

enum LaneWork {
    Frame(PartitionFrame),
    AdvanceAppliedPosition {
        position: LogPosition,
        epoch: u64,
        done: oneshot::Sender<()>,
    },
}

/// Applies committed partition frames on lanes; partition `p` always uses lane `p % lanes`.
pub(crate) struct PartitionApplierPool {
    frame_applier: Arc<FrameApplier>,
    lanes: Vec<mpsc::Sender<LaneWork>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    cancellation: CancellationToken,
}

pub(crate) struct FrameApplier {
    pub(crate) metrics: Arc<NodeMetrics>,
    pub(crate) metrics_enabled: AtomicBool,
    pub(crate) store: Arc<EngineLocalStore>,
    pub(crate) records: FrameRecordHandling,
    pub(crate) hasher: PartitionHasher,
    pub(crate) state: Arc<CommitState>,
    pub(crate) serving_epoch: u64,
    pub(crate) is_checking_replay: bool,
    pub(crate) blocking_work: BlockingWorkPlacement,
    flow_replay_diagnostics: FlowReplayDiagnostics,
}

/// What a [`FrameApplier`] applies frames with.
pub(crate) struct FrameApplierParts {
    pub(crate) metrics: Arc<NodeMetrics>,
    pub(crate) store: Arc<EngineLocalStore>,
    /// The applier and sink of the node's record kind.
    pub(crate) records: FrameRecordHandling,
    pub(crate) hasher: PartitionHasher,
    /// Halted partitions and the write fence; once stopped, no frame or position is written.
    pub(crate) state: Arc<CommitState>,
    /// Frames of older epochs are replayed; a hot standby passes `u64::MAX`.
    pub(crate) serving_epoch: u64,
    pub(crate) is_checking_replay: bool,
    pub(crate) blocking_work: BlockingWorkPlacement,
    pub(crate) flow_replay_diagnostics: FlowReplayDiagnostics,
}

impl FrameApplier {
    /// Creates an applier whose metrics stay off until [`PartitionApplierPool::enable_metrics`].
    pub(crate) fn new(parts: FrameApplierParts) -> Self {
        let FrameApplierParts {
            metrics,
            store,
            records,
            hasher,
            state,
            serving_epoch,
            is_checking_replay,
            blocking_work,
            flow_replay_diagnostics,
        } = parts;
        Self {
            metrics,
            metrics_enabled: AtomicBool::new(false),
            store,
            records,
            hasher,
            state,
            serving_epoch,
            is_checking_replay,
            blocking_work,
            flow_replay_diagnostics,
        }
    }
}

impl PartitionApplierPool {
    pub(crate) fn start(
        frame_applier: FrameApplier,
        lane_count: usize,
        queue_frames: usize,
    ) -> Self {
        assert!(
            lane_count > 0 && queue_frames > 0,
            "configuration validation rejects empty lanes"
        );
        let frame_applier = Arc::new(frame_applier);
        let cancellation = CancellationToken::new();
        let mut lanes = Vec::with_capacity(lane_count);
        let mut tasks = Vec::with_capacity(lane_count);
        for lane_index in 0..lane_count {
            let (sender, receiver) = mpsc::channel(queue_frames);
            lanes.push(sender);
            let lane = ApplierLane {
                frame_applier: frame_applier.clone(),
                lane_index,
                lane_count,
            };
            let lane_task = tokio::spawn(lane.run(receiver, cancellation.clone()));
            tasks.push(lane_task);
        }
        Self {
            frame_applier,
            lanes,
            tasks: Mutex::new(tasks),
            cancellation,
        }
    }

    pub(crate) fn enable_metrics(&self) {
        self.frame_applier
            .metrics_enabled
            .store(true, Ordering::Release);
    }

    /// Queues a frame; frames of one partition are applied in queue order.
    pub(crate) async fn enqueue(&self, frame: PartitionFrame) -> Result<(), ApplierPoolClosed> {
        let lane = usize::from(frame.partition.0) % self.lanes.len();
        self.lanes[lane]
            .send(LaneWork::Frame(frame))
            .await
            .map_err(|_| ApplierPoolClosed)
    }

    /// Queues the records of `batch` to the appliers of their partitions.
    ///
    /// Returns the record bytes queued, [`BatchEnqueueError::UnknownPartition`] when a record
    /// names a partition the cluster lacks, and [`BatchEnqueueError::PoolClosed`] when the lanes
    /// stopped.
    pub(crate) async fn enqueue_batch(
        &self,
        stream: &StreamIdentity,
        batch: DecodedBatch,
    ) -> Result<u64, BatchEnqueueError> {
        let mut record_bytes = 0_u64;
        let mut records_by_partition = BTreeMap::<u32, Vec<Bytes>>::new();
        for record in batch.records {
            record_bytes += record.bytes.len() as u64;
            records_by_partition
                .entry(record.partition)
                .or_default()
                .push(record.bytes);
        }
        let partition_count = self.frame_applier.state.partition_count();
        for (partition, records) in records_by_partition {
            let partition = u16::try_from(partition)
                .ok()
                .filter(|partition| u32::from(*partition) < partition_count)
                .ok_or(BatchEnqueueError::UnknownPartition {
                    seq: batch.header.seq,
                    partition,
                })?;
            self.enqueue(PartitionFrame {
                partition: PartitionId(partition),
                position: LogPosition {
                    node_id: stream.node_id.clone(),
                    incarnation: stream.incarnation,
                    seq: batch.header.seq,
                },
                epoch: batch.header.epoch,
                records,
            })
            .await?;
        }
        Ok(record_bytes)
    }

    /// Marks running partitions applied through `position`. Call it after every batch up to it is queued.
    pub(crate) async fn advance_applied_position(
        &self,
        position: &LogPosition,
        epoch: u64,
    ) -> Result<(), ApplierPoolClosed> {
        let mut completions = Vec::with_capacity(self.lanes.len());
        for lane in &self.lanes {
            let (done, receiver) = oneshot::channel();
            lane.send(LaneWork::AdvanceAppliedPosition {
                position: position.clone(),
                epoch,
                done,
            })
            .await
            .map_err(|_| ApplierPoolClosed)?;
            completions.push(receiver);
        }
        for completion in completions {
            completion.await.map_err(|_| ApplierPoolClosed)?;
        }
        Ok(())
    }

    /// Stops every lane after its current frame; recovery applies the queued frames.
    pub(crate) async fn shutdown(&self) {
        self.cancellation.cancel();
        let tasks =
            std::mem::take(&mut *self.tasks.lock().expect("lane task lock is not poisoned"));
        for task in tasks {
            if let Err(error) = task.await {
                tracing::error!(error = %error, "partition applier lane failed");
            }
        }
    }

    pub(crate) fn time_travel_verification_counts(&self) -> (u64, u64) {
        self.frame_applier
            .flow_replay_diagnostics
            .time_travel_verification_counts()
    }
}

impl Drop for PartitionApplierPool {
    fn drop(&mut self) {
        self.cancellation.cancel();
        for task in self
            .tasks
            .get_mut()
            .expect("lane task lock is not poisoned")
            .drain(..)
        {
            task.abort();
        }
    }
}

#[derive(Debug, Clone, Copy, thiserror::Error)]
#[error("partition applier pool stopped")]
pub(crate) struct ApplierPoolClosed;

/// Why the records of a log batch could not be queued.
#[derive(Debug, thiserror::Error)]
pub(crate) enum BatchEnqueueError {
    /// A record names a partition that the cluster does not have.
    #[error("log batch {seq} names partition {partition}")]
    UnknownPartition { seq: u64, partition: u32 },
    /// The applier lanes stopped.
    #[error(transparent)]
    PoolClosed(#[from] ApplierPoolClosed),
}

/// Shortest interval at which a node records the last queued batch as every partition's
/// position.
const MIN_APPLIED_POSITION_ADVANCE_INTERVAL: Duration = Duration::from_secs(1);

/// Larger clusters advance less often, so periodic advances write at most this many partition
/// records per second.
const ADVANCED_PARTITIONS_PER_SECOND: u64 = 8192;

/// Advances every running partition, idle ones included, to the last queued batch, shortening
/// restart replay.
pub(crate) struct AppliedPositionAdvancer {
    appliers: Arc<PartitionApplierPool>,
    source: AppliedPositionSource,
    interval: Duration,
    /// Incarnation and seq of the last advance; holding it serializes advances.
    advanced: tokio::sync::Mutex<Option<(u32, u64)>>,
}

/// Where an [`AppliedPositionAdvancer`] learns the last batch whose frames are all queued.
pub(crate) enum AppliedPositionSource {
    /// A serving node's own stream.
    RoutedBatches {
        progress: Arc<CommitProgress>,
        node_id: String,
        incarnation: u32,
        /// Epoch of this process; every batch it routes carries it.
        epoch: u64,
    },
    /// A log follower's stream, which records the effective epoch after each queued batch.
    FollowedBatches(watch::Receiver<Option<FollowedBatch>>),
}

/// The last batch a log follower queued, with the epoch in effect after it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FollowedBatch {
    pub(crate) position: LogPosition,
    pub(crate) effective_epoch: u64,
}

impl AppliedPositionAdvancer {
    /// Creates an advancer whose first advance covers batches queued after recovery's advance, or
    /// a follower's first queued batch.
    pub(crate) fn new(
        appliers: Arc<PartitionApplierPool>,
        source: AppliedPositionSource,
        partition_count: u32,
    ) -> Self {
        let advanced = match &source {
            AppliedPositionSource::RoutedBatches {
                progress,
                incarnation,
                ..
            } => Some((
                *incarnation,
                progress.last_routed_seq.load(Ordering::Acquire),
            )),
            AppliedPositionSource::FollowedBatches(_) => None,
        };
        let interval = MIN_APPLIED_POSITION_ADVANCE_INTERVAL.max(Duration::from_millis(
            u64::from(partition_count) * 1000 / ADVANCED_PARTITIONS_PER_SECOND,
        ));
        Self {
            appliers,
            source,
            interval,
            advanced: tokio::sync::Mutex::new(advanced),
        }
    }

    /// Advances once per interval in which a batch was queued, until cancelled or the lanes stop.
    pub(crate) async fn run(self: Arc<Self>, cancellation: CancellationToken) {
        loop {
            tokio::select! {
                biased;
                () = cancellation.cancelled() => return,
                () = tokio::time::sleep(self.interval) => {}
            }
            if self.advance_to_last_queued_batch().await.is_err() {
                // The lanes stop only at shutdown or after the node stopped.
                return;
            }
        }
    }

    /// Marks every running partition applied through the last queued batch; halted partitions and
    /// stopped nodes write nothing.
    ///
    /// Returns [`ApplierPoolClosed`] when the applier lanes stopped before the advance finished.
    pub(crate) async fn advance_to_last_queued_batch(&self) -> Result<(), ApplierPoolClosed> {
        let mut advanced = self.advanced.lock().await;
        let Some(FollowedBatch {
            position,
            effective_epoch,
        }) = self.source.last_queued_batch()
        else {
            return Ok(());
        };
        if advanced.is_some_and(|advanced| (position.incarnation, position.seq) <= advanced) {
            return Ok(());
        }
        self.appliers
            .advance_applied_position(&position, effective_epoch)
            .await?;
        *advanced = Some((position.incarnation, position.seq));
        Ok(())
    }
}

impl AppliedPositionSource {
    /// Returns the last batch whose frames are all queued, or `None` before the first one.
    fn last_queued_batch(&self) -> Option<FollowedBatch> {
        match self {
            Self::RoutedBatches {
                progress,
                node_id,
                incarnation,
                epoch,
            } => Some(FollowedBatch {
                position: LogPosition {
                    node_id: node_id.clone(),
                    incarnation: *incarnation,
                    seq: progress.last_routed_seq.load(Ordering::Acquire),
                },
                effective_epoch: *epoch,
            }),
            Self::FollowedBatches(followed) => followed.borrow().clone(),
        }
    }
}

struct ApplierLane {
    frame_applier: Arc<FrameApplier>,
    lane_index: usize,
    lane_count: usize,
}

impl ApplierLane {
    async fn run(self, mut receiver: mpsc::Receiver<LaneWork>, cancellation: CancellationToken) {
        loop {
            let work = tokio::select! {
                biased;
                () = cancellation.cancelled() => return,
                work = receiver.recv() => work,
            };
            let Some(work) = work else { return };
            match work {
                LaneWork::Frame(frame) => {
                    let frame_applier = self.frame_applier.clone();
                    let applied = self
                        .frame_applier
                        .blocking_work
                        .run(move || frame_applier.apply_frame(frame))
                        .await;
                    self.stop_on_task_failure(applied);
                }
                LaneWork::AdvanceAppliedPosition {
                    position,
                    epoch,
                    done,
                } => {
                    let frame_applier = self.frame_applier.clone();
                    let partitions = self.partitions();
                    let advanced = self
                        .frame_applier
                        .blocking_work
                        .run(move || {
                            frame_applier.advance_applied_position(&partitions, &position, epoch);
                        })
                        .await;
                    self.stop_on_task_failure(advanced);
                    // The waiter may have given up; nothing else observes completion.
                    let _ignored_send = done.send(());
                }
            }
        }
    }

    fn partitions(&self) -> Vec<PartitionId> {
        (self.lane_index..self.frame_applier.state.partition_count() as usize)
            .step_by(self.lane_count)
            .map(|partition| PartitionId(u16::try_from(partition).expect("partition fits u16")))
            .collect()
    }

    fn stop_on_task_failure(&self, result: Result<(), BlockingWorkFailure>) {
        if let Err(error) = result {
            tracing::error!(lane = self.lane_index, error = %error, "partition applier task failed");
            self.frame_applier
                .state
                .stop(NodeStopReason::LocalStoreFailed {
                    detail: format!("applier lane {} failed: {error}", self.lane_index),
                });
        }
    }
}

struct DecodedCommand {
    command: FlowCommand,
    context: ApplyContext,
}

struct AppliedCommand {
    command: FlowCommand,
    context: ApplyContext,
    outcome: ApplyOutcome,
    pending: Option<PendingCommand>,
}

/// A written frame and its publication, which started when its store write admission ended.
struct WrittenFrame<'a> {
    applied: AppliedFrame<'a>,
    publication: FramePublication<'a>,
}

/// A written frame's applied records and the sink they publish to.
enum AppliedFrame<'a> {
    FlowCommands {
        commands: Vec<AppliedCommand>,
        committed_commands: &'a dyn CommittedCommandSink,
    },
    ExtensionRecords {
        records: Vec<AppliedExtensionRecord>,
        extension: &'a ExtensionFrameApplier,
    },
}

/// Why a frame was not written: its partition halts, or its node stops.
pub(crate) enum FrameFailure {
    Halt(String),
    StoreFailed(String),
}

impl FrameApplier {
    fn apply_frame(&self, frame: PartitionFrame) {
        let partition = frame.partition;
        if self.state.is_partition_halted(partition) {
            self.reject_frame(&frame, None);
            return;
        }
        match self.try_apply_frame(&frame) {
            Ok(Some(written)) => {
                if let Err(reason) = self.publish(&frame, written) {
                    self.state.stop(reason);
                }
            }
            Ok(None) => {}
            Err(FrameFailure::Halt(detail)) => {
                tracing::error!(partition = partition.0, seq = frame.position.seq, detail = %detail, "partition stopped applying commands");
                self.state.halt_partition(partition);
                self.reject_frame(&frame, Some(&detail));
            }
            Err(FrameFailure::StoreFailed(detail)) => {
                self.state.stop(NodeStopReason::LocalStoreFailed { detail });
            }
        }
    }

    /// Returns `None` when the local store already contains the frame or the node stopped.
    fn try_apply_frame(
        &self,
        frame: &PartitionFrame,
    ) -> Result<Option<WrittenFrame<'_>>, FrameFailure> {
        let store: &EngineLocalStore = &self.store;
        let meta = store
            .partition_meta(frame.partition)
            .map_err(|error| FrameFailure::StoreFailed(error.to_string()))?
            .unwrap_or_else(|| PartitionMeta {
                partition: u32::from(frame.partition.0),
                search_order_index_version: SEARCH_ORDER_INDEX_VERSION,
                ..PartitionMeta::default()
            });
        if meta
            .applied
            .as_ref()
            .is_some_and(|applied| is_at_or_after(applied, &frame.position))
        {
            return Ok(None);
        }
        let mut reader = StagedStateReader::new(store);
        let (mut applied, last_command_timestamp_micros, last_behavior_version) = match &self
            .records
        {
            FrameRecordHandling::FlowCommand {
                applier,
                committed_commands,
            } => {
                let commands = self.apply_flow_commands(applier.as_ref(), frame, &mut reader)?;
                let last_command_timestamp_micros = commands
                    .iter()
                    .map(|applied| applied.command.proposed_at_micros)
                    .fold(meta.last_command_timestamp_micros, i64::max);
                let last_behavior_version = commands
                    .last()
                    .map_or(meta.last_behavior_version, |applied| {
                        applied.command.behavior_version
                    });
                let committed_commands = committed_commands.as_ref();
                let applied = AppliedFrame::FlowCommands {
                    commands,
                    committed_commands,
                };
                (
                    applied,
                    last_command_timestamp_micros,
                    last_behavior_version,
                )
            }
            FrameRecordHandling::ExtensionRecord(extension) => {
                let records = extension.apply_records(
                    &self.hasher,
                    frame,
                    &mut reader,
                    self.is_checking_replay,
                )?;
                let last_command_timestamp_micros = records
                    .iter()
                    .map(|record| record.stamp.proposed_at_micros)
                    .fold(meta.last_command_timestamp_micros, i64::max);
                // Extension records carry no behavior version.
                let applied = AppliedFrame::ExtensionRecords { records, extension };
                (
                    applied,
                    last_command_timestamp_micros,
                    meta.last_behavior_version,
                )
            }
        };
        let mut batch = reader.into_batch();
        batch
            .put_partition_meta(&PartitionMeta {
                partition: u32::from(frame.partition.0),
                applied: Some(frame.position.clone()),
                last_command_timestamp_micros,
                last_behavior_version,
                applied_epoch: frame.epoch,
                search_order_index_version: meta.search_order_index_version,
            })
            .map_err(|error| FrameFailure::StoreFailed(error.to_string()))?;
        // Recovery replays a frame skipped after the stop.
        let Some(admission) = self.state.begin_store_write() else {
            return Ok(None);
        };
        store
            .write(batch)
            .map_err(|error| FrameFailure::StoreFailed(error.to_string()))?;
        // Taken under the write admission, so `stop` cannot fail these tickets after the write.
        match &mut applied {
            AppliedFrame::FlowCommands { commands, .. } => {
                for command in commands {
                    command.pending = self.state.take_flow_command(&command.command.command_id);
                }
            }
            AppliedFrame::ExtensionRecords { records, .. } => {
                ExtensionFrameApplier::take_waiters(&self.state, records);
            }
        }
        Ok(Some(WrittenFrame {
            applied,
            publication: admission.into_publication(),
        }))
    }

    /// Applies the frame's Flow commands in order, staging each command's writes in `reader`.
    ///
    /// Returns the applied commands, or the failure that halts the partition.
    fn apply_flow_commands(
        &self,
        applier: &dyn CommandApplier,
        frame: &PartitionFrame,
        reader: &mut StagedStateReader<'_>,
    ) -> Result<Vec<AppliedCommand>, FrameFailure> {
        let commands = frame
            .records
            .iter()
            .map(|record| self.decode_command(frame.partition, record))
            .collect::<Result<Vec<_>, _>>()?;
        let mut applied = Vec::with_capacity(commands.len());
        for DecodedCommand { command, context } in commands {
            let outcome =
                self.apply_command(applier, &context, reader, &command, &frame.position)?;
            if self.is_checking_replay
                && matches!(
                    &outcome.reply.reply,
                    Some(command_reply::Reply::TimeTravel(_))
                )
            {
                self.flow_replay_diagnostics.check_time_travel_target(
                    &context,
                    reader,
                    &command,
                    &frame.position,
                )?;
            }
            reader.stage(&outcome.writes);
            if self.is_checking_replay {
                self.flow_replay_diagnostics
                    .record_semantic_point(&context, reader, &outcome, &command)?;
            }
            applied.push(AppliedCommand {
                command,
                context,
                outcome,
                pending: None,
            });
        }
        Ok(applied)
    }

    fn advance_applied_position(
        &self,
        partitions: &[PartitionId],
        position: &LogPosition,
        epoch: u64,
    ) {
        let store: &EngineLocalStore = &self.store;
        let mut batch = dexzd_storage::WriteBatch::new();
        for partition in partitions {
            if self.state.is_partition_halted(*partition) {
                continue;
            }
            let meta = match store.partition_meta(*partition) {
                Ok(meta) => meta,
                Err(error) => {
                    self.state.stop(NodeStopReason::LocalStoreFailed {
                        detail: error.to_string(),
                    });
                    return;
                }
            };
            let mut meta = meta.unwrap_or_else(|| PartitionMeta {
                partition: u32::from(partition.0),
                search_order_index_version: SEARCH_ORDER_INDEX_VERSION,
                ..PartitionMeta::default()
            });
            if meta
                .applied
                .as_ref()
                .is_some_and(|applied| is_at_or_after(applied, position))
            {
                continue;
            }
            meta.applied = Some(position.clone());
            meta.applied_epoch = epoch;
            if let Err(error) = batch.put_partition_meta(&meta) {
                self.state.stop(NodeStopReason::LocalStoreFailed {
                    detail: error.to_string(),
                });
                return;
            }
        }
        if batch.operations().is_empty() {
            return;
        }
        // Advancing past a frame skipped after the stop would lose it.
        let written = match self.state.begin_store_write() {
            Some(_store_write) => store.write(batch),
            None => return,
        };
        if let Err(error) = written {
            self.state.stop(NodeStopReason::LocalStoreFailed {
                detail: error.to_string(),
            });
        }
    }

    fn decode_command(
        &self,
        partition: PartitionId,
        record: &Bytes,
    ) -> Result<DecodedCommand, FrameFailure> {
        let record = LogRecord::decode(record.clone())
            .map_err(|error| FrameFailure::Halt(format!("undecodable log record: {error}")))?;
        let command = match record.body {
            Some(log_record::Body::Flow(command)) => command,
            Some(log_record::Body::ExtensionRecord(_)) => {
                return Err(FrameFailure::Halt(
                    "a node that applies Flow commands read an extension record".to_owned(),
                ));
            }
            None => return Err(FrameFailure::Halt("log record has no command".to_owned())),
        };
        let flow_hash = self
            .hasher
            .flow_hash(TenantId(command.tenant_id), &command.flow_id);
        let command_partition = self.hasher.partition_of(flow_hash);
        if record.partition != u32::from(partition.0) || command_partition != partition {
            return Err(FrameFailure::Halt(format!(
                "command of partition {} is in the frame of partition {}",
                command_partition.0, partition.0
            )));
        }
        Ok(DecodedCommand {
            command,
            context: ApplyContext {
                partition,
                flow_hash,
            },
        })
    }

    fn apply_command(
        &self,
        applier: &dyn CommandApplier,
        context: &ApplyContext,
        reader: &StagedStateReader<'_>,
        command: &FlowCommand,
        position: &LogPosition,
    ) -> Result<ApplyOutcome, FrameFailure> {
        let outcome = apply_catching_panics(applier, context, reader, command)?;
        if self.is_checking_replay {
            let repeated = apply_catching_panics(applier, context, reader, command)?;
            compare_repeated_apply(command, context.partition, position, &outcome, &repeated)
                .map_err(|mismatch| FrameFailure::Halt(mismatch.to_string()))?;
        }
        Ok(outcome)
    }

    /// Publishes a written frame to its sink, then to its submitters, checking each delivery.
    ///
    /// Returns the reason to stop the node with when the lease refused a delivery, even one
    /// that no submitter waited for.
    fn publish(
        &self,
        frame: &PartitionFrame,
        written: WrittenFrame<'_>,
    ) -> Result<(), NodeStopReason> {
        let WrittenFrame {
            applied,
            publication,
        } = written;
        let is_replayed = frame.epoch < self.serving_epoch;
        // Without a valid lease, live frames reach no sink; the next serving start recovers them.
        let published = match applied {
            AppliedFrame::FlowCommands {
                commands,
                committed_commands,
            } => self.publish_flow_commands(
                frame,
                commands,
                committed_commands,
                is_replayed,
                &publication,
            ),
            AppliedFrame::ExtensionRecords { records, extension } => {
                extension.publish(frame, records, is_replayed, &publication)
            }
        };
        // A sink that missed a live frame must not keep serving, even when nobody waited for it.
        match published.map_err(PublicationRefusal::stop_reason) {
            Ok(()) | Err(None) => Ok(()),
            Err(Some(reason)) => Err(reason),
        }
    }

    fn publish_flow_commands(
        &self,
        frame: &PartitionFrame,
        applied: Vec<AppliedCommand>,
        committed_commands: &dyn CommittedCommandSink,
        is_replayed: bool,
        publication: &FramePublication<'_>,
    ) -> Result<(), PublicationRefusal> {
        // The sink sees the whole frame before any proposer, so reads after a commit observe it.
        let mut resolved = Vec::new();
        let mut refusal = None;
        for AppliedCommand {
            command,
            context,
            outcome,
            pending,
        } in applied
        {
            if self.metrics_enabled.load(Ordering::Acquire) {
                self.record_committed_metrics(&command, &outcome);
            }
            let committed = CommittedCommand {
                outcome,
                position: frame.position.clone(),
            };
            if let Some(pending) = pending {
                resolved.push((pending, committed.clone()));
            }
            if refusal.is_none() {
                refusal = publication.check_delivery(is_replayed).err();
            }
            if refusal.is_none() {
                committed_commands.apply_committed(CommittedFlowCommand {
                    command,
                    context,
                    committed,
                });
            }
        }
        if refusal.is_none() {
            refusal = publication.check_delivery(is_replayed).err();
        }
        if let Some(refusal) = refusal {
            publication.fail(resolved, &refusal);
            return Err(refusal);
        }
        committed_commands.finish_frame(frame.partition, &frame.position);
        publication.acknowledge(resolved)
    }

    fn reject_frame(&self, frame: &PartitionFrame, detail: Option<&str>) {
        for record in &frame.records {
            let Ok(LogRecord {
                body: Some(body), ..
            }) = LogRecord::decode(record.clone())
            else {
                continue;
            };
            let pending = match body {
                log_record::Body::Flow(command) => self
                    .state
                    .take_flow_command(&command.command_id)
                    .map(PendingCommit::FlowCommand),
                log_record::Body::ExtensionRecord(record) => self
                    .state
                    .take_extension_record(&record.command_id)
                    .map(PendingCommit::ExtensionRecord),
            };
            if let Some(pending) = pending {
                let error = detail.map_or_else(
                    || partition_stopped_error(frame.partition),
                    |detail| CommitError::Unavailable {
                        detail: format!(
                            "partition {} stopped applying commands: {detail}",
                            frame.partition.0
                        ),
                    },
                );
                pending.fail(error);
            }
        }
    }
}

fn apply_catching_panics(
    applier: &dyn CommandApplier,
    context: &ApplyContext,
    reader: &StagedStateReader<'_>,
    command: &FlowCommand,
) -> Result<ApplyOutcome, FrameFailure> {
    match catch_unwind(AssertUnwindSafe(|| applier.apply(context, reader, command))) {
        Ok(Ok(outcome)) => Ok(outcome),
        Ok(Err(error)) => Err(FrameFailure::Halt(format!(
            "apply of command {} failed: {error}",
            hex(&command.command_id)
        ))),
        Err(_) => Err(FrameFailure::Halt(format!(
            "apply of command {} panicked",
            hex(&command.command_id)
        ))),
    }
}

/// Positions of one node order by incarnation, then seq; incarnations only increase.
fn is_at_or_after(applied: &LogPosition, position: &LogPosition) -> bool {
    (applied.incarnation, applied.seq) >= (position.incarnation, position.seq)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}
