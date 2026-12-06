// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Tells Worker dispatch that every caller of a dispatch left.

use std::fmt;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::Notify;

/// Closes once every caller of a dispatch left; no task frame is enqueued after it closes.
///
/// Matching holds its lock through the enqueue, so a close waits for an enqueue in progress.
#[derive(Clone, Default)]
pub struct DispatchCallerGate {
    inner: Arc<DispatchCallerGateInner>,
}

#[derive(Default)]
struct DispatchCallerGateInner {
    state: Mutex<CallerGateState>,
    closed: Notify,
    /// Closes the gate as its lock is taken for this many more times; zero never does.
    #[cfg(test)]
    closing_lock_countdown_for_test: std::sync::atomic::AtomicUsize,
}

#[derive(Default)]
pub(crate) struct CallerGateState {
    pub(crate) is_closed: bool,
}

impl DispatchCallerGate {
    /// Creates an open gate.
    pub fn new() -> Self {
        Self::default()
    }

    /// Closes the gate; once this returns, matching hands the task to no Worker.
    pub fn close(&self) {
        self.lock_state().is_closed = true;
        self.inner.closed.notify_waiters();
    }

    /// Returns whether the gate is closed.
    pub fn is_closed(&self) -> bool {
        self.lock_state().is_closed
    }

    /// Completes once the gate is closed.
    pub async fn wait_until_closed(&self) {
        loop {
            let closed = self.inner.closed.notified();
            tokio::pin!(closed);
            // Registers before the check, so a close in between still wakes this wait.
            closed.as_mut().enable();
            if self.is_closed() {
                return;
            }
            closed.await;
        }
    }

    pub(crate) fn lock_state(&self) -> MutexGuard<'_, CallerGateState> {
        #[cfg_attr(
            not(test),
            expect(unused_mut, reason = "only tests close the gate here")
        )]
        let mut state = self
            .inner
            .state
            .lock()
            .expect("dispatch caller gate lock poisoned");
        #[cfg(test)]
        self.count_down_closing_lock_for_test(&mut state);
        state
    }

    /// Makes the `lock_count`-th lock from now close the gate, as a racing last caller would.
    #[cfg(test)]
    pub(crate) fn close_on_lock_for_test(&self, lock_count: usize) {
        self.inner
            .closing_lock_countdown_for_test
            .store(lock_count, std::sync::atomic::Ordering::SeqCst);
    }

    /// Returns whether another thread holds the gate's lock, so a close would wait.
    #[cfg(test)]
    pub(crate) fn is_locked_for_test(&self) -> bool {
        self.inner.state.try_lock().is_err()
    }

    #[cfg(test)]
    fn count_down_closing_lock_for_test(&self, state: &mut CallerGateState) {
        use std::sync::atomic::Ordering;
        let countdown = &self.inner.closing_lock_countdown_for_test;
        let remaining = countdown.load(Ordering::SeqCst);
        if remaining == 0 {
            return;
        }
        countdown.store(remaining - 1, Ordering::SeqCst);
        if remaining == 1 {
            state.is_closed = true;
        }
    }
}

impl fmt::Debug for DispatchCallerGate {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("DispatchCallerGate")
            .finish_non_exhaustive()
    }
}

impl PartialEq for DispatchCallerGate {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }
}
