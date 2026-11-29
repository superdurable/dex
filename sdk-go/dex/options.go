// Legacy Materials in this file remain under their original licenses.
// See LEGACY_NOTICES.md.

// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications after the Legacy Cutoff are licensed under the
// Sustainable Use License 1.0.
// Legacy Materials remain under their original licenses.
// See LICENSE and LEGACY_NOTICES.md.

package dex

import "time"

// RetryPolicy overrides retry timing for a Step's WaitFor or Execute method.
// Zero fields preserve server defaults, including a four-hour total duration.
// MaximumAttempts counts the initial attempt.
// With asynchronous durability, all execution attempts share the retry limits and elapsed duration.
// Retry backoff continues across the attempts of the method call.
// Durations must be nonnegative and fit in int32 seconds; positive fractions round up to seconds.
// Invalid durations or a non-finite backoff coefficient fail registration or request validation.
//
// Example: allow three attempts with delays of one and two seconds, and a one-hour retry budget:
//
//	policy := &dex.RetryPolicy{
//		InitialInterval: time.Second, BackoffCoefficient: 2,
//		MaximumInterval: 100 * time.Second, MaximumAttempts: 3, TotalDuration: time.Hour,
//	}
//	options := &dex.StepOptions{ExecuteRetry: policy, ExecuteMethodTimeout: time.Hour}
type RetryPolicy struct {
	// InitialInterval is the delay before the first retry. Zero uses one second.
	InitialInterval time.Duration
	// BackoffCoefficient multiplies each successive retry interval. Zero uses 2.
	BackoffCoefficient float64
	// MaximumInterval caps the delay between retries. Zero uses 100 seconds.
	// RetryAfter on a returned error overrides the next delay, including this cap.
	MaximumInterval time.Duration
	// MaximumAttempts limits total attempts, including the initial attempt.
	// Zero leaves the attempt count unlimited within TotalDuration; one disables retries.
	MaximumAttempts int32
	// TotalDuration bounds retry scheduling from the first hand-out of this Step method to a Worker.
	// After an attempt fails, Dex uses it to decide whether to schedule another retry.
	// It never ends a running attempt. Zero uses the Server default (4 hours).
	// The next backoff must fit within this budget when Dex schedules the retry.
	// Initial lock and Worker waits do not consume it. Returning an unrun first attempt resets the clock.
	// Later queue waits count toward it, but Dex does not recheck it while the retry is queued.
	// A queued retry may therefore start or finish after the budget expires.
	// Use WaitForMethodTimeout or ExecuteMethodTimeout to bound one attempt; heartbeat detection still applies.
	// Changed with Server protocol 4 (server-zd v0.1.17, required by SDK v1.35.0): the budget starts at first hand-out
	// and only gates scheduling another retry.
	// It no longer shortens a running attempt's method timeout.
	TotalDuration time.Duration
}

// StepDurability controls when staged persistence must be durably acknowledged.
type StepDurability uint8

const (
	// StepDurabilityDefault uses the Flow or server default.
	StepDurabilityDefault StepDurability = iota
	// StepDurabilitySync waits for persistence before completing the handler request.
	// Changed with Server protocol 4 (server-zd v0.1.17, required by SDK v1.35.0): Dex also persists the attempt start
	// before handing the task to a Worker.
	StepDurabilitySync
	// StepDurabilityAsync permits persistence after accepting the handler result.
	// It lowers latency and speeds up individual Flows; sustained throughput is about the same as synchronous durability.
	// Dex batches commits within about 20 milliseconds by default. This reduces store requests.
	// A node failure before commit can lose the result and rerun the method and later work derived from it.
	// Changed with Server protocol 4 (server-zd v0.1.17, required by SDK v1.35.0): the attempt start is also asynchronous.
	// A node failure before its commit can rerun the same attempt number without consuming a retry,
	// possibly with different input.
	// Those executions can overlap and repeat Stream writes with the same source. Make external effects idempotent.
	StepDurabilityAsync
)

// WaitForFailurePolicy selects behavior after WaitFor exhausts its retry policy.
type WaitForFailurePolicy uint8

const (
	// FailFlowOnWaitForFailure ends the Flow after WaitFor exhausts retries.
	FailFlowOnWaitForFailure WaitForFailurePolicy = iota
	// ProceedOnWaitForFailure invokes Execute and exposes the failure through Context.
	ProceedOnWaitForFailure
)

// ExecuteFailure identifies a recovery movement after Execute exhausts retries.
// Create it with ProceedToOnExecuteFailure.
type ExecuteFailure struct {
	step    StepDef
	options *StepOptions
}

// ProceedToOnExecuteFailure routes an Execute failure to step with the same typed input.
// options override the recovery Step configuration for this movement; nil uses registered options.
//
// In a Flow that declares a lock requirement, the movement sends the lock keys that the registered
// Step of this type returned when the Registry was built. The other options come from this step value.
// A non-nil lock field in options replaces the registered locks for this movement. A declared lock
// requirement still checks only the registered locks, so keep each required lock in such options.
func ProceedToOnExecuteFailure[IN any](
	step Step[IN],
	options *StepOptions,
) *ExecuteFailure {
	return &ExecuteFailure{
		step:    typedStepDef[IN]{step: step},
		options: options,
	}
}

// FlowTimeoutHandlerFailure identifies a recovery Step after a timeout handler exhausts retries.
// Create it with ProceedToOnFlowTimeoutHandlerFailure. The target must be a Step[None]
// registered by the timed-out Flow. The target reads the final handler error from Context.
type FlowTimeoutHandlerFailure struct {
	step    StepDef
	options *StepOptions
}

// ProceedToOnFlowTimeoutHandlerFailure routes a timeout handler failure to a no-input Step.
// options override the recovery Step configuration for this movement; nil uses registered options.
// The recovery Step receives None and reads the final handler error from Context.
//
// In a Flow that declares a lock requirement, the movement sends the lock keys that the registered
// Step of this type returned when the Registry was built. The other options come from this step value.
// A non-nil lock field in options replaces the registered locks for this movement. A declared lock
// requirement still checks only the registered locks, so keep each required lock in such options.
func ProceedToOnFlowTimeoutHandlerFailure(
	step Step[None],
	options *StepOptions,
) *FlowTimeoutHandlerFailure {
	return &FlowTimeoutHandlerFailure{
		step:    typedStepDef[None]{step: step},
		options: options,
	}
}

// StepOptions configures one Step's handler execution and persistence behavior.
//
// Zero values preserve server defaults. Every WaitFor or Execute attempt defaults to a two-hour method
// timeout and a one-minute heartbeat timeout. Durability resolves from the method override, FlowConfig, then synchronous.
// Both durability modes use the same retry, timeout, and heartbeat policies for every attempt.
// WaitFor failures fail the Flow by default. Each lock is held for the matching logical method call,
// including retries, retry backoff, and a returned attempt's queue wait. The first attempt's state snapshot
// is reused across retries, so retrying does not reload changes made by another Step or RPC.
// Keep lock scope narrow and retry budgets bounded. An RPC that needs a held lock waits up to its
// RPCOptions.LockWait, then receives RPCLockConflictError.
// Durability is pinned when the method becomes pending; FlowConfig changes affect only later method calls.
// Cancellation is cooperative, so a later attempt or recovery Step may overlap an interrupted handler.
//
// Changed with Server protocol 4 (server-zd v0.1.17, required by SDK v1.35.0): a Step with no available Worker
// waits durably without spending a retry.
// After hand-out, an interrupted attempt consumes a retry even if no output reached Dex.
// Method and heartbeat timeouts start at hand-out, excluding lock and Worker queue waits.
//
//	options := &dex.StepOptions{
//		ExecuteMethodTimeout: time.Hour, HeartbeatTimeout: time.Minute,
//		ExecuteRetry: &dex.RetryPolicy{MaximumAttempts: 3, TotalDuration: time.Hour},
//		ExecuteDurability: dex.StepDurabilitySync,
//		ExecuteLockAttributes: []dex.AttributeLock{dex.LockAttribute(OrderStatus)},
//	}
type StepOptions struct {
	// WaitForMethodTimeout limits one WaitFor attempt; zero uses two hours.
	// Positive durations round up to whole seconds and must fit in int32 seconds; negative values are invalid.
	WaitForMethodTimeout time.Duration
	// ExecuteMethodTimeout limits one Execute attempt; zero uses two hours.
	// It has the same duration validation as WaitForMethodTimeout.
	ExecuteMethodTimeout time.Duration
	// HeartbeatTimeout detects stalled WaitFor and Execute attempts. It applies to every attempt.
	// Zero uses the one-minute default. Positive values must be whole seconds within int32 range
	// and meet the server-configured minimum, which defaults to ten seconds.
	// RecordHeartbeat or a Stream write refreshes liveness; a silent handler can time out even while doing useful work.
	// Heartbeats do not extend the method timeout. Handle Context cancellation promptly.
	HeartbeatTimeout time.Duration
	// WaitForRetry overrides the WaitFor retry policy; nil uses server defaults.
	WaitForRetry *RetryPolicy
	// ExecuteRetry overrides the Execute retry policy; nil uses server defaults.
	ExecuteRetry *RetryPolicy
	// WaitForFailure selects exhausted WaitFor behavior; zero fails the Flow.
	WaitForFailure WaitForFailurePolicy
	// ExecuteFailure selects a recovery Step after Execute exhausts retries.
	ExecuteFailure *ExecuteFailure
	// WaitForDurability overrides persistence durability for WaitFor writes.
	WaitForDurability StepDurability
	// ExecuteDurability overrides persistence durability for Execute writes.
	ExecuteDurability StepDurability
	// WaitForLockAttributes are acquired together for the WaitFor invocation.
	// Locks survive retries and backoff until the logical WaitFor call ends; see StepOptions.
	WaitForLockAttributes []AttributeLock
	// ExecuteLockAttributes are acquired together for the Execute invocation.
	// Locks survive retries and backoff until the logical Execute call ends; see StepOptions.
	ExecuteLockAttributes []AttributeLock
	// WaitForLoadAttributeMaps includes every current instance of each AttributeMap in WaitFor.
	WaitForLoadAttributeMaps []AttributeDef
	// WaitForLoadAttributeMapInstances includes exact AttributeMap instances in WaitFor.
	WaitForLoadAttributeMapInstances []AttributeMapLoad
	// WaitForLoadChannels includes pending messages from selected Channels in WaitFor.
	WaitForLoadChannels []ChannelDef
	// WaitForLoadChannelMaps includes every current ChannelMap instance in WaitFor.
	WaitForLoadChannelMaps []ChannelDef
	// WaitForLoadChannelMapInstances includes exact ChannelMap instance messages in WaitFor.
	WaitForLoadChannelMapInstances []ChannelMapLoad
	// ExecuteLoadAttributeMaps includes every current instance of each AttributeMap in Execute.
	ExecuteLoadAttributeMaps []AttributeDef
	// ExecuteLoadAttributeMapInstances includes exact AttributeMap instances in Execute.
	ExecuteLoadAttributeMapInstances []AttributeMapLoad
	// ExecuteLoadChannels includes pending messages from selected Channels in Execute.
	ExecuteLoadChannels []ChannelDef
	// ExecuteLoadChannelMaps includes every current ChannelMap instance in Execute.
	ExecuteLoadChannelMaps []ChannelDef
	// ExecuteLoadChannelMapInstances includes exact ChannelMap instance messages in Execute.
	ExecuteLoadChannelMapInstances []ChannelMapLoad
}

// FlowTimeoutHandlerOptions configures timeout-handler execution and state loading.
// Zero values preserve the server's Execute defaults. Ordinary Attributes and Channel size
// metadata are loaded automatically. AttributeMap values and pending Channel messages require
// an explicit load selection. One logical handler execution may contain multiple retry attempts.
type FlowTimeoutHandlerOptions struct {
	// MethodTimeout limits one timeout-handler attempt; zero uses the server default.
	MethodTimeout time.Duration
	// HeartbeatTimeout detects a stalled regular timeout-handler attempt.
	// Zero uses the server default. Positive values must be whole seconds within int32 range.
	HeartbeatTimeout time.Duration
	// Retry overrides the timeout-handler retry policy; nil uses server defaults.
	Retry *RetryPolicy
	// Failure selects a no-input recovery Step after the handler exhausts retries.
	Failure *FlowTimeoutHandlerFailure
	// Durability overrides persistence durability for timeout-handler writes.
	Durability StepDurability
	// LockAttributes are acquired together for the timeout-handler invocation.
	LockAttributes []AttributeLock
	// LoadAttributeMaps includes every current instance of each AttributeMap.
	LoadAttributeMaps []AttributeDef
	// LoadAttributeMapInstances includes exact AttributeMap instances.
	LoadAttributeMapInstances []AttributeMapLoad
	// LoadChannels includes pending messages from selected Channels.
	LoadChannels []ChannelDef
	// LoadChannelMaps includes every current ChannelMap instance.
	LoadChannelMaps []ChannelDef
	// LoadChannelMapInstances includes exact ChannelMap instance messages.
	LoadChannelMapInstances []ChannelMapLoad
}

// ActiveStepSearchMode controls which active Step types Dex indexes for Flow search.
type ActiveStepSearchMode uint8

const (
	// SearchActiveStepsDefault uses the server default indexing policy.
	SearchActiveStepsDefault ActiveStepSearchMode = iota
	// SearchAllActiveSteps indexes every active Step, including execute-only Steps.
	SearchAllActiveSteps
	// SearchActiveStepsWithWaitFor indexes a Step only after WaitFor runs.
	SearchActiveStepsWithWaitFor
	// DisableActiveStepSearch disables active-Step indexing for the Flow.
	DisableActiveStepSearch
)

// FlowConfig overrides mutable runtime behavior for one Flow.
// Nil fields preserve server defaults.
type FlowConfig struct {
	// ActiveStepSearchMode controls active Step indexing.
	ActiveStepSearchMode *ActiveStepSearchMode
	// StepDurability sets the default persistence durability for Step writes.
	StepDurability *StepDurability
	// AttributeStoreNames selects Server-configured Attribute Stores for opted-in writes.
	// A nil slice preserves the current targets; an empty non-nil slice disables future projections.
	AttributeStoreNames []string
	// HistoryWindowEvents sets about how many of the newest history events the run keeps for
	// history reads and Time Travel. Nil uses the server's history.windowEvents setting, which
	// defaults to 50000 for serve and 5000 for dev and local.
	//
	// Raise it for a run that you inspect or travel back in often. Lower it for a run that
	// writes many events and needs less disk. Dex prunes the oldest events in chunks, and only
	// between commands, so a run keeps slightly more or fewer events than the value. A command
	// that changes the Flow but records no event counts as one event. The first event of the run
	// is always kept, so ResetFlow to the beginning of the run always works. GetHistoryEvents no
	// longer returns pruned events, and Time Travel targets only commands inside the window.
	//
	// Set it at start through StartFlowOptions.ConfigOverride, or change it on an active Flow
	// with Client.UpdateFlowConfig. A smaller value takes effect at the run's next pruning. A
	// larger value keeps more of the events recorded afterwards; pruned events never come back.
	// Once set, the value can be changed but not cleared back to the server default: nil in an
	// update keeps the current value. A SubFlow inherits the value from its parent unless
	// SubFlowOptions.ConfigOverride sets its own.
	//
	// Set it to 0 for an unlimited window. 0 turns off pruning by event count and keeps the run's
	// history from its current window start on. A run may set 0 under any history.maxWindowEvents
	// setting. The server records 0 as 2147483647, which also means unlimited and may be sent
	// back. The GetFlowState API and dexcli flow state report the run's current value. The
	// FlowStartedOrContinued history event carries the run's FlowConfig at start, including a window
	// inherited from its parent, but not the server's history.windowEvents or later changes. A Clone
	// Fork's event can also carry the source run's override. History that a
	// finite window already pruned does not come back, and history objects that pruning already
	// passed may still be deleted. A run that started before server-zd 0.1.23 without history
	// offload is still pruned by the byte limit it recorded. While the window is unlimited, storage
	// grows with the events and values that stay in the window: local history metadata grows with
	// every event, object storage keeps the history segments that the window covers, and without
	// history offload the run keeps that history on the local disk. Time Travel to an event ID, a
	// time, or a Step reads from the current window start, so it takes longer as the window grows.
	//
	// A finite value must be positive and at most the server's history.maxWindowEvents setting,
	// which defaults to 1000000000 (100000 before server-zd 0.1.38). A history.maxWindowEvents of
	// 0 sets no limit. StartFlow, UpdateFlowConfig, and CloneForkFlow return a *ServiceError whose
	// Code is codes.InvalidArgument for any other value. A Step that starts a SubFlow with such an
	// override is an invalid Worker response: the Step attempt fails and Dex retries it under the
	// Step's retry policy. Servers older than server-zd 0.1.38 reject 0 as invalid, and servers
	// older than server-zd 0.1.21 ignore the field.
	//
	// Keep more history for a Flow that operators debug often:
	//
	//	_, err := client.StartFlow(ctx, orderFlow, flowID, input, dex.StartFlowOptions{
	//		ConfigOverride: &dex.FlowConfig{HistoryWindowEvents: ptr.Any(int32(50000))},
	//	})
	//
	// Shrink the window of an active Flow:
	//
	//	err := client.UpdateFlowConfig(ctx, flowID, dex.FlowConfig{
	//		HistoryWindowEvents: ptr.Any(int32(2000)),
	//	})
	//
	// Stop pruning an active Flow by event count:
	//
	//	err := client.UpdateFlowConfig(ctx, flowID, dex.FlowConfig{
	//		HistoryWindowEvents: ptr.Any(int32(0)),
	//	})
	//
	// Since 1.38.0. Changed in 1.45.17: 0 sets an unlimited window with server-zd 0.1.38 or later.
	HistoryWindowEvents *int32

	// DeleteExpiredHistoryObjects has no effect. The SDK does not send it to the server.
	//
	// server-zd 0.1.23 and later ignore the field for runs that start with them. Such a run,
	// when it offloads its history, always deletes the objects of expired history segments about
	// one hour after the history window passes them.
	//
	// A run that started under server-zd 0.1.22 still follows the value it recorded then. When
	// that value is false, the run's expired history objects stay in object storage until its
	// retention ends, and a run that never closes keeps them. To delete them sooner, set the
	// field to true for that run with UpdateFlowConfig through an SDK older than 1.40.0 or a
	// direct gRPC request. See https://docs.superdurable.io/reference/server/configuration#history-offload.
	//
	// The field remains so existing code still compiles.
	//
	// Since 1.39.0.
	//
	// Deprecated: this field has no effect, because the SDK no longer sends it and runs that
	// start with server-zd 0.1.23 or later ignore it. Remove it from your code. Deprecated in
	// 1.40.0.
	DeleteExpiredHistoryObjects *bool

	// OffloadHistory sets whether Dex offloads the run's history to object storage. Nil means true.
	//
	// An offloaded run uploads its history to object storage in segment objects. Once a segment
	// is uploaded and a grace period has passed, Dex deletes its history records and superseded
	// values from the local disk. History reads then fetch them from object storage. When the
	// history window passes a whole segment, Dex deletes the segment's object about one hour later.
	//
	// A run that does not offload keeps its history on the local disk. It never writes a history
	// object. The history window still applies: Dex prunes the oldest events and deletes the
	// superseded values that the window passed.
	//
	// Leave it nil for most runs. A long-running run then keeps only its newest history and
	// current state on the local disk. Set it to false for many short runs that close soon after
	// they start. Each offloaded run writes at least one history object when it closes. It deletes
	// that object when its retention ends. Short runs at a high rate therefore add object storage
	// requests, while their small history costs little local disk. A run that does not offload
	// keeps every superseded value its history window covers on the local disk, with no byte
	// limit; for a run that rewrites large values, keep offload or set a smaller
	// HistoryWindowEvents.
	//
	// Set it only at start, through StartFlowOptions.ConfigOverride, or for a SubFlow through
	// SubFlowOptions.ConfigOverride. A SubFlow inherits the value from its parent unless its own
	// override sets it. The run keeps the value for its whole life. Client.UpdateFlowConfig with a
	// non-nil OffloadHistory returns a *ServiceError whose Code is codes.InvalidArgument. Runs that
	// started before server-zd 0.1.23 keep the history offload behavior that their server gave
	// them. Servers older than server-zd 0.1.23 ignore the field.
	//
	// Keep the history of a short-lived Flow on the local disk:
	//
	//	_, err := client.StartFlow(ctx, notificationFlow, flowID, input, dex.StartFlowOptions{
	//		ConfigOverride: &dex.FlowConfig{OffloadHistory: ptr.Any(false)},
	//	})
	//
	// Since 1.40.0.
	OffloadHistory *bool
}

// StartFlowOptions configures a new Flow execution.
// Nil and zero fields preserve server defaults; RequestID is generated when omitted.
//
// To retry one logical start safely, for example after a lost response, set a stable
// RequestID and AlreadyStarted.IgnoreError together. Reuse the same values on every retry:
//
//	flowID := "order-" + orderID
//	requestID := "start-order-" + orderID
//	runID, err := client.StartFlow(ctx, orderFlow, flowID, input, dex.StartFlowOptions{
//		AlreadyStarted: &dex.AlreadyStartedOptions{IgnoreError: true},
//		RequestID:      &requestID,
//	})
type StartFlowOptions struct {
	// Timeout sets Dex's durable soft timeout; nil or zero disables it.
	Timeout *time.Duration
	// TimeoutPolicy controls what Dex does when Timeout expires.
	// The default uses Handler when the Flow implements FlowTimeoutHandler, otherwise Fail.
	TimeoutPolicy FlowTimeoutPolicy
	// TimeoutHandlerOptions configures execution when TimeoutPolicy resolves to TimeoutHandler.
	// It requires a positive Timeout and is invalid with Fail or Cancel.
	TimeoutHandlerOptions *FlowTimeoutHandlerOptions
	// IDReusePolicy controls reuse of an existing Flow ID.
	IDReusePolicy IDReusePolicy
	// StartDelay postpones the first Step after start acceptance.
	StartDelay *time.Duration
	// RetryPolicy configures whole-Flow retries after terminal failures.
	RetryPolicy *FlowRetryPolicy
	// Attributes supplies encoded initial Attribute and Attribute-map values.
	Attributes []InitialAttributeDef
	// ConfigOverride replaces registered Flow configuration for this execution.
	ConfigOverride *FlowConfig
	// AlreadyStarted controls whether an existing Flow is returned as success.
	// IgnoreError returns the existing run only when RequestID matches the request that started it.
	AlreadyStarted *AlreadyStartedOptions
	// RequestID defaults to a UUID; set a stable business identifier for cross-call retries.
	// A retried StartFlow returns the existing run only when AlreadyStarted.IgnoreError is true
	// and RequestID matches the request that started that run.
	// Without IgnoreError, the retry returns FlowAlreadyStartedError even when the first attempt
	// created the Flow.
	// The match uses the latest run of the Flow ID and takes precedence over IDReusePolicy.
	// A retry never starts a second run or terminates the run it started.
	// Dex compares only request IDs, not input or other options.
	// Never reuse a request ID for a different logical start.
	// See StartFlowOptions for an example that sets both fields.
	RequestID *string
	// TaskQueue names the task queue whose pull Workers run this Flow's Steps and RPCs.
	// Empty, the default, uses the default task queue, which every Worker without
	// PullWorkerOptions.TaskQueue serves. DefaultTaskQueue routes the same way, but as a
	// non-empty name it requires Server protocol version 5 or later.
	//
	// Only Workers whose PullWorkerOptions.TaskQueue equals this name receive the Flow's work.
	// The Flow keeps its task queue for its whole run; a SubFlow inherits it unless
	// SubFlowOptions.TaskQueue names another one. Work waits in the task queue while no Worker serves it.
	// Use a task queue to give one Flow type separate Worker pools, for example one per tenant or environment.
	//
	// A name has 1 to 63 characters from A-Z, a-z, 0-9, '.', '_', and '-'. Names starting with
	// "dex." are reserved; only DefaultTaskQueue is accepted. StartFlow returns an error for an
	// invalid name before it sends the request. A named task queue requires Server protocol
	// version 5 or later; against an older Server, StartFlow returns *TaskQueueUnsupportedError
	// instead of starting the Flow on the default task queue.
	//
	//	_, err := client.StartFlow(ctx, orderFlow, flowID, input, dex.StartFlowOptions{
	//		TaskQueue: "tenant-42",
	//	})
	//
	// Since 1.45.2.
	TaskQueue string
}

// FlowTimeoutPolicy controls how a positive Flow timeout ends or redirects execution.
type FlowTimeoutPolicy uint8

const (
	// TimeoutDefault selects Handler for a FlowTimeoutHandler and Fail otherwise.
	TimeoutDefault FlowTimeoutPolicy = iota
	// TimeoutFail fails the Flow with FlowErrorTimeout and permits Flow retries.
	TimeoutFail
	// TimeoutCancel cancels the Flow without retrying it.
	TimeoutCancel
	// TimeoutHandler invokes FlowTimeoutHandler.HandleTimeout as one retryable logical execution.
	TimeoutHandler
)

// SubFlowReusePolicy controls how a generated SubFlow Flow ID resolves an existing execution.
type SubFlowReusePolicy uint8

const (
	// RestartSubFlowIfPreviousExitedAbnormally attaches to running executions, returns completed
	// results, and replaces failed, canceled, timed-out, or terminated executions.
	RestartSubFlowIfPreviousExitedAbnormally SubFlowReusePolicy = iota
	// AttachSubFlow attaches to a running execution or returns its existing terminal result.
	AttachSubFlow
	// AlwaysRestartSubFlow replaces a different existing execution, including a running one.
	AlwaysRestartSubFlow
)

// SubFlowOptions configures one durable SubFlow Condition.
//
// Zero values inherit normal Flow start defaults and use
// RestartSubFlowIfPreviousExitedAbnormally. The server owns the generated Flow ID and request ID;
// callers cannot override either value. Attributes must belong to the target SubFlow.
// The child Flow ID is derived from the parent Flow ID, Step execution ID, and SubFlow condition index.
// A matching generated request ID attaches to an existing child or returns its terminal result,
// regardless of ReusePolicy. This preserves one logical start after a lost response.
// For a different request ID, ReusePolicy determines whether to attach or replace the child.
// Timeout nil or zero disables the child timeout; positive durations round up to whole seconds.
// Timeout and StartDelay must be nonnegative and fit in int32 seconds.
type SubFlowOptions struct {
	// Timeout limits total SubFlow execution duration.
	Timeout *time.Duration
	// TimeoutPolicy controls what Dex does when Timeout expires.
	// The default uses Handler when the SubFlow implements FlowTimeoutHandler, otherwise Fail.
	TimeoutPolicy FlowTimeoutPolicy
	// TimeoutHandlerOptions configures execution when TimeoutPolicy resolves to TimeoutHandler.
	// It requires a positive Timeout and is invalid with Fail or Cancel.
	TimeoutHandlerOptions *FlowTimeoutHandlerOptions
	// StartDelay postpones the SubFlow starting Step after start acceptance.
	StartDelay *time.Duration
	// RetryPolicy configures whole-Flow retries after terminal failures.
	RetryPolicy *FlowRetryPolicy
	// Attributes supplies encoded initial Attribute and Attribute-map values.
	Attributes []InitialAttributeDef
	// ConfigOverride overrides fields inherited from the parent Flow configuration.
	ConfigOverride *FlowConfig
	// ReusePolicy controls how an execution already using the generated Flow ID is resolved.
	ReusePolicy SubFlowReusePolicy
	// ConditionID assigns the stable ID required by AnyComboOf.
	ConditionID string
	// TaskQueue names the task queue whose pull Workers run the SubFlow.
	// Empty, the default, keeps the parent Flow's task queue. DefaultTaskQueue selects the
	// default task queue. Any other name selects that named task queue.
	//
	// Names follow the rules of StartFlowOptions.TaskQueue. An invalid name fails serialization of
	// the returned Wait, like other invalid SubFlowOptions. A named task queue requires Server
	// protocol version 5 or later. Against an older Server, the WaitFor attempt fails with
	// *TaskQueueUnsupportedError, and Dex retries it according to the Step's retry policy.
	//
	//	return dex.AllOf(dex.SubFlow(reportFlow{}, input, dex.SubFlowOptions{TaskQueue: "reports"})), nil
	//
	// Since 1.45.2.
	TaskQueue string
}

func defaultSubFlowOptions() SubFlowOptions {
	return SubFlowOptions{ReusePolicy: RestartSubFlowIfPreviousExitedAbnormally}
}

// IDReusePolicy controls whether StartFlow may reuse a Flow ID.
type IDReusePolicy uint8

const (
	// IDReuseDefault rejects the start whenever the Flow ID has a run, the same as IDReuseDisallow.
	// The server does not make this default configurable.
	IDReuseDefault IDReusePolicy = iota
	// IDReuseAllowIfPreviousFailed starts a new run only when the latest run closed abnormally:
	// failed, canceled, or terminated.
	// A Flow timeout closes a run as failed or canceled under the fail or cancel timeout policy.
	// Under the handler policy, the timeout handler's outcome decides.
	// A running or completed latest run rejects the start.
	IDReuseAllowIfPreviousFailed
	// IDReuseAllowIfNotRunning permits reuse when no run is active.
	IDReuseAllowIfNotRunning
	// IDReuseDisallow rejects reuse regardless of previous status.
	IDReuseDisallow
	// IDReuseTerminateIfRunning terminates an active run before replacement.
	IDReuseTerminateIfRunning
)

// FlowRetryPolicy configures whole-Flow retry timing after terminal failure.
type FlowRetryPolicy struct {
	// InitialInterval is the delay before the first Flow retry.
	InitialInterval time.Duration
	// BackoffCoefficient multiplies successive Flow retry intervals.
	BackoffCoefficient float64
	// MaximumInterval caps time between Flow retries.
	MaximumInterval time.Duration
	// MaximumAttempts limits total Flow attempts, including the initial attempt.
	MaximumAttempts int32
}

// AlreadyStartedOptions configures StartFlow behavior when the Flow ID already exists.
type AlreadyStartedOptions struct {
	// IgnoreError returns the existing run ID instead of FlowAlreadyStartedError.
	// It applies only when StartFlowOptions.RequestID matches the request ID that started the
	// existing run. A different or SDK-generated request ID still returns FlowAlreadyStartedError.
	IgnoreError bool
}

// RPCOptions configures every invocation of one registered RPC.
//
// Return these options with DefineRPC from Flow.GetRPCs. The Client applies the same immutable
// settings to every invocation. Its context may still impose a shorter caller-side deadline.
type RPCOptions struct {
	// Name is the protocol RPC name that Clients invoke and Workers serve.
	// Empty uses the Go method name, such as "GetStatus".
	//
	// Set it when a Flow implemented in another language names the RPC, so a Go Worker serves the
	// same RPC and a Go Client invokes it. For example, a Python Flow's send_user_message method:
	//
	//	dex.DefineRPC(flow.SendUserMessage, &dex.RPCOptions{Name: "send_user_message"})
	//
	// Go code still refers to the RPC by its bound method, such as Client.InvokeRPC with
	// flow.SendUserMessage. The name may contain only ASCII letters, digits, '_', and '-'. It must
	// differ from every other RPC name of the Flow, and from the Go method name of every other RPC
	// of the Flow, so a name never points at another method. Registry construction rejects any
	// other name. Keep it stable: running Flows and their callers use it.
	// Available since SDK v1.35.0.
	Name string
	// Action declares this RPC as a state-dependent Action with one required permission.
	// Nil leaves the RPC outside Work Queue permission projection. The projection identifies
	// candidate Runs only; the RPC gateway must independently authorize every invocation.
	Action ActionDef
	// Timeout limits the RPC handler; zero uses the server default.
	Timeout time.Duration
	// LockWait bounds how long the call may wait for all its locks before returning RPCLockConflictError.
	// Nil uses half the handler timeout. Zero requests an immediate conflict. Waiting uses the
	// caller's deadline and leaves the handler its full timeout. Use a whole number of milliseconds
	// from 0 through 4294967295. The server rejects a wait longer than the handler timeout with
	// INVALID_ARGUMENT. A server-zd release before 0.1.38 ignores LockWait and returns
	// RPCLockConflictError at once on contention. Since 1.45.17.
	LockWait *time.Duration
	// LockAttributes are acquired atomically for the RPC invocation.
	LockAttributes []AttributeLock
	// IsTransactional requests transactional reads and writes without requiring Attribute locks.
	// Channel deletions require this option to make a missing message abort all RPC writes.
	IsTransactional bool
	// LoadAttributeMaps includes every current instance of each AttributeMap in the RPC snapshot.
	LoadAttributeMaps []AttributeDef
	// LoadAttributeMapInstances includes exact AttributeMap instances in the RPC snapshot.
	LoadAttributeMapInstances []AttributeMapLoad
	// LoadChannels includes pending messages from the selected Channels in the RPC snapshot.
	LoadChannels []ChannelDef
	// LoadChannelMaps includes every current instance of each ChannelMap in the RPC snapshot.
	LoadChannelMaps []ChannelDef
	// LoadChannelMapInstances includes exact ChannelMap instance messages in the RPC snapshot.
	LoadChannelMapInstances []ChannelMapLoad
}

// RPCInvokeOptions adds runtime-selected map instances to one RPC invocation.
//
// The Client merges these selections with the RPC's registered RPCOptions. Invocation options
// cannot remove registered locks or loads. AttributeMap locks and loads remain independent; a
// read-modify-write RPC must include the same instance in both fields.
//
// RequestID sets the invocation's request ID, so a retried call applies its Flow state changes
// at most once.
type RPCInvokeOptions struct {
	// LockAttributeMapInstances are acquired with the RPC's registered Attribute locks.
	// Every lock must be created with LockAttributeMap.
	LockAttributeMapInstances []AttributeLock
	// LoadAttributeMapInstances adds exact AttributeMap instances to the RPC snapshot.
	LoadAttributeMapInstances []AttributeMapLoad
	// LoadChannelMapInstances adds exact ChannelMap instance messages to the RPC snapshot.
	LoadChannelMapInstances []ChannelMapLoad
	// RequestID identifies this invocation for Dex request deduplication, so a retried call does
	// not apply its Flow state changes twice. Nil, the default, sends a new SDK-generated UUID on
	// every call, so every call runs as a new request.
	//
	// Set a stable request ID when one logical call may be sent more than once. Examples are a
	// retry after a call whose outcome is unknown, such as one that ended with the caller's
	// context deadline or with UNAVAILABLE, and a Trigger that delivers each event at least once
	// and retries a failed delivery. Derive the ID from the
	// business event. When one event invokes several RPCs on the same Flow run, give each RPC its
	// own ID, such as the event ID followed by the RPC name. A non-nil RequestID must not be empty;
	// the Client returns an error before it sends the request. Dex Server sets no other length or
	// character rule.
	//
	// Dex applies an RPC's Flow state changes at most once per request ID. Dex Server records the
	// request ID and the reply when an attempt's result commits. What a later attempt with the
	// same request ID on the same Flow run returns depends on the RPC and on that attempt:
	//
	//   - A transactional or locking RPC, registered with RPCOptions.IsTransactional or
	//     RPCOptions.LockAttributes, returns the recorded reply before a Worker runs the handler.
	//   - Any other RPC runs its handler on a Worker again. When this attempt's result changes
	//     Flow state or records an event, Dex discards it and returns the recorded reply. When
	//     this attempt's result changes no Flow state and records no event, Dex returns its new
	//     output without looking up the request ID.
	//
	// Use a transactional or locking RPC when every repeat must return the recorded reply. For
	// example, a non-transactional handler that marks an event processed and returns "accepted"
	// returns "alreadyProcessed" to a repeat that sees the mark and writes nothing.
	//
	// A call that the Server fails before any commit records nothing, and a retry with the same
	// request ID runs the RPC again. Such failures include a Worker error, a lock conflict, and
	// the RPC's handler timeout, RPCOptions.Timeout, expiring while the handler runs.
	//
	// A call that ends on the caller's side has an unknown outcome. This happens when ctx is
	// canceled or its deadline expires before the reply arrives. The RPC may still commit after
	// the call returns. Retry it with the same request ID: when the first call committed, the
	// retry applies no changes again, and otherwise it runs the RPC. For a transactional or
	// locking RPC, the Server keeps running the first call after the caller leaves. A retry with
	// the same request ID joins that call while it is in flight, or returns its recorded reply
	// after it commits.
	//
	// For a transactional or locking RPC, a concurrent call with the same request ID waits for the
	// call in flight and returns its result. After an UNAVAILABLE error whose commit outcome is
	// unknown, a retry can run the handler again. Dex still commits only the first result, and the
	// retry returns its reply. For every RPC, side effects of the handler outside Dex, such as an
	// HTTP call, can repeat.
	//
	// Dex compares only the request ID, as it does for StartFlow. A call with a recorded request ID
	// is a repeat even when its RPC name, input, or options differ. Dex answers it as described
	// above and applies none of its Flow changes. Concurrent transactional or locking calls with
	// the same request ID share one handler execution, whatever their inputs. Dex Server 0.1.36
	// and earlier compare the whole request and reject a different request under a recorded
	// request ID with a *ServiceError whose Code is codes.InvalidArgument.
	//
	// Each Flow run keeps only its newest request IDs. The Server limit
	// limits.maxRequestIdsPerRun sets how many, 1000 by default, and each run keeps the value it
	// started with. Request IDs of other recorded Client requests to the run, such as Attribute
	// writes, count toward the same limit. A call with an older, forgotten request ID runs as a
	// new request. A new run of the same Flow ID starts with no recorded request IDs.
	//
	// After the Flow closes, a transactional or locking RPC with a recorded request ID still
	// returns its recorded reply, until Dex deletes the closed run after its retention period.
	// With a request ID that is not recorded, it returns FlowNotActiveOrNotFoundError.
	//
	// A run over its Flow state budget, the Server limit limits.maxFlowStateBytes, keeps no
	// request ID for a transactional or locking RPC that changes no Flow state. A retry of such an
	// RPC runs as a new request, and after the Flow closes it returns
	// FlowNotActiveOrNotFoundError. An RPC that changes Flow state keeps its request ID whenever
	// it commits.
	//
	// Deliver an event to a transactional RPC, retrying until the delivery succeeds:
	//
	//	// IncrementCounter is registered with &dex.RPCOptions{IsTransactional: true}.
	//	func deliverCounterEvent(ctx context.Context, client *dex.Client, event CounterEvent) error {
	//		requestID := event.ID + "/IncrementCounter"
	//		var total int
	//		return client.InvokeRPCWithOptions(
	//			ctx,
	//			event.FlowID,
	//			CounterFlow{}.IncrementCounter,
	//			event.Delta,
	//			&total,
	//			dex.RPCInvokeOptions{RequestID: &requestID},
	//		)
	//	}
	//
	// Each retry of deliverCounterEvent for the same event adds event.Delta at most once.
	//
	// Since 1.45.3.
	RequestID *string
	// RunID invokes the RPC on this run of the Flow ID instead of its active or latest run.
	// Empty, the default, keeps that behavior.
	//
	// Use it when the caller tracks one run, such as a parent that started a child Flow and
	// recorded its run ID. A query-only RPC, one without locks, transactional execution, or
	// durable effects, can read a closed run that Dex still retains. An RPC that needs an active
	// execution returns FlowNotActiveOrNotFoundError when that run is closed; it never runs on a
	// newer run of the same Flow ID. A run that does not exist, belongs to another Flow ID, or is
	// being deleted also returns FlowNotActiveOrNotFoundError. Request IDs are recorded per run,
	// so a retry with the same RequestID and RunID deduplicates against that run only.
	//
	// A RunID that is not a run ID in its canonical 36-character form returns a *ServiceError
	// whose Code is codes.InvalidArgument.
	//
	// Since 1.45.17.
	RunID string
}

// WaitForFlowOptions controls Flow-result hydration and the run Client.WaitForFlow waits for.
type WaitForFlowOptions struct {
	// NeedsResults asks Dex to include completed Step outputs.
	NeedsResults bool
	// RunID waits for this run of the Flow ID instead of its latest run. Empty, the default,
	// keeps that behavior.
	//
	// When the run has already closed, WaitForFlow returns its result at once, even when a newer
	// run of the same Flow ID is running. A run that does not exist, belongs to another Flow ID,
	// or is being deleted returns FlowNotFoundError. A RunID that is not a run ID in its canonical
	// 36-character form returns a *ServiceError whose Code is codes.InvalidArgument.
	//
	//	result, err := client.WaitForFlow(ctx, "order-42", dex.WaitForFlowOptions{RunID: childRunID})
	//
	// Since 1.45.17.
	RunID string
}

// WaitForStepCompletionOptions configures one durable Step completion wait.
//
// The Server does not read RequestID for this wait. RequestTimeout bounds the caller-visible request across transparent
// transport reattachments. Leave it zero to wait indefinitely.
// The Server caps each transport wait; the SDK reattaches without resetting RequestTimeout. A caller disconnect releases its wait slot.
// RequestTimeout must use whole seconds within int32 range.
//
//	options := dex.WaitForStepCompletionOptions{
//		RequestTimeout: time.Second * 10,
//	}
type WaitForStepCompletionOptions struct {
	// RequestID is sent with the wait request; the Server does not read it.
	RequestID string
	// RequestTimeout bounds the caller-visible request. Zero waits indefinitely.
	RequestTimeout time.Duration
}

// WaitForAttributeOptions configures one durable Attribute match wait.
//
// The Server does not read RequestID for this wait.
// RequestTimeout bounds the caller-visible request across transparent transport
// reattachments. Leave it zero to wait indefinitely. The Server caps each transport wait;
// the SDK reattaches without resetting RequestTimeout.
// A caller disconnect releases its wait slot.
// RequestTimeout must use whole seconds within int32 range.
//
//	options := dex.WaitForAttributeOptions{
//		RequestTimeout: time.Second * 10,
//	}
type WaitForAttributeOptions struct {
	// RequestID is sent with the wait request; the Server does not read it.
	RequestID string
	// RequestTimeout bounds the caller-visible request. Zero waits indefinitely.
	RequestTimeout time.Duration
}

// StopType selects how StopFlow ends an active Flow.
type StopType uint8

const (
	// CancelFlow requests cooperative cancellation.
	CancelFlow StopType = iota + 1
	// TerminateFlow ends the Flow immediately without cleanup.
	TerminateFlow
	// FailFlow marks the Flow failed with Reason.
	FailFlow
	// GracefulCompleteFlow completes the Flow once no Step is active, like a Step that returns
	// GracefulComplete.
	//
	// Use it to end a Flow successfully from outside its Steps, for example from a Step that
	// ends its own Flow through a Client. Active Steps keep running. Their decisions still
	// apply, so a Step that moves to another Step keeps the Flow running. The Flow closes with
	// FlowCompleted when the last active Step finishes, or at once when no Step is active.
	// StopOptions.Output becomes one of the Flow results. A Step waiting for Channel messages
	// or a Timer stays active until its wait ends.
	//
	// A later stop of any type still applies while the Flow waits. Another
	// GracefulCompleteFlow adds its output to the results. The server ignores Reason.
	//
	//	err := client.StopFlow(ctx, "session-42", dex.StopOptions{
	//		Type:   dex.GracefulCompleteFlow,
	//		Output: map[string]string{"summary": "user ended the session"},
	//	})
	//
	// It requires a server that supports the complete stop types; older servers reject it with
	// an invalid argument error.
	//
	// Since 1.45.6.
	GracefulCompleteFlow
	// ForceCompleteFlow completes the Flow at once, like a Step that returns ForceComplete.
	//
	// Use it to end a Flow successfully without waiting for its Steps. The server cancels
	// every active Step and discards their results. Results that Steps already returned
	// through GracefulComplete stay, and StopOptions.Output is added after them. The Flow
	// closes with FlowCompleted. Like the Step decision, the close waits until pending Attribute
	// Sync writes and transactional RPCs finish. The server ignores Reason.
	//
	//	err := client.StopFlow(ctx, "session-42", dex.StopOptions{
	//		Type:   dex.ForceCompleteFlow,
	//		Output: "closed by operator",
	//	})
	//
	// It requires a server that supports the complete stop types; older servers reject it with
	// an invalid argument error.
	//
	// Since 1.45.6.
	ForceCompleteFlow
)

// StopOptions configures Client.StopFlow.
type StopOptions struct {
	// Type selects cancel, terminate, fail, or complete behavior. Zero defaults to cooperative
	// cancellation.
	Type StopType
	// Reason explains the stop. TerminateFlow keeps it in the FlowClosed history event, and
	// FailFlow uses it as the Flow error message. The other types ignore it.
	Reason string
	// Output becomes a Flow result when Type is GracefulCompleteFlow or ForceCompleteFlow.
	//
	// The SDK encodes it like a Step decision output, so WaitForFlow with results returns it as
	// a StepCompletion whose StepType and StepExecutionID are empty. Nil adds no result. The
	// server rejects an output that exceeds its maximum value size. StopFlow returns an error
	// when Output is set for any other stop type.
	//
	// Since 1.45.6.
	Output any
	// RunID stops this run of the Flow ID instead of its active run. Empty, the default, keeps
	// that behavior.
	//
	// Use it to stop exactly the run the caller tracks. A stop with a RunID never affects a newer
	// run of the same Flow ID. When that run has already closed, or does not exist, StopFlow
	// returns FlowNotActiveOrNotFoundError, so the caller can treat the tracked run as already
	// stopped. A RunID that is not a run ID in its canonical 36-character form returns a
	// *ServiceError whose Code is codes.InvalidArgument.
	//
	//	err := client.StopFlow(ctx, "shipment-42", dex.StopOptions{RunID: claimedRunID})
	//	var notActive *dex.FlowNotActiveOrNotFoundError
	//	if errors.As(err, &notActive) {
	//		err = nil // The claimed run had already closed.
	//	}
	//
	// Since 1.45.17.
	RunID string
}

// StepExecutionID identifies one execution of a Step type within a Flow run.
type StepExecutionID struct {
	// StepType is the stable registered Step type.
	StepType string
	// ExecutionNumber defaults to one when omitted.
	ExecutionNumber *int32
}

// TimerID selects one Timer Condition within a Step execution.
type TimerID struct {
	// ConditionID targets a Condition configured with WithConditionID.
	ConditionID string
	// Index targets a zero-based Timer Condition position when non-nil.
	Index *int32
}

// TimeTravelType identifies the historical point selector used by Client.TimeTravel.
type TimeTravelType uint8

const (
	// TimeTravelToBeginning resumes before the first history event.
	TimeTravelToBeginning TimeTravelType = iota + 1
	// TimeTravelByHistoryEventTime resumes at the last eligible event by time.
	TimeTravelByHistoryEventTime
	// TimeTravelByStepType resumes before the first execution of a Step type.
	TimeTravelByStepType
	// TimeTravelByStepExecutionID resumes before an exact Step execution.
	TimeTravelByStepExecutionID
	// TimeTravelByEventID resumes right after the change that recorded a history event.
	//
	// Set TimeTravelOptions.EventID or CloneForkFlowOptions.EventID to the event's ID, as the
	// Server's history events report it. Events recorded together, such as a Step completion
	// and the Steps it starts, share one point, so the restored state includes them all. An
	// event inside a Step attempt resolves to the next point where the Flow can stop. The event
	// must still be in the run's history window.
	//
	// Since 1.45.5.
	TimeTravelByEventID
	// TimeTravelToCurrent selects the latest committed state of the source run's current run
	// attempt. Only Client.CloneForkFlow accepts it; it is also CloneForkFlowOptions' default.
	// Client.TimeTravel rejects it, because a Flow cannot return to the state it is in.
	//
	// Since 1.45.5.
	TimeTravelToCurrent
)

// SubFlowResetPolicy decides what happens to a SubFlow condition that a restored Step still
// waits on.
//
// Client.TimeTravel and Client.CloneForkFlow restore Steps from an earlier state. A restored
// Step whose WaitFor waits on SubFlow conditions names, in each condition, the child Flow that
// the Step started. The policy decides, per condition, whether the restored wait attaches to
// that child, restarts the child, fails the condition, or rejects the whole call.
//
// Attaching keeps the condition on its original child. When the child run has ended, its
// result completes the condition. When the child still runs, the condition keeps waiting for
// it. A child whose run no longer exists cannot be attached; the AttachElse policies then take
// their second action. Under CloneForkFlow, the source run's children report only to the
// source run, so a child that still runs cannot be attached either.
//
// Restarting starts the child again with the start it originally received. Under TimeTravel,
// the child keeps its Flow ID and a still-running run of it is terminated first. Under
// CloneForkFlow, the restart starts a new child Flow whose Flow ID derives from the new Flow
// ID, and the source run's child never changes. A child whose run no longer exists cannot be
// restarted, and the call fails.
//
// Failing completes the condition with a failed child result whose error type is
// FlowErrorSubFlowAbandoned; the Step's Execute receives it like any failed child. Under
// TimeTravel, a child that still runs is terminated.
//
// Rejecting fails the call with a *ServiceError whose Code is codes.FailedPrecondition, and
// nothing changes. Its Detail names each Step execution and child Flow ID that caused it.
//
//	_, err := client.TimeTravel(ctx, "order-123", dex.TimeTravelOptions{
//		Type:               dex.TimeTravelByStepType,
//		StepType:           "ShipOrder",
//		SubFlowResetPolicy: dex.SubFlowResetAttachElseFail,
//	})
//
// Since 1.45.5.
type SubFlowResetPolicy uint8

const (
	// SubFlowResetDefault leaves the choice to the Server, which uses
	// SubFlowResetAttachElseRestart.
	SubFlowResetDefault SubFlowResetPolicy = iota
	// SubFlowResetAlwaysRestart restarts every child, whether it ended or still runs.
	SubFlowResetAlwaysRestart
	// SubFlowResetAlwaysFail fails every condition, whether its child ended or still runs.
	SubFlowResetAlwaysFail
	// SubFlowResetAlwaysReject rejects the call when any restored Step waits on a SubFlow
	// condition.
	SubFlowResetAlwaysReject
	// SubFlowResetAttachElseRestart attaches each condition to its child and restarts a child
	// that cannot be attached.
	SubFlowResetAttachElseRestart
	// SubFlowResetAttachElseFail attaches each condition to its child and fails a condition
	// whose child cannot be attached.
	SubFlowResetAttachElseFail
	// SubFlowResetAttachElseReject attaches each condition to its child and rejects the call
	// when a child cannot be attached.
	SubFlowResetAttachElseReject
)

// TimeTravelStepMethod selects the Step method used as a time travel boundary.
type TimeTravelStepMethod uint8

const (
	// TimeTravelStepWaitFor resumes before the selected Step execution's WaitFor method.
	TimeTravelStepWaitFor TimeTravelStepMethod = iota + 1
	// TimeTravelStepExecute resumes before the selected Step execution's Execute method.
	TimeTravelStepExecute
)

// TimeTravelOptions configures Client.TimeTravel with exactly one historical point.
type TimeTravelOptions struct {
	// Type selects which time travel point field Dex reads.
	Type TimeTravelType
	// Reason is recorded with the time travel operation; empty leaves it unspecified.
	Reason string
	// HistoryEventTime supplies the time for TimeTravelByHistoryEventTime.
	HistoryEventTime time.Time
	// StepType supplies the stable Step type for TimeTravelByStepType.
	StepType string
	// StepExecutionID supplies the exact execution for TimeTravelByStepExecutionID.
	StepExecutionID string
	// StepMethod selects WaitFor or Execute when Type is TimeTravelByStepExecutionID.
	StepMethod TimeTravelStepMethod
	// SkipWritesReapply prevents replay of later RPCs, Channel publications, and Attribute writes; false reapplies them.
	SkipWritesReapply bool
	// EventID supplies the history event ID for TimeTravelByEventID. It must be positive for
	// that type and zero for the others.
	//
	// Since 1.45.5.
	EventID int64
	// SubFlowResetPolicy decides what happens to the SubFlow conditions that restored Steps
	// wait on. SubFlowResetDefault, the zero value, uses SubFlowResetAttachElseRestart.
	//
	// Since 1.45.5.
	SubFlowResetPolicy SubFlowResetPolicy
}

// CloneForkFlowOptions configures Client.CloneForkFlow: the copied point of the source run and
// the start of the new Flow.
//
// The zero value copies the latest committed state of the source Flow's latest run, keeps the
// source run's Flow configuration, task queue, and Flow timeout duration, and sends a new
// SDK-generated request ID.
//
// The point fields work as in TimeTravelOptions. Type selects which one Dex reads:
//
//   - zero or TimeTravelToCurrent: the latest committed state of the current run attempt;
//   - TimeTravelToBeginning: the state right after the source run started;
//   - TimeTravelByHistoryEventTime: HistoryEventTime;
//   - TimeTravelByStepType: StepType;
//   - TimeTravelByStepExecutionID: StepExecutionID and StepMethod;
//   - TimeTravelByEventID: EventID.
//
// Every point other than the current one must be inside the source run's history window.
// The state at the point must be running.
//
//	requestID := "branch-" + sessionID
//	result, err := client.CloneForkFlow(ctx, SessionFlow{}, sessionID, sessionID+"-branch", dex.CloneForkFlowOptions{
//		Type:      dex.TimeTravelByEventID,
//		EventID:   42,
//		RequestID: &requestID,
//		Reason:    "try another answer",
//	})
//
// Since 1.45.5.
type CloneForkFlowOptions struct {
	// SourceRunID selects the source run of the source Flow ID. Empty, the default, selects the
	// latest run. The source run may be closed.
	SourceRunID string
	// SourceRunAttempt selects the run attempt of the source run whose history holds the point.
	// Zero, the default, selects the current run attempt. The current point accepts only zero.
	SourceRunAttempt int32
	// Type selects the copied point. Zero selects TimeTravelToCurrent.
	Type TimeTravelType
	// HistoryEventTime supplies the time for TimeTravelByHistoryEventTime.
	HistoryEventTime time.Time
	// StepType supplies the stable Step type for TimeTravelByStepType.
	StepType string
	// StepExecutionID supplies the exact execution for TimeTravelByStepExecutionID.
	StepExecutionID string
	// StepMethod selects WaitFor or Execute when Type is TimeTravelByStepExecutionID.
	StepMethod TimeTravelStepMethod
	// EventID supplies the history event ID for TimeTravelByEventID.
	EventID int64
	// IDReusePolicy decides whether CloneForkFlow may start a run for a Flow ID that already
	// has a run, as StartFlowOptions.IDReusePolicy does for StartFlow.
	IDReusePolicy IDReusePolicy
	// AlreadyStarted chooses the result when Dex does not start a new run, as for StartFlow.
	// IgnoreError returns the existing run only when RequestID matches the request that
	// created it.
	AlreadyStarted *AlreadyStartedOptions
	// RequestID identifies one logical clone fork. Nil, the default, sends a new SDK-generated
	// UUID. Set a stable ID, together with AlreadyStarted.IgnoreError, to retry a call whose
	// outcome is unknown: a retry with the request ID of the new Flow's latest run copies
	// nothing again. A non-nil RequestID must not be empty.
	RequestID *string
	// ConfigOverride changes the Flow configuration copied from the source run. Nil fields keep
	// the source run's values.
	ConfigOverride *FlowConfig
	// TaskQueue names the task queue of the new Flow. Empty, the default, keeps the source
	// run's task queue; DefaultTaskQueue selects the default task queue. Set a task queue when
	// Workers pick their Flows by task queue, so that the source run's Workers do not run the
	// new Flow's Steps. Names follow StartFlowOptions.TaskQueue.
	TaskQueue string
	// Attributes are Attribute writes applied after the copy, in the same change that creates
	// the new Flow. Build them with InitialAttribute and InitialAttributeMapValue of the Flow
	// passed to CloneForkFlow.
	Attributes []InitialAttributeDef
	// Timeout sets the new Flow's Flow timeout, counted from the call, in whole seconds. Nil
	// or zero keeps the source run's Flow timeout duration, also counted from the call; a
	// source run without a Flow timeout gives a new Flow without one. The new Flow keeps the
	// source run's timeout policy and handler options. Negative values are rejected.
	Timeout *time.Duration
	// Reason explains the clone fork. Dex records it with the new Flow's start.
	Reason string
	// SubFlowResetPolicy decides what happens to the SubFlow conditions that copied Steps wait
	// on. SubFlowResetDefault, the zero value, uses SubFlowResetAttachElseRestart. A child that
	// ended attaches; a child that still runs takes the policy's second action.
	SubFlowResetPolicy SubFlowResetPolicy
}

// CloneForkFlowResult describes the Flow run that Client.CloneForkFlow created and the copied
// point of the source run.
//
// Since 1.45.5.
type CloneForkFlowResult struct {
	// RunID is the run ID of the new Flow's run.
	RunID string
	// SourceRunID is the run ID of the source run.
	SourceRunID string
	// SourceRunAttempt is the run attempt of the source run that holds the copied point.
	SourceRunAttempt int32
	// SourceEventID is the ID of the last source history event that the copied point includes.
	SourceEventID int64
}
