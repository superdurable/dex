# Copyright (c) 2022-2026 Super Durable, Inc.
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

from __future__ import annotations

import asyncio
import logging
from typing import Any, Callable

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    Flow,
    Registry,
    WorkerOptions,
    open_blob_cache,
)
from dex_connectors import slack

from dex_examples.config import ExamplesConfig
from dex_examples.patterns.cancel_case.credit_check_flow import CreditCheckFlow
from dex_examples.patterns.cancel_case.loan_application_flow import (
    LoanApplicationFlow,
)
from dex_examples.patterns.child_flows_business_identity.order_fulfillment_flow import (
    OrderFulfillmentFlow,
    ShipmentFlow,
)
from dex_examples.patterns.control_long_running_work.record_backfill_flow import (
    RecordBackfillFlow,
)
from dex_examples.patterns.critical_section.contract_edit_flow import (
    ContractEditFlow,
)
from dex_examples.patterns.cron.cron_schedule_flow import CronScheduleFlow
from dex_examples.patterns.deferred_choice.offer_response_flow import (
    OfferResponseFlow,
)
from dex_examples.patterns.drain_channels.internal.drain_internal_channels_flow import (
    DrainInternalChannelFlow,
)
from dex_examples.patterns.drain_channels.external_publishing.draining_channel_flow import (
    DrainingExternalChannelFlow,
)
from dex_examples.patterns.entity_flow.account_archive import FakeAccountArchive
from dex_examples.patterns.entity_flow.customer_account_flow import (
    CustomerAccountFlow,
)
from dex_examples.patterns.entity_store.user_profile_flow import UserProfileFlow
from dex_examples.patterns.hash_partitioned_attribute_map.customer_directory_flow import (
    CustomerDirectoryFlow,
)
from dex_examples.patterns.intervention.manual_recovery_flow import (
    ManualRecoveryFlow,
)
from dex_examples.patterns.locked_decision_rounds.claim_decision_flow import (
    ClaimDecisionFlow,
)
from dex_examples.patterns.parallel.await_parallel_steps_flow import (
    AwaitParallelStepsFlow,
)
from dex_examples.patterns.parallel.dynamic_parallel_steps_flow import (
    DynamicParallelStepsFlow,
)
from dex_examples.patterns.parallel.first_win_parallel_steps_flow import (
    FirstWinParallelStepsFlow,
)
from dex_examples.patterns.parallel.static_parallel_steps_flow import (
    StaticParallelStepsFlow,
)
from dex_examples.patterns.parallel_subflows.advanced_long_live_parent_flow import (
    AdvancedLongLiveParentFlow,
)
from dex_examples.patterns.parallel_subflows.advanced_short_live_parent_flow import (
    AdvancedShortLiveParentFlow,
)
from dex_examples.patterns.parallel_subflows.basic_parent_flow import BasicParentFlow
from dex_examples.patterns.parallel_subflows.example_subflow import (
    ExampleSubFlow as ParallelExampleSubFlow,
)
from dex_examples.patterns.parallel_subflows.submit_request_flow import (
    SubmitRequestFlow,
)
from dex_examples.patterns.parallel_subflows.wait_for_half_parent_flow import (
    WaitForHalfParentFlow,
)
from dex_examples.patterns.polling.job_service import FakeJobService
from dex_examples.patterns.polling.polling_flow import PollingFlow
from dex_examples.patterns.polling_with_timer.polling_with_timer_flow import (
    PollingWithTimerFlow,
)
from dex_examples.patterns.fail_fast.expense_reimbursement_flow import (
    ExpenseReimbursementFlow,
)
from dex_examples.patterns.fail_fast.payment_provider import FakePaymentProvider
from dex_examples.patterns.recovery.failure_recovery_flow import FailureRecoveryFlow
from dex_examples.patterns.reminders.reminder_flow import ReminderFlow
from dex_examples.patterns.sequentially_chunked_attribute_map.chunked_subscriber_flow import (
    ChunkedSubscriberFlow,
)
from dex_examples.patterns.inactiveness_tracker_timer.inactiveness_tracker_flow import (
    InactivenessTrackerFlow,
)
from dex_examples.patterns.inbound_event_loop.support_ticket_flow import (
    SupportTicketConversationFlow,
)
from dex_examples.patterns.resource_control.controller_flow import ControllerFlow
from dex_examples.patterns.resource_control.processing_flow import ProcessingFlow
from dex_examples.patterns.shared.service_dependency import ServiceDependency
from dex_examples.patterns.timeout.flow_graceful_timeout import FlowGracefulTimeout
from dex_examples.patterns.wait_for_step_completion.wait_for_step_completion_flow import (
    WaitForStepCompletionFlow,
)
from dex_examples.patterns.workflow_patterns.workflow_pattern_flows import (
    WorkflowPatternFlows,
)
from dex_examples.primitives.attribute.attribute_flow import AttributeFlow
from dex_examples.primitives.channel.channel_flow import ChannelFlow
from dex_examples.primitives.client_apis.client_apis_flow import ClientApisFlow
from dex_examples.primitives.custom_retry.custom_retry_flow import CustomRetryFlow
from dex_examples.primitives.flow.example_flow import ExampleFlow
from dex_examples.primitives.durability.durability_flow import DurabilityFlow
from dex_examples.primitives.heartbeat.heartbeat_flow import HeartbeatFlow
from dex_examples.primitives.options_override.options_override_flow import (
    OptionsOverrideFlow,
)
from dex_examples.primitives.proceed_on_wait_failure.proceed_on_wait_failure_flow import (
    ProceedOnWaitFailureFlow,
)
from dex_examples.primitives.rpc.rpc_flow import RpcFlow
from dex_examples.primitives.rpc_canceling_steps.report_generation_flow import (
    ReportGenerationFlow,
)
from dex_examples.primitives.step.retry_flow import RetryFlow
from dex_examples.primitives.step.step_flow import StepFlow
from dex_examples.primitives.step_execution_local.step_execution_local_flow import (
    StepExecutionLocalFlow,
)
from dex_examples.primitives.step_decision.step_decision_flow import StepDecisionFlow
from dex_examples.primitives.stream.stream_flow import StreamFlow
from dex_examples.primitives.subflow.child_flow import SubFlowChildFlow
from dex_examples.primitives.subflow.parent_flow import SubFlowParentFlow
from dex_examples.primitives.timer.timer_flow import TimerFlow
from dex_examples.primitives.wait_types.wait_types_flow import WaitTypesFlow
from dex_examples.products.ai_agent.ai_agent_session import (
    build_ai_agent_session_flow,
    load_mcp_servers,
)
from dex_examples.products.customer_refund.refund_settings import new_refund_flow
from dex_examples.products.deal_dsl.deal_dsl_flow import DealDSLFlow
from dex_examples.products.refund_durable_timers.bank_settlement_service import (
    FakeBankSettlementService,
)
from dex_examples.products.refund_durable_timers.notification_service import (
    FakeNotificationService,
)
from dex_examples.products.refund_durable_timers.payment_provider import (
    FakePaymentProvider as FakeRefundPaymentProvider,
)
from dex_examples.products.refund_durable_timers.refund_timers_flow import (
    RefundDurableTimersFlow,
)
from dex_examples.products.engagement.engagement_flow import EngagementFlow
from dex_examples.products.job_post.job_post_flow import JobPostingFlow
from dex_examples.products.microservices.orchestration_flow import OrchestrationFlow
from dex_examples.products.money_transfer.money_transfer_flow import MoneyTransferFlow
from dex_examples.products.order_processing.order_processing_flow import (
    OrderProcessingFlow,
)
from dex_examples.products.signup.user_signup_flow import UserOnboardingFlow
from dex_examples.products.subscription.subscription_flow import SubscriptionFlow
from dex_examples.shared.my_dependency_service import MyDependencyService
from dex_examples.shared.worker_options import (
    PULL_REGISTRATION_TIMEOUT_SECONDS,
    new_example_pull_worker_options,
)


class ExampleApp:
    def __init__(
        self, config: ExamplesConfig, ai_agent_slack_connection: slack.Connection | None = None
    ) -> None:
        """Builds every example; ``ai_agent_slack_connection`` gives the AI Agent Slack tools.

        The caller owns ``ai_agent_slack_connection`` and closes it after ``close``.
        """
        self.config = config
        self._client: AsyncClient | None = None
        client_provider: Callable[[], AsyncClient] = self.require_client

        service = MyDependencyService()
        pattern_service = ServiceDependency()

        self.money_transfer = MoneyTransferFlow(service)
        self.order_processing = OrderProcessingFlow(service)
        # The shared server always runs the normal billing mode.
        self.customer_refund = new_refund_flow("normal", config.customer_refund_ledger_path)
        self.refund_timers_payment = FakeRefundPaymentProvider()
        self.refund_timers_bank = FakeBankSettlementService()
        self.refund_timers_notifications = FakeNotificationService()
        self.refund_durable_timers = RefundDurableTimersFlow(
            self.refund_timers_payment,
            self.refund_timers_bank,
            self.refund_timers_notifications,
        )
        self.orchestration = OrchestrationFlow(service)
        self.engagement = EngagementFlow(service)
        self.subscription = SubscriptionFlow(service)
        self.user_onboarding = UserOnboardingFlow(service)
        self.job_post = JobPostingFlow(service)
        self.deal_dsl = DealDSLFlow()

        self.cron_schedule = CronScheduleFlow()
        self.drain_internal = DrainInternalChannelFlow(pattern_service)
        self.drain_external = DrainingExternalChannelFlow()
        self.record_backfill = RecordBackfillFlow()
        self.manual_recovery = ManualRecoveryFlow()
        self.static_parallel = StaticParallelStepsFlow()
        self.dynamic_parallel = DynamicParallelStepsFlow()
        self.await_parallel = AwaitParallelStepsFlow()
        self.first_win_parallel = FirstWinParallelStepsFlow()
        self.parallel_subflow_child = ParallelExampleSubFlow()
        self.basic_subflows = BasicParentFlow(self.parallel_subflow_child)
        self.wait_for_half_subflows = WaitForHalfParentFlow(
            client_provider, self.parallel_subflow_child
        )
        self.long_live_subflows = AdvancedLongLiveParentFlow(
            self.parallel_subflow_child
        )
        self.short_live_subflows = AdvancedShortLiveParentFlow(
            self.parallel_subflow_child
        )
        self.submit_subflow_request = SubmitRequestFlow(
            client_provider, self.short_live_subflows
        )
        self.polling_jobs = FakeJobService()
        self.polling = PollingFlow(self.polling_jobs)
        self.polling_with_timer = PollingWithTimerFlow(self.polling_jobs)
        self.failure_recovery = FailureRecoveryFlow()
        self.payment_provider = FakePaymentProvider()
        self.expense_reimbursement = ExpenseReimbursementFlow(self.payment_provider)
        self.reminder = ReminderFlow(pattern_service)
        self.inactiveness_tracker = InactivenessTrackerFlow()
        self.support_ticket = SupportTicketConversationFlow()
        self.account_archive = FakeAccountArchive()
        self.customer_account = CustomerAccountFlow(self.account_archive)
        self.user_profile = UserProfileFlow()
        self.chunked_subscriber = ChunkedSubscriberFlow()
        self.customer_directory = CustomerDirectoryFlow()
        self.timeout = FlowGracefulTimeout()
        self.wait_for_step_completion = WaitForStepCompletionFlow(pattern_service)
        self.workflow_patterns = WorkflowPatternFlows(client_provider)
        self.offer_response = OfferResponseFlow()
        self.contract_edit = ContractEditFlow()
        self.claim_decision = ClaimDecisionFlow()
        self.credit_check = CreditCheckFlow()
        self.loan_application = LoanApplicationFlow(
            client_provider, self.credit_check
        )
        self.shipment = ShipmentFlow(client_provider, lambda: self.order_fulfillment)
        self.order_fulfillment = OrderFulfillmentFlow(client_provider, self.shipment)

        self.example_flow = ExampleFlow()
        self.step = StepFlow()
        self.step_retry = RetryFlow()
        self.custom_retry = CustomRetryFlow()
        self.durability = DurabilityFlow()
        self.heartbeat = HeartbeatFlow()
        self.options_override = OptionsOverrideFlow()
        self.proceed_on_wait_failure = ProceedOnWaitFailureFlow()
        self.step_execution_local = StepExecutionLocalFlow()
        self.step_decision = StepDecisionFlow()
        self.wait_types = WaitTypesFlow()
        self.attribute = AttributeFlow()
        self.channel = ChannelFlow()
        self.stream = StreamFlow()
        self.timer = TimerFlow()
        self.rpc = RpcFlow()
        self.report_generation = ReportGenerationFlow()
        self.subflow_child = SubFlowChildFlow()
        self.subflow_parent = SubFlowParentFlow(self.subflow_child)
        self.client_apis = ClientApisFlow()

        self.controller = ControllerFlow(client_provider, lambda: self.processing)
        self.processing = ProcessingFlow(client_provider, lambda: self.controller)
        self.ai_agent_mcp_servers = load_mcp_servers(config.agent_mcp_config)
        self.ai_agent = build_ai_agent_session_flow(
            config.agent_models,
            config.agent_system_prompt,
            config.agent_context_tokens,
            self.ai_agent_mcp_servers,
            ai_agent_slack_connection,
        )

        flows: list[Flow[Any]] = [
            self.money_transfer,
            self.order_processing,
            self.customer_refund,
            self.refund_durable_timers,
            self.orchestration,
            self.engagement,
            self.subscription,
            self.user_onboarding,
            self.job_post,
            self.deal_dsl,
            self.cron_schedule,
            self.drain_internal,
            self.drain_external,
            self.record_backfill,
            self.manual_recovery,
            self.static_parallel,
            self.dynamic_parallel,
            self.await_parallel,
            self.first_win_parallel,
            self.parallel_subflow_child,
            self.basic_subflows,
            self.wait_for_half_subflows,
            self.long_live_subflows,
            self.short_live_subflows,
            self.submit_subflow_request,
            self.polling,
            self.polling_with_timer,
            self.failure_recovery,
            self.expense_reimbursement,
            self.reminder,
            self.inactiveness_tracker,
            self.support_ticket,
            self.customer_account,
            self.user_profile,
            self.chunked_subscriber,
            self.customer_directory,
            self.timeout,
            self.wait_for_step_completion,
            *self.workflow_patterns.all_flows(),
            self.offer_response,
            self.contract_edit,
            self.claim_decision,
            self.credit_check,
            self.loan_application,
            self.shipment,
            self.order_fulfillment,
            self.example_flow,
            self.step,
            self.step_retry,
            self.custom_retry,
            self.durability,
            self.heartbeat,
            self.options_override,
            self.proceed_on_wait_failure,
            self.step_execution_local,
            self.step_decision,
            self.wait_types,
            self.attribute,
            self.channel,
            self.stream,
            self.timer,
            self.rpc,
            self.report_generation,
            self.subflow_child,
            self.subflow_parent,
            self.client_apis,
            self.controller,
            self.processing,
            self.ai_agent,
        ]
        self.registry = Registry(tuple(flows), allow_async_handlers=True)
        config.blob_cache_dir.mkdir(parents=True, exist_ok=True)
        self.blob_cache = open_blob_cache(
            BlobCacheConfig(str(config.blob_cache_dir), 1 << 30)
        )
        self.worker = AsyncWorker(
            self.registry, self.blob_cache, _new_worker_options(config)
        )
        self._client = AsyncClient(
            self.registry,
            self.blob_cache,
            ClientOptions(
                server_address=config.server_address,
            ),
        )
        self._worker_task: asyncio.Task[None] | None = None
        self._is_worker_closed = False
        self._is_blob_cache_closed = False

    @property
    def client(self) -> AsyncClient:
        return self.require_client()

    def require_client(self) -> AsyncClient:
        if self._client is None:
            raise RuntimeError("client is not ready")
        return self._client

    async def start_worker(self) -> None:
        """Starts the Worker, closing this app if startup fails.

        Raises:
            BaseException: The original startup or registration error.
        """
        if self._worker_task is not None:
            return
        try:
            self._worker_task = asyncio.create_task(self.worker.start())
            await self.worker.wait_pull_registered(
                timeout=PULL_REGISTRATION_TIMEOUT_SECONDS
            )
        except BaseException:
            try:
                await self.close()
            except Exception:
                _logger.exception("failed to close ExampleApp after startup failed")
            raise

    async def close(self) -> None:
        """Closes the Client, Worker, Worker task, and BlobCache.

        Every close step runs even when an earlier step fails. A later call
        retries only the steps that have not completed. A failed Worker task is
        logged rather than raised.

        Raises:
            Exception: The first failure from a close step.
        """
        close_errors: list[Exception] = []
        if self._client is not None:
            try:
                await self._client.close()
                self._client = None
            except Exception as error:
                close_errors.append(error)
        if not self._is_worker_closed:
            try:
                await self.worker.close()
                self._is_worker_closed = True
            except Exception as error:
                close_errors.append(error)
        if self._worker_task is not None:
            await self._await_closed_worker_task(self._worker_task)
            self._worker_task = None
        if not self._is_blob_cache_closed:
            try:
                self.blob_cache.close()
                self._is_blob_cache_closed = True
            except Exception as error:
                close_errors.append(error)
        _raise_first_close_error(close_errors)

    async def _await_closed_worker_task(self, worker_task: asyncio.Task[None]) -> None:
        try:
            await asyncio.wait_for(worker_task, timeout=10)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            worker_task.cancel()
        except Exception:
            _logger.exception("Worker task failed")


_logger = logging.getLogger(__name__)


def _raise_first_close_error(close_errors: list[Exception]) -> None:
    for error in close_errors[1:]:
        _logger.error("another close step failed", exc_info=error)
    if close_errors:
        raise close_errors[0]


def _new_worker_options(config: ExamplesConfig) -> WorkerOptions:
    return WorkerOptions(
        server_address=config.server_address,
        pull=new_example_pull_worker_options(),
    )
