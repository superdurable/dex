// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::fmt;

use dexzd_apply::{FlowStateReader, StateWrite};
use dexzd_keyspace::PartitionId;

use crate::commit::extension_record::{ExtensionRecordOutcome, ExtensionStamp};

/// Applies an embedding application's extension records; see the crate README's calling contract.
///
/// Records carry no application version. A serving node writes only the version that
/// [`crate::CommandCommitter::application_version`] returns, and only
/// [`crate::EngineNode::seal_for_application_version`] changes it. After a seal, a starting or
/// taking-over node whose store lacks records from before the seal restores a snapshot instead
/// of replaying them. A hot standby
/// still follows the log through a seal, so a binary whose `supported_versions` holds several
/// versions must tell them apart from the payload.
pub trait ExtensionRecordApplier: Send + Sync + 'static {
    /// Applies one extension record to committed state plus the writes staged before it.
    ///
    /// The result depends only on `partition`, `stamp`, `payload`, and the rows of `partition`
    /// that earlier records wrote.
    ///
    /// Every replica and every replay must compute the same writes.
    ///
    /// `state` refuses reads outside the partition's Flow-scoped keys and partition indexes.
    /// It also refuses reads of partition or node metadata.
    ///
    /// A refused read halts the partition even when apply ignores its error.
    ///
    /// A point read needs a whole Flow hash or partition number.
    ///
    /// A range read may use any bounds that hold only this partition's keys; server-zd cuts it
    /// to them.
    ///
    /// A failed read of the local store stops the node, even when apply ignores its error.
    ///
    /// The next serving start applies the frame again.
    ///
    /// Every write must stay in the partition's rows and use a reserved tag or index kind:
    /// [`dexzd_keyspace::EMBEDDING_APPLICATION_KEY_TAGS`] or
    /// [`dexzd_keyspace::EMBEDDING_APPLICATION_INDEX_KINDS`].
    ///
    /// A range deletion stays under one Flow hash or the partition's indexes.
    ///
    /// An empty range deletion is dropped. Any other write halts the partition.
    ///
    /// Returns the record's writes and outcome. Returns [`ExtensionApplyHalt`] when the record
    /// or state breaks an invariant; the partition then stops applying.
    fn apply_record(
        &self,
        partition: PartitionId,
        stamp: &ExtensionStamp,
        payload: &[u8],
        state: &dyn FlowStateReader,
    ) -> Result<ExtensionApplied, ExtensionApplyHalt>;
}

/// What applying one extension record wrote and returned.
pub struct ExtensionApplied {
    /// Writes that commit atomically with the record's frame.
    pub writes: Vec<StateWrite>,
    /// Opaque to server-zd; the sink reads it and the submitter downcasts it.
    pub outcome: ExtensionRecordOutcome,
}

impl fmt::Debug for ExtensionApplied {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ExtensionApplied")
            .field("writes", &self.writes)
            .finish_non_exhaustive()
    }
}

/// An extension record that must stop its partition from applying.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{detail}")]
pub struct ExtensionApplyHalt {
    /// Which invariant failed, for the partition's halt log.
    pub detail: String,
}
