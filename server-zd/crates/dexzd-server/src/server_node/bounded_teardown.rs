// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//! Shutdown steps that each run within their own budget.

use std::fmt::Display;
use std::future::Future;
use std::time::Duration;

use dexzd_engine::{EngineStartError, NodeStopReason};
use tokio::time::Instant;

use super::{EFFECT_TASKS_STOP_BUDGET, ServerNodeStartupParts, stop_rpc_tasks};
use crate::ServerError;

/// Runs shutdown steps with separate budgets, so a stalled step never skips the engine's lease release.
pub(super) struct BoundedTeardown {
    started: Instant,
    incomplete_steps: Vec<String>,
}

impl BoundedTeardown {
    /// Starts a teardown now; [`BoundedTeardown::remaining_budget`] counts from this moment.
    pub(super) fn start() -> Self {
        Self {
            started: Instant::now(),
            incomplete_steps: Vec::new(),
        }
    }

    /// Returns what is left of `total` since the teardown started, and never less than `minimum`.
    pub(super) fn remaining_budget(&self, total: Duration, minimum: Duration) -> Duration {
        total.saturating_sub(self.started.elapsed()).max(minimum)
    }

    /// Runs `step` and abandons it after `budget`.
    pub(super) async fn run(
        &mut self,
        name: &'static str,
        budget: Duration,
        step: impl Future<Output = ()>,
    ) {
        if tokio::time::timeout(budget, step).await.is_err() {
            self.record_overrun(name, budget);
        }
    }

    /// Runs a fallible `step`, abandons it after `budget`, and records its failure.
    pub(super) async fn run_fallible<E: Display>(
        &mut self,
        name: &'static str,
        budget: Duration,
        step: impl Future<Output = Result<(), E>>,
    ) -> bool {
        match tokio::time::timeout(budget, step).await {
            Ok(Ok(())) => true,
            Ok(Err(error)) => {
                self.record_failure(name, &error);
                false
            }
            Err(_) => {
                self.record_overrun(name, budget);
                false
            }
        }
    }

    /// Records a step that its owner abandoned after `budget`.
    pub(super) fn record_overrun(&mut self, name: &'static str, budget: Duration) {
        tracing::error!(
            step = name,
            budget_milliseconds = budget.as_millis(),
            "a shutdown step did not finish within its budget; abandoning it"
        );
        self.incomplete_steps.push(format!(
            "{name} exceeded its {} ms budget",
            budget.as_millis()
        ));
    }

    fn record_failure(&mut self, name: &'static str, error: &dyn Display) {
        tracing::error!(step = name, %error, "a shutdown step failed");
        self.incomplete_steps
            .push(format!("{name} failed: {error}"));
    }

    /// Returns how serving ended.
    ///
    /// Returns `outcome` when it is an error or every step finished, and
    /// [`ServerError::ShutdownIncomplete`] when serving ended normally but a step was abandoned or
    /// failed.
    pub(super) fn finish(self, outcome: Result<(), ServerError>) -> Result<(), ServerError> {
        if outcome.is_err() || self.incomplete_steps.is_empty() {
            return outcome;
        }
        Err(ServerError::ShutdownIncomplete {
            steps: self.incomplete_steps.join(", "),
        })
    }
}

/// How a cancelled start waits for the effect tasks it started.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CancelledStartEffectsWait {
    /// Abandons them after their budget; only a process that exits next may choose this.
    AbandonAfterBudget,
    /// Waits until they stop, so this process can open the local store again.
    UntilStopped,
}

impl CancelledStartEffectsWait {
    /// Returns this wait for a cancelled start, and [`Self::UntilStopped`] for a start that failed.
    pub(super) fn for_ended_start(self, is_cancelled: bool) -> Self {
        if is_cancelled {
            self
        } else {
            Self::UntilStopped
        }
    }
}

/// Returns whether `error` ended a start that cancellation stopped.
///
/// Returns `true` when cancellation was requested and the engine stopped for shutdown, also when
/// releasing the lease then failed. Returns `false` for every other start error, even when a
/// cancellation arrived after it.
pub(super) fn is_cancelled_start_error(
    error: &EngineStartError,
    is_cancellation_requested: bool,
) -> bool {
    let start = match error {
        EngineStartError::FailedStartLeaseRelease { start, .. } => start.as_ref(),
        other => other,
    };
    is_cancellation_requested
        && matches!(
            start,
            EngineStartError::Stopped {
                reason: NodeStopReason::Shutdown
            }
        )
}

/// Stops what the hooks factory started when the engine start ended without serving.
pub(super) async fn stop_startup_parts(parts: Option<ServerNodeStartupParts>) {
    if let Some(parts) = parts {
        parts.registry.close_long_polls();
        stop_rpc_tasks(&parts.registry).await;
        parts.effect_tasks.shutdown().await;
    }
}

/// Stops what the hooks factory started when the start ended without serving, waiting as `wait` says.
///
/// Returns `Ok(())` when every effect task stopped, and [`ServerError::ShutdownIncomplete`] when
/// [`CancelledStartEffectsWait::AbandonAfterBudget`] abandoned them after
/// [`EFFECT_TASKS_STOP_BUDGET`]. Abandoned tasks may still hold the local store.
pub(super) async fn stop_ended_startup_parts(
    parts: Option<ServerNodeStartupParts>,
    wait: CancelledStartEffectsWait,
) -> Result<(), ServerError> {
    if wait == CancelledStartEffectsWait::UntilStopped {
        stop_startup_parts(parts).await;
        return Ok(());
    }
    let Some(parts) = parts else {
        return Ok(());
    };
    parts.registry.close_long_polls();
    stop_rpc_tasks(&parts.registry).await;
    let mut teardown = BoundedTeardown::start();
    let stopped = parts.effect_tasks.shutdown();
    #[cfg(test)]
    let stopped = super::startup_cancellation_tests::stall_when_requested(stopped);
    teardown
        .run("effect tasks", EFFECT_TASKS_STOP_BUDGET, stopped)
        .await;
    teardown.finish(Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn a_stalled_step_is_abandoned_and_later_steps_still_run() {
        let mut teardown = BoundedTeardown::start();
        teardown
            .run(
                "effect tasks",
                Duration::from_secs(1),
                std::future::pending(),
            )
            .await;
        let mut is_engine_stopped = false;
        teardown
            .run("engine", Duration::from_secs(1), async {
                is_engine_stopped = true;
            })
            .await;
        assert!(
            is_engine_stopped,
            "the engine step runs after a stalled step"
        );
        assert!(matches!(
            teardown.finish(Ok(())),
            Err(ServerError::ShutdownIncomplete { steps })
                if steps == "effect tasks exceeded its 1000 ms budget"
        ));
    }

    #[tokio::test(start_paused = true)]
    async fn finished_steps_keep_the_serving_outcome() {
        let mut teardown = BoundedTeardown::start();
        teardown
            .run("engine", Duration::from_secs(1), async {})
            .await;
        assert!(teardown.finish(Ok(())).is_ok());
        let mut stalled = BoundedTeardown::start();
        stalled.record_overrun("engine", Duration::from_secs(1));
        assert!(matches!(
            stalled.finish(Err(ServerError::ServingTaskFailed {
                detail: "lost".to_owned()
            })),
            Err(ServerError::ServingTaskFailed { .. })
        ));
    }
}
