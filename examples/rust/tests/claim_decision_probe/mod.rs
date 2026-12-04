// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//! Runs the Locked Decision Rounds Steps with RPCs that admit several events in
//! one commit, or hold the round's locks, so a test controls what arbitration sees.

use std::sync::{Condvar, LazyLock, Mutex};
use std::time::Duration;

use dex_examples_rust::control_patterns::locked_decision_rounds::{
    ClaimDecisionFlow, ClaimReview, ClaimWithdrawal, ReviewerDecision, admit_claim_withdrawal,
    admit_reviewer_decision,
};
use dex_sdk::{
    Context, Flow, HandlerResult, PersistenceSchema, Registry, Rpc, RpcList, RpcResult, SdkResult,
    StepList,
};
use serde::{Deserialize, Serialize};

pub(crate) const SUBMIT_PROBE_CLAIM_EVENTS: Rpc<Vec<ProbeClaimEvent>, Vec<String>> =
    Rpc::new("submit_probe_claim_events");
pub(crate) const SUBMIT_CLAIM_WITHDRAWAL_WHEN_RELEASED: Rpc<ClaimWithdrawal, String> =
    Rpc::new("submit_claim_withdrawal_when_released");

/// One submission of `SUBMIT_PROBE_CLAIM_EVENTS`: a withdrawal or a reviewer decision.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProbeClaimEvent {
    pub(crate) withdrawal: Option<ClaimWithdrawal>,
    pub(crate) decision: Option<ReviewerDecision>,
}

/// Lets a test hold one withdrawal RPC inside the round's locks.
pub(crate) static HELD_WITHDRAWAL_GATE: LazyLock<HeldWithdrawalGate> =
    LazyLock::new(HeldWithdrawalGate::default);

#[derive(Default)]
struct HeldWithdrawalState {
    entered: bool,
    released: bool,
}

#[derive(Default)]
pub(crate) struct HeldWithdrawalGate {
    state: Mutex<HeldWithdrawalState>,
    changed: Condvar,
}

impl HeldWithdrawalGate {
    fn enter_and_wait_for_release(&self) {
        let mut state = self.state.lock().expect("held withdrawal state lock");
        state.entered = true;
        self.changed.notify_all();
        while !state.released {
            state = self
                .changed
                .wait(state)
                .expect("held withdrawal state lock");
        }
    }

    /// Returns whether the held RPC entered its handler before the timeout.
    pub(crate) fn wait_until_entered(&self, timeout: Duration) -> bool {
        let state = self.state.lock().expect("held withdrawal state lock");
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !state.entered)
            .expect("held withdrawal state lock");
        state.entered
    }

    pub(crate) fn release(&self) {
        let mut state = self.state.lock().expect("held withdrawal state lock");
        state.released = true;
        self.changed.notify_all();
    }
}

/// Releases the held RPC when dropped, so a failed assertion never leaves the Worker blocked.
pub(crate) struct HeldWithdrawalReleaseGuard;

impl Drop for HeldWithdrawalReleaseGuard {
    fn drop(&mut self) {
        HELD_WITHDRAWAL_GATE.release();
    }
}

pub(crate) fn register_claim_decision_probe(registry: Registry) -> SdkResult<Registry> {
    registry.register(ClaimDecisionProbeFlow::default())
}

#[derive(Default)]
pub(crate) struct ClaimDecisionProbeFlow {
    claim_decision: ClaimDecisionFlow,
}

impl ClaimDecisionProbeFlow {
    fn submit_probe_claim_events(
        &self,
        context: &mut Context,
        events: Vec<ProbeClaimEvent>,
    ) -> HandlerResult<RpcResult<Vec<String>>> {
        let mut outcomes = Vec::with_capacity(events.len());
        for event in events {
            let outcome = match (event.withdrawal, event.decision) {
                (Some(withdrawal), _) => admit_claim_withdrawal(context, withdrawal)?,
                (None, Some(decision)) => admit_reviewer_decision(context, decision)?,
                (None, None) => panic!("a probe claim event names no submission"),
            };
            outcomes.push(outcome);
        }
        Ok(RpcResult::new(outcomes))
    }

    fn submit_claim_withdrawal_when_released(
        &self,
        context: &mut Context,
        withdrawal: ClaimWithdrawal,
    ) -> HandlerResult<RpcResult<String>> {
        HELD_WITHDRAWAL_GATE.enter_and_wait_for_release();
        Ok(RpcResult::new(admit_claim_withdrawal(context, withdrawal)?))
    }
}

impl Flow for ClaimDecisionProbeFlow {
    type StartInput = ClaimReview;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        self.claim_decision.steps()
    }

    fn persistence(&self) -> PersistenceSchema {
        self.claim_decision.persistence()
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(SUBMIT_PROBE_CLAIM_EVENTS, Self::submit_probe_claim_events)
            .function(
                SUBMIT_CLAIM_WITHDRAWAL_WHEN_RELEASED,
                Self::submit_claim_withdrawal_when_released,
            )
    }
}
