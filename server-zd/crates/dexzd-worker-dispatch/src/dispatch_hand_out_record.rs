// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Records whether a Worker may have run a dispatched task.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

/// Counts one dispatch's task frames enqueued for a Worker and not declined; callers share it.
#[derive(Clone, Default)]
pub struct DispatchHandOutRecord {
    undeclined_hand_outs: Arc<AtomicU32>,
}

impl DispatchHandOutRecord {
    /// Creates a record of no hand-out.
    pub fn new() -> Self {
        Self::default()
    }

    /// Records one task frame enqueued for a Worker; only the enqueue that hands out the task calls it.
    pub fn record_hand_out(&self) {
        self.undeclined_hand_outs.fetch_add(1, Ordering::SeqCst);
    }

    /// Revokes one hand-out whose Worker declined the task before running it.
    pub(crate) fn record_declined(&self) {
        let decrement = |count: u32| Some(count.saturating_sub(1));
        // The closure never returns `None`, so the update always succeeds.
        let _previous =
            self.undeclined_hand_outs
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, decrement);
    }

    /// Returns whether a Worker may have run the task.
    ///
    /// `false` proves that no Worker ran it so far. Once the dispatch is cancelled, the answer can
    /// only change from `true` to `false`; it is final when the dispatch ends.
    pub fn is_handed_out(&self) -> bool {
        self.undeclined_hand_outs.load(Ordering::SeqCst) > 0
    }
}

impl fmt::Debug for DispatchHandOutRecord {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DispatchHandOutRecord")
            .field("is_handed_out", &self.is_handed_out())
            .finish()
    }
}

/// Two records are equal when they are the same record.
impl PartialEq for DispatchHandOutRecord {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.undeclined_hand_outs, &other.undeclined_hand_outs)
    }
}
