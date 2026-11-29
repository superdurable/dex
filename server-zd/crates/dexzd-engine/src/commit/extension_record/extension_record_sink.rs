// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::fmt;

use dexzd_keyspace::PartitionId;
use dexzd_protocol::dexzd::v1::LogPosition;

use crate::commit::extension_record::{ExtensionRecordOutcome, ExtensionStamp};

/// Receives each written frame of extension records before their submitters do; see the crate README.
pub trait ExtensionRecordSink: Send + Sync + 'static {
    /// Publishes one frame in log order; never blocks or submits. `is_replayed` marks frames of an earlier epoch.
    fn publish_frame(
        &self,
        partition: PartitionId,
        position: &LogPosition,
        is_replayed: bool,
        records: &[PublishedExtensionRecord],
    );
}

/// One applied extension record of a published frame.
pub struct PublishedExtensionRecord {
    /// The values server-zd stamped on the record.
    pub stamp: ExtensionStamp,
    /// The applier's outcome; server-zd moves it to the waiting ticket after publishing.
    pub outcome: ExtensionRecordOutcome,
    /// Whether a submitter of this process still held the record's ticket when the frame was
    /// published.
    ///
    /// It is a momentary observation: the submitter may drop its ticket right after. A replayed
    /// record has no waiter.
    pub has_waiter: bool,
}

impl fmt::Debug for PublishedExtensionRecord {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("PublishedExtensionRecord")
            .field("stamp", &self.stamp)
            .field("has_waiter", &self.has_waiter)
            .finish_non_exhaustive()
    }
}
