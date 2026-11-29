// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! server-zd stamps, routes, orders, and acknowledges embedding applications' extension records without decoding their payloads.

use std::any::Any;
use std::fmt;

use bytes::Bytes;
use dexzd_keyspace::FlowHash;
use dexzd_protocol::dexzd::v1::{ExtensionRecord, LogPosition, LogRecord, log_record};
use prost::Message;
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::flow_coordination::CommitError;

mod committed_record_handling;
mod extension_frame_applier;
mod extension_record_applier;
mod extension_record_sink;
#[cfg(test)]
mod extension_record_submit_tests;
mod partition_application_rows;

pub use committed_record_handling::{CommittedRecordHandling, CommittedRecordSink};
pub use extension_record_applier::{ExtensionApplied, ExtensionApplyHalt, ExtensionRecordApplier};
pub use extension_record_sink::{ExtensionRecordSink, PublishedExtensionRecord};

pub(crate) use committed_record_handling::FrameRecordHandling;
pub(crate) use extension_frame_applier::{AppliedExtensionRecord, ExtensionFrameApplier};

/// Application-defined apply result; server-zd passes it uninspected through [`ExtensionCommitted::outcome`] for the submitter to downcast.
pub type ExtensionRecordOutcome = Box<dyn Any + Send>;

/// Server-stamped envelope values used during apply to order records and identify waiting submitters.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExtensionStamp {
    /// Epoch of the node that stamped the record.
    pub epoch: u64,
    /// UUIDv7 that server-zd minted for the record.
    pub command_id: Uuid,
    /// Stamping wall clock in microseconds; strictly increasing within a partition.
    pub proposed_at_micros: i64,
    /// [`dexzd_keyspace::PartitionHasher`] hash of the record's routing key; it selects the
    /// partition.
    pub routing_hash: FlowHash,
}

/// An extension record that is committed and applied to the local store.
pub struct ExtensionCommitted {
    /// Log batch that holds the record.
    pub position: LogPosition,
    /// The values server-zd stamped on the record.
    pub stamp: ExtensionStamp,
    /// What the embedding application's apply returned for the record.
    pub outcome: ExtensionRecordOutcome,
}

impl fmt::Debug for ExtensionCommitted {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ExtensionCommitted")
            .field("position", &self.position)
            .field("stamp", &self.stamp)
            .finish_non_exhaustive()
    }
}

/// Resolves once a submitted extension record is committed and applied to the local store.
#[derive(Debug)]
pub struct ExtensionCommitTicket {
    receiver: oneshot::Receiver<Result<ExtensionCommitted, CommitError>>,
}

/// Producer side of an [`ExtensionCommitTicket`], held by the commit pipeline.
#[derive(Debug)]
pub(crate) struct ExtensionCommitTicketSender {
    sender: oneshot::Sender<Result<ExtensionCommitted, CommitError>>,
}

impl ExtensionCommitTicket {
    pub(crate) fn new_pair() -> (ExtensionCommitTicketSender, Self) {
        let (sender, receiver) = oneshot::channel();
        (ExtensionCommitTicketSender { sender }, Self { receiver })
    }

    /// Waits for the committed record and outcome, a pipeline error, or [`CommitError::NodeStopping`] if dropped unresolved.
    pub async fn wait(self) -> Result<ExtensionCommitted, CommitError> {
        match self.receiver.await {
            Ok(result) => result,
            Err(_) => Err(CommitError::NodeStopping {
                detail: "commit pipeline dropped the extension commit ticket".to_owned(),
            }),
        }
    }
}

impl ExtensionCommitTicketSender {
    /// Returns true when the submitter dropped its ticket; a later drop is not seen.
    pub(crate) fn is_waiter_gone(&self) -> bool {
        self.sender.is_closed()
    }

    /// Resolves the ticket. A ticket whose waiter is gone is resolved silently.
    pub(crate) fn resolve(self, result: Result<ExtensionCommitted, CommitError>) {
        // Nobody waits; dropping the result also drops its outcome.
        if self.sender.send(result).is_err() {
            tracing::trace!("extension commit ticket waiter is gone");
        }
    }
}

/// Why [`crate::CommandCommitter::submit_extension_record`] enqueued nothing.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[non_exhaustive]
pub enum ExtensionSubmitError {
    /// The stamped record would exceed the largest record the node can commit. Never retry it.
    #[error(
        "extension record of up to {record_bytes} encoded bytes exceeds the limit of {limit_bytes} bytes"
    )]
    RecordTooLarge {
        /// Largest encoded size the record can have once stamped.
        record_bytes: usize,
        /// The smaller of the log's record limit and the node's unapplied byte budget.
        limit_bytes: usize,
    },
    /// The node commits Flow commands, so it accepts no extension record.
    #[error("the node commits Flow commands, so it accepts no extension record")]
    WrongRecordKind,
    /// The same failures as a Flow command submission.
    #[error(transparent)]
    Commit(#[from] CommitError),
}

/// Which kind of log record a node commits. Fixed when the node starts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommittedRecordKind {
    /// Flow commands of server-zd itself.
    FlowCommand,
    /// Extension records of an embedding application.
    ExtensionRecord,
}

/// Returns the maximum stamped `LogRecord` encoding length for `payload`, covering every possible stamp.
pub(crate) fn largest_stamped_extension_record_bytes(payload: &Bytes) -> usize {
    LogRecord {
        partition: u32::MAX,
        body: Some(log_record::Body::ExtensionRecord(ExtensionRecord {
            epoch: u64::MAX,
            command_id: vec![u8::MAX; 16],
            // Negative varints take the full ten bytes.
            proposed_at_micros: -1,
            routing_hash: u64::MAX,
            payload: payload.clone(),
        })),
    }
    .encoded_len()
}
