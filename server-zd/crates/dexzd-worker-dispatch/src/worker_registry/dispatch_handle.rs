// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use tokio::sync::{mpsc, watch};
use tokio::task::JoinHandle;

use super::DispatchEvent;

/// Receives ordered events and can request cancellation of an active Worker task.
pub struct DispatchHandle {
    pub(super) events: mpsc::Receiver<DispatchEvent>,
    pub(super) cancel: watch::Sender<bool>,
    pub(super) task: Option<JoinHandle<()>>,
    pub(super) hand_outs: Arc<HandOutRecord>,
}

impl DispatchHandle {
    /// Returns the next Worker output, assignment change, or the single final outcome, then
    /// returns `None`.
    pub async fn next(&mut self) -> Option<DispatchEvent> {
        self.events.recv().await
    }

    /// Sends cancel_task for an assigned task, then allows one second for its final frame.
    pub fn cancel(&self) {
        self.cancel.send_replace(true);
    }

    /// Returns whether a Worker may have run the task: matching enqueued a task frame on a
    /// Worker's stream, and that Worker did not decline it before running it.
    ///
    /// The answer is final once the outcome arrived or [`cancel`](Self::cancel) returned.
    pub fn is_handed_out(&self) -> bool {
        self.hand_outs.is_handed_out()
    }
}

/// Counts the task frames of one dispatch that matching enqueued and no Worker declined.
#[derive(Default)]
pub(super) struct HandOutRecord {
    undeclined_hand_outs: AtomicU32,
}

impl HandOutRecord {
    pub(super) fn record_enqueued(&self) {
        self.undeclined_hand_outs.fetch_add(1, Ordering::SeqCst);
    }

    /// Records that a Worker declined its task frame before running the task.
    pub(super) fn record_declined(&self) {
        let decrement = |count: u32| Some(count.saturating_sub(1));
        // The closure never returns `None`, so the update always succeeds.
        let _previous =
            self.undeclined_hand_outs
                .fetch_update(Ordering::SeqCst, Ordering::SeqCst, decrement);
    }

    pub(super) fn is_handed_out(&self) -> bool {
        self.undeclined_hand_outs.load(Ordering::SeqCst) > 0
    }
}

impl Drop for DispatchHandle {
    fn drop(&mut self) {
        self.cancel();
        // The dispatch task owns its one-second cancellation grace period.
        drop(self.task.take());
    }
}
