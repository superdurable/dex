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

//! Runnable Rust examples for Dex Flows, Steps, and application patterns.

pub mod control_patterns;
pub mod data_storage;
pub mod patterns;
pub mod primitives;
pub mod production;
pub mod products;
pub mod server;
pub mod shared;
pub mod workflow_patterns;

use std::sync::Arc;

use dex_sdk::{Client, Registry, SdkResult};

use crate::data_storage::entity_flow::FakeAccountArchive;
use crate::patterns::polling::FakeJobService;
use crate::products::customer_refund::refund_flow::CustomerRefundFlow;

pub const PRODUCT_FLOW_TYPES: [&str; 9] = [
    "MoneyTransferFlow",
    "OrderProcessingFlow",
    "OrchestrationFlow",
    "DealDSLFlow",
    "EngagementFlow",
    "SubscriptionFlow",
    "UserOnboardingFlow",
    "JobPostingFlow",
    "CustomerRefundFlow",
];

pub const PATTERN_FLOW_TYPES: [&str; 24] = [
    "CronScheduleFlow",
    "DrainInternalChannelFlow",
    "DrainingExternalChannelFlow",
    "RecordBackfillFlow",
    "ManualRecoveryFlow",
    "StaticParallelStepsFlow",
    "DynamicParallelStepsFlow",
    "AwaitParallelStepsFlow",
    "FirstWinParallelStepsFlow",
    "ExampleSubFlow",
    "BasicParentFlow",
    "AdvancedLongLiveParentFlow",
    "AdvancedShortLiveParentFlow",
    "SubmitRequestFlow",
    "PollingFlow",
    "PollingWithTimerFlow",
    "FailureRecoveryFlow",
    "ReminderFlow",
    "InactivenessTrackerFlow",
    "UserProfileFlow",
    "ChunkedSubscriberFlow",
    "CustomerDirectoryFlow",
    "FlowGracefulTimeout",
    "WaitForStepCompletionFlow",
];

/// Control-structure pattern Flows, one per Design pattern page.
pub const CONTROL_PATTERN_FLOW_TYPES: [&str; 9] = [
    "OfferResponseFlow",
    "ContractEditFlow",
    "ClaimDecisionFlow",
    "CreditCheckFlow",
    "LoanApplicationFlow",
    "OrderFulfillmentFlow",
    "ShipmentFlow",
    "ExpenseReimbursementFlow",
    "SupportTicketConversationFlow",
];

/// Data Storage pattern Flows, one per Design pattern page.
pub const DATA_STORAGE_PATTERN_FLOW_TYPES: [&str; 1] = ["CustomerAccountFlow"];

/// Workflow Patterns Flows, in `examples/workflow-patterns-mapping.md` group order.
pub const WORKFLOW_PATTERN_FLOW_TYPES: [&str; 36] = [
    "SequenceFlow",
    "ParallelSplitSynchronizationFlow",
    "ExclusiveChoiceSimpleMergeFlow",
    "MultiChoiceSynchronizingMergeFlow",
    "MultiMergeFlow",
    "GeneralSynchronizingMergeFlow",
    "StructuredPartialJoinFlow",
    "BlockingPartialJoinFlow",
    "CancellingPartialJoinFlow",
    "GeneralizedAndJoinFlow",
    "ThreadSplitMergeFlow",
    "MultipleInstancesWithoutSynchronizationFlow",
    "DesignTimeMultipleInstancesFlow",
    "RunTimeMultipleInstancesFlow",
    "NoPriorKnowledgeMultipleInstancesFlow",
    "StaticPartialJoinForMultipleInstancesFlow",
    "CancellingPartialJoinForMultipleInstancesFlow",
    "DynamicPartialJoinForMultipleInstancesFlow",
    "DeferredChoiceFlow",
    "InterleavedParallelRoutingFlow",
    "MilestoneFlow",
    "CriticalSectionFlow",
    "InterleavedRoutingFlow",
    "CancelTaskFlow",
    "CancelCaseFlow",
    "BackgroundCheckFlow",
    "CancelRegionFlow",
    "CancelMultipleInstanceTaskFlow",
    "CompleteMultipleInstanceTaskFlow",
    "ArbitraryCyclesFlow",
    "StructuredLoopFlow",
    "FactorialRecursionFlow",
    "ImplicitTerminationFlow",
    "ExplicitTerminationFlow",
    "TransientTriggerFlow",
    "PersistentTriggerFlow",
];

pub fn create_example_registry(
    polling_jobs: Arc<FakeJobService>,
    customer_refund_flow: CustomerRefundFlow,
) -> SdkResult<Registry> {
    products::register(Registry::new(), customer_refund_flow)
        .and_then(|registry| patterns::register(registry, polling_jobs))
        .and_then(control_patterns::register)
        .and_then(data_storage::register)
        .and_then(primitives::register)
        .and_then(workflow_patterns::register)
}

pub fn create_worker_registry(
    client: Arc<Client>,
    polling_jobs: Arc<FakeJobService>,
    customer_refund_flow: CustomerRefundFlow,
    account_archive: Arc<FakeAccountArchive>,
) -> SdkResult<Registry> {
    products::register(Registry::new(), customer_refund_flow)
        .and_then(|registry| patterns::register_worker(registry, Arc::clone(&client), polling_jobs))
        .and_then(|registry| control_patterns::register_worker(registry, Arc::clone(&client)))
        .and_then(|registry| data_storage::register_worker(registry, account_archive))
        .and_then(primitives::register)
        .and_then(|registry| workflow_patterns::register_worker(registry, client))
}
