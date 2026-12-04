// Copyright (c) 2022-2026 Super Durable, Inc.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.

package registry

import (
	cancelcase "github.com/superdurable/dex/examples/go/patterns/cancel-case"
	childflows "github.com/superdurable/dex/examples/go/patterns/child-flows-business-identity"
	controllongrunningwork "github.com/superdurable/dex/examples/go/patterns/control-long-running-work"
	criticalsection "github.com/superdurable/dex/examples/go/patterns/critical-section"
	"github.com/superdurable/dex/examples/go/patterns/cron"
	deferredchoice "github.com/superdurable/dex/examples/go/patterns/deferred-choice"
	drainexternal "github.com/superdurable/dex/examples/go/patterns/drain-channels/external-publishing"
	draininternal "github.com/superdurable/dex/examples/go/patterns/drain-channels/internal-drain"
	entityflow "github.com/superdurable/dex/examples/go/patterns/entity-flow"
	"github.com/superdurable/dex/examples/go/patterns/entity-store"
	failfast "github.com/superdurable/dex/examples/go/patterns/fail-fast"
	hashpartitionedattributemap "github.com/superdurable/dex/examples/go/patterns/hash-partitioned-attribute-map"
	inactivenesstrackertimer "github.com/superdurable/dex/examples/go/patterns/inactiveness-tracker-timer"
	inboundeventloop "github.com/superdurable/dex/examples/go/patterns/inbound-event-loop"
	"github.com/superdurable/dex/examples/go/patterns/intervention"
	lockeddecisionrounds "github.com/superdurable/dex/examples/go/patterns/locked-decision-rounds"
	"github.com/superdurable/dex/examples/go/patterns/parallel"
	parallelsubflows "github.com/superdurable/dex/examples/go/patterns/parallel-subflows"
	patternspolling "github.com/superdurable/dex/examples/go/patterns/polling"
	patternspollingwithtimer "github.com/superdurable/dex/examples/go/patterns/polling-with-timer"
	"github.com/superdurable/dex/examples/go/patterns/recovery"
	"github.com/superdurable/dex/examples/go/patterns/reminders"
	sequentiallychunkedattributemap "github.com/superdurable/dex/examples/go/patterns/sequentially-chunked-attribute-map"
	patternsservice "github.com/superdurable/dex/examples/go/patterns/shared/service"
	"github.com/superdurable/dex/examples/go/patterns/timeout"
	"github.com/superdurable/dex/examples/go/patterns/wait-for-step-completion"
	workflowpatterns "github.com/superdurable/dex/examples/go/patterns/workflow-patterns"
	"github.com/superdurable/dex/examples/go/primitives/attribute"
	"github.com/superdurable/dex/examples/go/primitives/channel"
	"github.com/superdurable/dex/examples/go/primitives/client-apis"
	"github.com/superdurable/dex/examples/go/primitives/custom-retry"
	"github.com/superdurable/dex/examples/go/primitives/durability"
	"github.com/superdurable/dex/examples/go/primitives/flow"
	"github.com/superdurable/dex/examples/go/primitives/heartbeat"
	"github.com/superdurable/dex/examples/go/primitives/options-override"
	"github.com/superdurable/dex/examples/go/primitives/proceed-on-wait-failure"
	"github.com/superdurable/dex/examples/go/primitives/rpc"
	rpccancelingsteps "github.com/superdurable/dex/examples/go/primitives/rpc-canceling-steps"
	"github.com/superdurable/dex/examples/go/primitives/step"
	"github.com/superdurable/dex/examples/go/primitives/step-decision"
	"github.com/superdurable/dex/examples/go/primitives/step-execution-local"
	"github.com/superdurable/dex/examples/go/primitives/stream"
	"github.com/superdurable/dex/examples/go/primitives/subflow"
	"github.com/superdurable/dex/examples/go/primitives/timer"
	"github.com/superdurable/dex/examples/go/primitives/wait-types"
	"github.com/superdurable/dex/examples/go/products/customer-refund/agentic"
	"github.com/superdurable/dex/examples/go/products/customer-refund/deterministic"
	"github.com/superdurable/dex/examples/go/products/customer-refund/managerapproval"
	refundmodel "github.com/superdurable/dex/examples/go/products/customer-refund/model"
	"github.com/superdurable/dex/examples/go/products/engagement"
	"github.com/superdurable/dex/examples/go/products/job-post"
	"github.com/superdurable/dex/examples/go/products/microservices"
	"github.com/superdurable/dex/examples/go/products/money-transfer"
	"github.com/superdurable/dex/examples/go/products/order-processing"
	"github.com/superdurable/dex/examples/go/products/signup"
	"github.com/superdurable/dex/examples/go/products/subscription"
	"github.com/superdurable/dex/examples/go/shared/service"
	"github.com/superdurable/dex/sdk-go/dex"
)

// ClientProvider returns the shared Client after bootstrap completes.
type ClientProvider func() *dex.Client

var (
	applicationService = service.NewMyService()
	patternService     = patternsservice.NewServiceDependency()

	Engagement      *engagement.EngagementFlow
	Microservices   *microservices.OrchestrationFlow
	MoneyTransfer   *moneytransfer.MoneyTransferFlow
	OrderProcessing *orderprocessing.OrderProcessingFlow
	Subscription    *subscription.SubscriptionFlow
	UserOnboarding  *signup.UserOnboardingFlow
	JobPosting      *jobpost.JobPostingFlow
	CustomerRefund  *deterministic.CustomerRefundFlow
	AgenticRefund   *agentic.AgenticCustomerRefundFlow
	// ManagerApprovalRefund always runs the normal billing mode.
	ManagerApprovalRefund *managerapproval.ManagerApprovalRefundFlow

	CronSchedule          *cron.CronScheduleFlow
	Polling               *patternspolling.PollingFlow
	PollingJobs           *patternspolling.FakeJobService
	PollingWithTimer      *patternspollingwithtimer.PollingWithTimerFlow
	RefundService         *refundmodel.FakeService
	ExpenseReimbursement  *failfast.ExpenseReimbursementFlow
	PaymentProvider       *failfast.FakePaymentProvider
	RecordBackfill        *controllongrunningwork.RecordBackfillFlow
	Reminder              *reminders.ReminderFlow
	AccountArchive        *entityflow.FakeAccountArchive
	CustomerAccount       *entityflow.CustomerAccountFlow
	UserProfile           *entitystore.UserProfileFlow
	ManualRecovery        *intervention.ManualRecoveryFlow
	InactivenessTracker   *inactivenesstrackertimer.InactivenessTrackerFlow
	SupportTicket         *inboundeventloop.SupportTicketConversationFlow
	StaticParallel        *parallel.StaticParallelStepsFlow
	DynamicParallel       *parallel.DynamicParallelStepsFlow
	AwaitParallel         *parallel.AwaitParallelStepsFlow
	FirstWinParallel      *parallel.FirstWinParallelStepsFlow
	ParallelSubFlowChild  *parallelsubflows.ExampleSubFlow
	BasicSubFlows         *parallelsubflows.BasicParentFlow
	WaitForHalfSubFlows   *parallelsubflows.WaitForHalfParentFlow
	LongLiveSubFlows      *parallelsubflows.AdvancedLongLiveParentFlow
	ShortLiveSubFlows     *parallelsubflows.AdvancedShortLiveParentFlow
	SubmitSubFlowRequest  *parallelsubflows.SubmitRequestFlow
	FailureRecovery       *recovery.FailureRecoveryFlow
	DrainInternal         *draininternal.DrainInternalChannelFlow
	DrainExternal         *drainexternal.DrainingExternalChannelFlow
	WaitForStepCompletion *waitforstepcompletion.WaitForStepCompletionFlow
	GracefulTimeout       *timeout.FlowGracefulTimeout
	ChunkedSubscriber     *sequentiallychunkedattributemap.ChunkedSubscriberFlow
	CustomerDirectory     *hashpartitionedattributemap.CustomerDirectoryFlow
	OfferResponse         *deferredchoice.OfferResponseFlow
	ContractEdit          *criticalsection.ContractEditFlow
	ClaimDecision         *lockeddecisionrounds.ClaimDecisionFlow
	CreditCheck           *cancelcase.CreditCheckFlow
	LoanApplication       *cancelcase.LoanApplicationFlow
	Shipment              *childflows.ShipmentFlow
	OrderFulfillment      *childflows.OrderFulfillmentFlow
	WorkflowPatterns      *workflowpatterns.WorkflowPatternFlows

	Step                 *step.StepFlow
	ExampleFlow          *flow.ExampleFlow
	StepRetry            *step.RetryFlow
	CustomRetry          *customretry.CustomRetryFlow
	Durability           *durability.DurabilityFlow
	Heartbeat            *heartbeat.HeartbeatFlow
	OptionsOverride      *optionsoverride.OptionsOverrideFlow
	ProceedOnWaitFailure *proceedonwaitfailure.ProceedOnWaitFailureFlow
	StepExecutionLocal   *stepexecutionlocal.StepExecutionLocalFlow
	StepDecision         *stepdecision.StepDecisionFlow
	WaitTypes            *waittypes.WaitTypesFlow
	Attribute            *attribute.AttributeFlow
	Channel              *channel.ChannelFlow
	Stream               *stream.StreamFlow
	Timer                *timer.TimerFlow
	Rpc                  *rpc.RpcFlow
	ReportGeneration     *rpccancelingsteps.ReportGenerationFlow
	SubFlowChild         *subflow.SubFlowChildFlow
	SubFlowParent        *subflow.SubFlowParentFlow
	SubFlowSelection     *subflow.SubFlowSelectionFlow
	ClientApis           *clientapis.ClientApisFlow
)

// New constructs every sample flow. getClient may return nil until the Client
// is created; flows that need it call the provider at Execute/RPC time.
func New(applicationSvc service.MyService, getClient ClientProvider) []dex.Flow {
	return NewWithRefundLedgerDirectory(applicationSvc, getClient, managerapproval.DefaultLedgerDirectory)
}

// NewWithRefundLedgerDirectory constructs the sample flows with a custom manager-approval refund ledger directory.
func NewWithRefundLedgerDirectory(applicationSvc service.MyService, getClient ClientProvider, refundLedgerDirectory string) []dex.Flow {
	if applicationSvc == nil {
		panic("workflows: application service is required")
	}
	if getClient == nil {
		panic("workflows: client provider is required")
	}
	applicationService = applicationSvc

	Engagement = engagement.NewEngagementFlow(applicationService)
	Microservices = microservices.NewOrchestrationFlow(applicationService)
	MoneyTransfer = moneytransfer.NewMoneyTransferFlow(applicationService)
	OrderProcessing = orderprocessing.NewOrderProcessingFlow(applicationService)
	Subscription = subscription.NewSubscriptionFlow(applicationService)
	UserOnboarding = signup.NewUserOnboardingFlow(applicationService)
	JobPosting = jobpost.NewJobPostingFlow(applicationService)
	RefundService = refundmodel.NewFakeService()
	CustomerRefund = deterministic.NewCustomerRefundFlow(RefundService)
	AgenticRefund = agentic.NewAgenticCustomerRefundFlow(RefundService, newDemoOpenAIConnection())
	refundServices := managerapproval.NewRefundServices(refundLedgerDirectory)
	ManagerApprovalRefund = managerapproval.NewManagerApprovalRefundFlow(
		refundServices.Billing, refundServices.Email, &managerapproval.MockMessageModel{},
	)

	CronSchedule = cron.NewCronScheduleFlow()
	PollingJobs = patternspolling.NewFakeJobService()
	Polling = patternspolling.NewPollingFlow(PollingJobs)
	PollingWithTimer = patternspollingwithtimer.NewPollingWithTimerFlow(PollingJobs)
	PaymentProvider = failfast.NewFakePaymentProvider()
	ExpenseReimbursement = failfast.NewExpenseReimbursementFlow(PaymentProvider)
	RecordBackfill = controllongrunningwork.NewRecordBackfillFlow()
	Reminder = reminders.NewReminderFlow(patternService)
	AccountArchive = entityflow.NewFakeAccountArchive()
	CustomerAccount = entityflow.NewCustomerAccountFlow(AccountArchive)
	UserProfile = entitystore.NewUserProfileFlow()
	ManualRecovery = intervention.NewManualRecoveryFlow()
	InactivenessTracker = inactivenesstrackertimer.NewInactivenessTrackerFlow()
	SupportTicket = inboundeventloop.NewSupportTicketConversationFlow()
	StaticParallel = parallel.NewStaticParallelStepsFlow()
	DynamicParallel = parallel.NewDynamicParallelStepsFlow()
	AwaitParallel = parallel.NewAwaitParallelStepsFlow()
	FirstWinParallel = parallel.NewFirstWinParallelStepsFlow()
	ParallelSubFlowChild = parallelsubflows.NewExampleSubFlow()
	BasicSubFlows = parallelsubflows.NewBasicParentFlow(ParallelSubFlowChild)
	WaitForHalfSubFlows = parallelsubflows.NewWaitForHalfParentFlow(getClient, ParallelSubFlowChild)
	LongLiveSubFlows = parallelsubflows.NewAdvancedLongLiveParentFlow(ParallelSubFlowChild)
	ShortLiveSubFlows = parallelsubflows.NewAdvancedShortLiveParentFlow(ParallelSubFlowChild)
	SubmitSubFlowRequest = parallelsubflows.NewSubmitRequestFlow(getClient, ShortLiveSubFlows)
	FailureRecovery = recovery.NewFailureRecoveryFlow()
	DrainInternal = draininternal.NewDrainInternalChannelFlow(patternService)
	DrainExternal = drainexternal.NewDrainingExternalChannelFlow()
	WaitForStepCompletion = waitforstepcompletion.NewWaitForStepCompletionFlow(patternService)
	GracefulTimeout = timeout.NewFlowGracefulTimeout()
	ChunkedSubscriber = sequentiallychunkedattributemap.NewChunkedSubscriberFlow()
	CustomerDirectory = hashpartitionedattributemap.NewCustomerDirectoryFlow()
	OfferResponse = deferredchoice.NewOfferResponseFlow()
	ContractEdit = criticalsection.NewContractEditFlow()
	ClaimDecision = lockeddecisionrounds.NewClaimDecisionFlow()
	CreditCheck = cancelcase.NewCreditCheckFlow()
	LoanApplication = cancelcase.NewLoanApplicationFlow(getClient, CreditCheck)
	Shipment = childflows.NewShipmentFlow(getClient)
	OrderFulfillment = childflows.NewOrderFulfillmentFlow(getClient, Shipment)
	WorkflowPatterns = workflowpatterns.NewWorkflowPatternFlows(getClient)

	Step = step.NewStepFlow()
	ExampleFlow = flow.NewExampleFlow()
	StepRetry = step.NewRetryFlow()
	CustomRetry = customretry.NewCustomRetryFlow()
	Durability = durability.NewDurabilityFlow()
	Heartbeat = heartbeat.NewHeartbeatFlow()
	OptionsOverride = optionsoverride.NewOptionsOverrideFlow()
	ProceedOnWaitFailure = proceedonwaitfailure.NewProceedOnWaitFailureFlow()
	StepExecutionLocal = stepexecutionlocal.NewStepExecutionLocalFlow()
	StepDecision = stepdecision.NewStepDecisionFlow()
	WaitTypes = waittypes.NewWaitTypesFlow()
	Attribute = attribute.NewAttributeFlow()
	Channel = channel.NewChannelFlow()
	Stream = stream.NewStreamFlow()
	Timer = timer.NewTimerFlow()
	Rpc = rpc.NewRpcFlow()
	ReportGeneration = rpccancelingsteps.NewReportGenerationFlow()
	SubFlowChild = subflow.NewSubFlowChildFlow()
	SubFlowParent = subflow.NewSubFlowParentFlow(SubFlowChild)
	SubFlowSelection = &subflow.SubFlowSelectionFlow{}
	ClientApis = clientapis.NewClientApisFlow()

	return Flows()
}

func Flows(additional ...dex.Flow) []dex.Flow {
	flows := []dex.Flow{
		Engagement,
		Microservices,
		MoneyTransfer,
		OrderProcessing,
		Subscription,
		UserOnboarding,
		JobPosting,
		CustomerRefund,
		AgenticRefund,
		ManagerApprovalRefund,
		CronSchedule,
		Polling,
		PollingWithTimer,
		ExpenseReimbursement,
		RecordBackfill,
		Reminder,
		CustomerAccount,
		UserProfile,
		ManualRecovery,
		InactivenessTracker,
		SupportTicket,
		StaticParallel,
		DynamicParallel,
		AwaitParallel,
		FirstWinParallel,
		ParallelSubFlowChild,
		BasicSubFlows,
		WaitForHalfSubFlows,
		LongLiveSubFlows,
		ShortLiveSubFlows,
		SubmitSubFlowRequest,
		FailureRecovery,
		DrainInternal,
		DrainExternal,
		WaitForStepCompletion,
		GracefulTimeout,
		ChunkedSubscriber,
		CustomerDirectory,
		OfferResponse,
		ContractEdit,
		ClaimDecision,
		CreditCheck,
		LoanApplication,
		Shipment,
		OrderFulfillment,
		Step,
		ExampleFlow,
		StepRetry,
		CustomRetry,
		Durability,
		Heartbeat,
		OptionsOverride,
		ProceedOnWaitFailure,
		StepExecutionLocal,
		StepDecision,
		WaitTypes,
		Attribute,
		Channel,
		Stream,
		Timer,
		Rpc,
		ReportGeneration,
		SubFlowChild,
		SubFlowParent,
		SubFlowSelection,
		ClientApis,
	}
	flows = append(flows, WorkflowPatterns.AllFlows()...)
	return append(flows, additional...)
}
