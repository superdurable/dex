// Legacy Materials in this file remain under their original licenses.
// See LEGACY_NOTICES.md.

// Modifications Copyright (c) 2026 Super Durable, Inc.
//
// Modifications after the Legacy Cutoff are licensed under the
// Sustainable Use License 1.0.
// Legacy Materials remain under their original licenses.
// See LICENSE and LEGACY_NOTICES.md.

package dex

import (
	"errors"
	"fmt"
	"strings"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

var (
	errInvalidInvocationContext = errors.New("dex: invalid invocation context")
)

func rpcFailureForLog(failure error) any {
	code := status.Code(failure)
	var serviceFailure *ServiceError
	if errors.As(failure, &serviceFailure) && serviceFailure != nil {
		code = serviceFailure.Code
	}
	switch code {
	case codes.Unauthenticated:
		return "UNAUTHENTICATED: Check the credentials configured for Dex."
	case codes.PermissionDenied:
		return "PERMISSION_DENIED: Check that the credentials have permission for this Dex operation."
	default:
		return failure
	}
}

// AttributeMapNotLoadedError reports an AttributeMap entry read omitted by invocation options.
type AttributeMapNotLoadedError struct {
	// Name is the AttributeMap name or its physical instance name.
	Name string
}

// Error describes the missing AttributeMap load.
func (e *AttributeMapNotLoadedError) Error() string {
	return fmt.Sprintf("dex: AttributeMap %q was not loaded for this invocation", e.Name)
}

// ChannelMessagesNotLoadedError reports pending messages omitted by invocation options.
type ChannelMessagesNotLoadedError struct {
	// Name is the Channel or ChannelMap physical name.
	Name string
}

// Error describes the missing pending-message load.
func (e *ChannelMessagesNotLoadedError) Error() string {
	return fmt.Sprintf("dex: Channel messages for %q were not loaded for this invocation", e.Name)
}

// AttributeNotFoundError reports a missing invocation attribute.
type AttributeNotFoundError struct {
	// AttributeName is the stable Attribute or AttributeMap name.
	AttributeName string
	// Instance is the missing map instance, or empty for a single Attribute.
	Instance string
}

// FlowDefinitionError reports an invalid or unregistered Flow definition.
type FlowDefinitionError struct {
	// FlowType identifies the invalid or unregistered Flow when known.
	FlowType string
	// Definition identifies the invalid Step, RPC, Attribute, or Channel when known.
	Definition string
	// Err preserves the developer-actionable contract violation.
	Err error
}

// Error formats the Flow definition and its underlying contract violation.
func (e *FlowDefinitionError) Error() string {
	if e == nil {
		return "<nil>"
	}
	prefix := "dex: flow definition"
	if e.FlowType != "" {
		prefix = fmt.Sprintf("dex: flow %q definition", e.FlowType)
	}
	if e.Definition != "" {
		prefix += " " + e.Definition
	}
	if e.Err == nil {
		return prefix
	}
	return prefix + ": " + e.Err.Error()
}

// Unwrap returns the underlying definition violation.
func (e *FlowDefinitionError) Unwrap() error {
	return e.Err
}

// InvalidStepResultError reports an invalid Worker handler result.
type InvalidStepResultError struct {
	// FlowType identifies the containing Flow.
	FlowType string
	// StepType identifies the Step, or empty for an RPC.
	StepType string
	// Method is WaitFor, Execute, or the RPC name.
	Method string
	// Err preserves the violated result contract.
	Err error
}

// Error formats the handler location and invalid-result detail.
func (e *InvalidStepResultError) Error() string {
	if e == nil {
		return "<nil>"
	}
	prefix := fmt.Sprintf("dex: flow %q", e.FlowType)
	if e.StepType != "" {
		prefix += fmt.Sprintf(" step %q", e.StepType)
	}
	if e.Method != "" {
		prefix += " " + e.Method
	}
	if e.Err == nil {
		return prefix + " returned an invalid result"
	}
	return prefix + ": " + e.Err.Error()
}

// Unwrap returns the underlying result-contract violation.
func (e *InvalidStepResultError) Unwrap() error {
	return e.Err
}

// MissingAttributeLockError reports a handler invocation that wrote a declared Attribute, or
// published to a declared Channel, without registering the lock that the definition requires.
//
// A definition declares its lock requirement with WritesRequireLock, WritesRequireAttributeLock,
// or PublishesRequireAttributeLock. After a WaitFor, Execute, or RPC handler returns, the Worker
// compares each such write and publish with the locks that the handler registered. When a required
// lock is missing, the Worker fails the invocation with this error. Dex then discards the
// Attribute writes, Channel publications, and other changes buffered for the invocation's result.
// Stream writes that the Step already sent and external side effects stay.
//
// Dex reports it like any other handler error. It retries a Step method under the Step's retry
// policy and returns the failure to the RPC caller. A retry runs the same handler with the same
// registered locks, so it fails again unless the handler takes another path.
//
// Fix the handler registration. Add the lock to StepOptions.WaitForLockAttributes,
// StepOptions.ExecuteLockAttributes, or RPCOptions.LockAttributes. Locks added for one call, such
// as RPCInvokeOptions.LockAttributeMapInstances or StepOptions passed with WithStepOptions, do not
// satisfy the requirement.
//
// The value exists only inside the Worker. A Client that invokes the RPC receives a
// *WorkerInvocationError whose Worker.Type is "*dex.MissingAttributeLockError" and whose
// Worker.Detail is this error's message.
//
// Example:
//
//	err := client.InvokeRPC(ctx, flowID, flow.AddItem, item, new(dex.None))
//	var invocationErr *dex.WorkerInvocationError
//	if errors.As(err, &invocationErr) && invocationErr.Worker != nil &&
//		invocationErr.Worker.Type == "*dex.MissingAttributeLockError" {
//		log.Printf("register the required lock on the RPC: %s", invocationErr.Worker.Detail)
//	}
//
// Since 1.45.17.
type MissingAttributeLockError struct {
	// FlowType identifies the Flow whose handler ran.
	FlowType string
	// StepType identifies the Step, or is empty for an RPC.
	StepType string
	// Method is "WaitFor", "Execute", or "RPC".
	Method string
	// RPCName is the RPC name for an RPC invocation, or empty for a Step method.
	RPCName string
	// Accesses lists every write and publish whose required lock was missing. Attribute writes
	// come first in the order the handler first wrote each key, then Channel publishes in the order
	// the handler first published to each Channel or ChannelMap instance.
	Accesses []MissingAttributeLockAccess
}

// MissingAttributeLockAccess names one write or publish whose required lock the handler did not
// register.
//
// Since 1.45.17.
type MissingAttributeLockAccess struct {
	// Kind is "Attribute", "AttributeMap", "Channel", or "ChannelMap".
	Kind string
	// Name is the Attribute, AttributeMap, Channel, or ChannelMap name.
	Name string
	// Instance is the AttributeMap or ChannelMap instance, or empty for a singleton definition.
	Instance string
	// LockAttributeName is the name of the Attribute or AttributeMap whose lock is required.
	LockAttributeName string
	// LockInstance is the AttributeMap instance whose lock is required, or empty when the required
	// lock is a singleton Attribute's lock.
	LockInstance string
}

// Error names the handler, each access with its required lock, and how to fix the registration.
func (e *MissingAttributeLockError) Error() string {
	if e == nil {
		return "<nil>"
	}
	handler := fmt.Sprintf("flow %q step %q %s", e.FlowType, e.StepType, e.Method)
	if e.Method == requiredLockMethodRPC {
		handler = fmt.Sprintf("flow %q RPC %q", e.FlowType, e.RPCName)
	}
	accesses := make([]string, 0, len(e.Accesses))
	for _, access := range e.Accesses {
		operation := "wrote"
		if access.Kind == "Channel" || access.Kind == "ChannelMap" {
			operation = "published to"
		}
		target := fmt.Sprintf("%s %q", access.Kind, access.Name)
		if access.Instance != "" {
			target += fmt.Sprintf(" instance %q", access.Instance)
		}
		lock := fmt.Sprintf("Attribute %q", access.LockAttributeName)
		if access.LockInstance != "" {
			lock = fmt.Sprintf("AttributeMap %q instance %q", access.LockAttributeName, access.LockInstance)
		}
		accesses = append(accesses, fmt.Sprintf("%s %s without the required lock of %s", operation, target, lock))
	}
	return fmt.Sprintf(
		"dex: %s %s; register the lock in the handler's StepOptions or RPCOptions",
		handler,
		strings.Join(accesses, ", "),
	)
}

// HardDeleteAttributeUnsupportedError reports a hard-delete Attribute write to a Server that cannot keep it out of history.
//
// Attributes defined with HardDeleteOnNull require Server protocol version 3 or later. Older Servers
// would ignore the hard-delete marker and store the value in Flow history, so the SDK refuses the
// write instead. Client.StartFlow returns this error before sending initial values. A Step or RPC
// that writes such an Attribute fails with this error, and Dex retries it according to its retry
// policy. Upgrade the Dex Server to resolve it.
//
// Example:
//
//	var unsupported *dex.HardDeleteAttributeUnsupportedError
//	if errors.As(err, &unsupported) {
//		log.Printf("upgrade Dex: %s needs protocol %d", unsupported.AttributeName, unsupported.RequiredServerProtocolVersion)
//	}
type HardDeleteAttributeUnsupportedError struct {
	// AttributeName is the physical Attribute key of the refused write, including any map instance.
	AttributeName string
	// NegotiatedServerProtocol is the protocol version agreed with the Server.
	NegotiatedServerProtocol uint32
	// RequiredServerProtocolVersion is the minimum Server protocol version for hard-delete Attributes.
	RequiredServerProtocolVersion uint32
}

// Error describes the refused write and the required Server protocol version.
func (e *HardDeleteAttributeUnsupportedError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf(
		"dex: hard-delete attribute %q requires Server protocol %d or later, but the Server negotiated %d",
		e.AttributeName,
		e.RequiredServerProtocolVersion,
		e.NegotiatedServerProtocol,
	)
}

// TaskQueueUnsupportedError reports a named task queue sent to a Server that cannot route it.
//
// Named task queues require Server protocol version 5 or later. An older Server would ignore the
// task queue and run the work on the default task queue, so the SDK refuses instead.
// Worker.Start returns this error when PullWorkerOptions.TaskQueue is set.
// Client.StartFlow returns it, before sending the request, when StartFlowOptions.TaskQueue is set.
// A Step whose WaitFor starts a SubFlow with SubFlowOptions.TaskQueue fails with this error, and
// Dex retries it according to its retry policy.
// Upgrade the Dex Server to resolve it.
//
// Example:
//
//	var unsupported *dex.TaskQueueUnsupportedError
//	if errors.As(err, &unsupported) {
//		log.Printf("upgrade Dex: task queue %s needs protocol %d", unsupported.TaskQueue, unsupported.RequiredServerProtocolVersion)
//	}
//
// Since 1.45.2.
type TaskQueueUnsupportedError struct {
	// TaskQueue is the refused task queue name.
	TaskQueue string
	// NegotiatedServerProtocol is the protocol version agreed with the Server.
	NegotiatedServerProtocol uint32
	// RequiredServerProtocolVersion is the minimum Server protocol version for named task queues.
	RequiredServerProtocolVersion uint32
}

// Error describes the refused task queue and the required Server protocol version.
func (e *TaskQueueUnsupportedError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf(
		"dex: task queue %q requires Server protocol %d or later, but the Server negotiated %d",
		e.TaskQueue,
		e.RequiredServerProtocolVersion,
		e.NegotiatedServerProtocol,
	)
}

// CloneForkFlowUnsupportedError reports a Client.CloneForkFlow call to a Server that has no
// CloneForkFlow.
//
// CloneForkFlow requires Server protocol version 6 or later, which server-zd 0.1.33 and later
// releases provide. Client.CloneForkFlow returns this error before it sends the request when
// the Server negotiated an older protocol. Nothing was created. Upgrade the Dex Server to
// resolve it.
//
// Example:
//
//	var unsupported *dex.CloneForkFlowUnsupportedError
//	if errors.As(err, &unsupported) {
//		log.Printf("upgrade Dex: CloneForkFlow needs protocol %d", unsupported.RequiredServerProtocolVersion)
//	}
//
// Since 1.45.5.
type CloneForkFlowUnsupportedError struct {
	// NegotiatedServerProtocol is the protocol version agreed with the Server.
	NegotiatedServerProtocol uint32
	// RequiredServerProtocolVersion is the minimum Server protocol version for CloneForkFlow.
	RequiredServerProtocolVersion uint32
}

// Error describes the required Server protocol version and server-zd release.
func (e *CloneForkFlowUnsupportedError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf(
		"dex: CloneForkFlow requires Server protocol %d or later (%s or later), but the Server negotiated %d",
		e.RequiredServerProtocolVersion,
		cloneForkFlowServerZDRelease,
		e.NegotiatedServerProtocol,
	)
}

// GracefulCompletionConditionUnsupportedError reports a Wait with a graceful completion
// condition for a Server that cannot evaluate it.
//
// The condition that GracefulCompletionRequested returns requires Server protocol version 7 or
// later, which server-zd 0.1.34 and later releases provide. An older Server would drop the
// condition, so a Wait with only that condition would not wait at all. The SDK refuses instead.
// A Step whose WaitFor returns such a Wait fails with this error, and Dex retries it according
// to its retry policy. Upgrade the Dex Server to resolve it.
//
// Example:
//
//	var unsupported *dex.GracefulCompletionConditionUnsupportedError
//	if errors.As(err, &unsupported) {
//		log.Printf("upgrade Dex: the graceful completion condition needs protocol %d", unsupported.RequiredServerProtocolVersion)
//	}
//
// Since 1.45.6.
type GracefulCompletionConditionUnsupportedError struct {
	// NegotiatedServerProtocol is the protocol version agreed with the Server.
	NegotiatedServerProtocol uint32
	// RequiredServerProtocolVersion is the minimum Server protocol version for the graceful
	// completion condition.
	RequiredServerProtocolVersion uint32
}

// Error describes the required Server protocol version.
func (e *GracefulCompletionConditionUnsupportedError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf(
		"dex: the graceful completion condition requires Server protocol %d or later, but the Server negotiated %d",
		e.RequiredServerProtocolVersion,
		e.NegotiatedServerProtocol,
	)
}

// ValueMappingError reports a Dex value conversion failure.
type ValueMappingError struct {
	// Operation describes whether encoding, decoding, indexing, or hydration failed.
	Operation string
	// Err preserves the serializer or type-conversion failure.
	Err error
}

// Error formats the value operation and underlying mapping failure.
func (e *ValueMappingError) Error() string {
	if e == nil {
		return "<nil>"
	}
	prefix := "dex: map value"
	if e.Operation != "" {
		prefix = "dex: " + e.Operation + " value"
	}
	if e.Err == nil {
		return prefix
	}
	return prefix + ": " + e.Err.Error()
}

// Unwrap returns the underlying value-mapping failure.
func (e *ValueMappingError) Unwrap() error {
	return e.Err
}

// Error identifies the missing Attribute or Attribute-map instance.
func (e *AttributeNotFoundError) Error() string {
	if e.Instance == "" {
		return fmt.Sprintf("dex: attribute %q not found", e.AttributeName)
	}
	return fmt.Sprintf(
		"dex: attribute map %q instance %q not found",
		e.AttributeName,
		e.Instance,
	)
}

// BlobMessageTooLargeError reports a blob value that alone exceeds a gRPC message size limit.
//
// Dex stores large Attribute, Channel, and RPC values as blobs and the SDK hydrates
// them with LoadBlobs. The SDK first requests every uncached blob in one LoadBlobs
// call. When that response exceeds a gRPC message size limit, the SDK splits the
// request in half and retries each half, so the batch size never needs tuning. This
// error means a single blob still does not fit in one response.
//
// The limit that rejected the response is either the SDK's GrpcMaxMessageBytes on
// ClientOptions or WorkerOptions, or the Dex server's api.grpcMaxMessageBytes. Err
// keeps gRPC's status, whose message states the response size and the limit. The SDK's
// receive limit yields RESOURCE_EXHAUSTED. The Dex server's send limit yields
// OUT_OF_RANGE. Raise the smaller limit above the value size plus envelope headroom, or
// split the value across several Attributes or AttributeMap instances.
//
// Changed in 1.38.0: the SDK also splits a batch that the Dex server rejects with
// OUT_OF_RANGE for exceeding its send limit, so Err may carry OUT_OF_RANGE. A
// RESOURCE_EXHAUSTED or OUT_OF_RANGE status splits the batch only when its message names
// a gRPC message size limit.
//
// A Client call returns this error wrapped in a ServiceError. A Worker reports it as an
// INTERNAL Step or RPC failure whose detail names the Flow ID, the blob ID, and the gRPC status
// code. The detail omits the text of Err, and the Worker logs the full error locally.
//
// Changed in 1.45.18: the Worker failure detail no longer includes the text of Err.
//
//	var tooLarge *dex.BlobMessageTooLargeError
//	if errors.As(err, &tooLarge) {
//		log.Printf("Flow %s blob %s exceeds the gRPC limit: %v",
//			tooLarge.FlowID, tooLarge.BlobID, tooLarge.Err)
//	}
type BlobMessageTooLargeError struct {
	// FlowID is the Flow ID that owns the blob.
	FlowID string
	// BlobID is the Dex blob ID of the value that did not fit.
	BlobID string
	// Err is the gRPC status returned for the single-blob LoadBlobs call: RESOURCE_EXHAUSTED
	// for the SDK's receive limit, or OUT_OF_RANGE for the Dex server's send limit.
	Err error
}

// Error identifies the Flow ID, blob ID, and gRPC size failure.
func (e *BlobMessageTooLargeError) Error() string {
	if e == nil {
		return "<nil>"
	}
	return fmt.Sprintf(
		"dex: blob %q of Flow ID %q exceeds the gRPC message size limit: %v",
		e.BlobID,
		e.FlowID,
		e.Err,
	)
}

// Unwrap returns the gRPC RESOURCE_EXHAUSTED or OUT_OF_RANGE status.
func (e *BlobMessageTooLargeError) Unwrap() error {
	return e.Err
}

// ServiceError reports a FlowService failure.
type ServiceError struct {
	// Op is the SDK operation that failed.
	Op string
	// FlowID is the targeted Flow ID, or empty for service-wide operations.
	FlowID string
	// Code is the outer gRPC status code.
	Code codes.Code
	// SubStatus is Dex's specific error classification.
	SubStatus ErrorSubStatus
	// Detail is the most specific server or transport message available.
	Detail string
	cause  error
	// hasDexErrorDetails reports a status that carried a ServiceErrorResponse.
	hasDexErrorDetails bool
}

// Error formats operation, Flow identity, gRPC code, and detail.
func (e *ServiceError) Error() string {
	if e == nil {
		return "<nil>"
	}
	prefix := "dex"
	if e.Op != "" {
		prefix += ": " + e.Op
	}
	if e.FlowID != "" {
		prefix += fmt.Sprintf(" flow %q", e.FlowID)
	}
	if e.Detail == "" {
		return fmt.Sprintf("%s: %s", prefix, e.Code)
	}
	return fmt.Sprintf("%s: %s: %s", prefix, e.Code, e.Detail)
}

// Unwrap returns the original gRPC transport failure.
func (e *ServiceError) Unwrap() error {
	return e.cause
}

// FlowAlreadyStartedError reports a duplicate Flow start.
type FlowAlreadyStartedError struct {
	// ServiceError contains the failed StartFlow metadata.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *FlowAlreadyStartedError) Unwrap() error {
	return e.ServiceError
}

// FlowClosingError reports that a request arrived while Dex was closing a Flow.
// Re-read the retained terminal Flow state before deciding whether to retry or take another action.
// Match it with errors.As to avoid depending on the service error text:
//
//	import (
//		"context"
//		"errors"
//		"github.com/superdurable/dex/sdk-go/dex"
//	)
//
//	func readTerminalFlowAfterClosing(ctx context.Context, client *dex.Client, flowID string, callErr error) (dex.FlowResult, error) {
//		var closing *dex.FlowClosingError
//		if errors.As(callErr, &closing) {
//			return client.WaitForFlow(ctx, flowID, dex.WaitForFlowOptions{})
//		}
//		return dex.FlowResult{}, callErr
//	}
type FlowClosingError struct {
	// ServiceError contains the rejected operation and original transport failure.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *FlowClosingError) Unwrap() error {
	return e.ServiceError
}

// FlowNotFoundError reports a missing Flow for an existing-Flow operation.
type FlowNotFoundError struct {
	// ServiceError contains the failed existing-Flow operation metadata.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *FlowNotFoundError) Unwrap() error {
	return e.ServiceError
}

// FlowNotActiveOrNotFoundError reports a missing Flow or an operation that cannot use a closed Flow.
// InvokeRPC also returns this error when a query-only RPC finds no readable execution.
// A query-only RPC without locks, transactionality, durable effects, or server-required transactional routing can
// read a retained terminal execution. At that confirmed read boundary, treat this error as not found.
// For mutations and active-only RPCs, this error does not distinguish missing from closed Flows
// or prove that the requested work succeeded. Other service and Worker failures remain distinct.
// Use errors.As to match the error and access its ServiceError metadata:
//
//	var unavailable *dex.FlowNotActiveOrNotFoundError
//	if errors.As(err, &unavailable) {
//		return unavailable
//	}
type FlowNotActiveOrNotFoundError struct {
	// ServiceError contains the failed operation's metadata and original transport cause.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *FlowNotActiveOrNotFoundError) Unwrap() error {
	return e.ServiceError
}

// WorkerInvocationError reports a Worker task or user-handler failure.
type WorkerInvocationError struct {
	// ServiceError contains the outer Dex service failure.
	*ServiceError
	// Worker preserves the original Worker-side status, type, and detail.
	Worker *WorkerError
}

// Unwrap returns the outer service failure.
func (e *WorkerInvocationError) Unwrap() error {
	return e.ServiceError
}

// RPCLockConflictError reports concurrent RPC lock contention.
type RPCLockConflictError struct {
	// ServiceError contains the aborted RPC metadata.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *RPCLockConflictError) Unwrap() error {
	return e.ServiceError
}

// LongPollTimeoutError reports an expired server long poll.
type LongPollTimeoutError struct {
	// ServiceError contains the timed-out wait metadata.
	*ServiceError
}

// RequestTimeoutError reports that a caller-visible request budget expired.
type RequestTimeoutError struct {
	// ServiceError contains the timed-out wait metadata.
	*ServiceError
}

// ChannelMessageNotFoundError reports a pending message ID that no longer exists.
type ChannelMessageNotFoundError struct {
	// ServiceError contains the failed deletion metadata.
	*ServiceError
}

// Unwrap returns the shared service failure.
func (e *ChannelMessageNotFoundError) Unwrap() error {
	return e.ServiceError
}

// Unwrap returns the shared service failure.
func (e *LongPollTimeoutError) Unwrap() error {
	return e.ServiceError
}

// Unwrap returns the shared service failure.
func (e *RequestTimeoutError) Unwrap() error {
	return e.ServiceError
}

// WorkerError preserves the original Worker task failure.
type WorkerError struct {
	// Code is the original Worker gRPC status.
	Code codes.Code
	// Type is the original Worker error or exception type.
	Type string
	// Detail is the original Worker-provided message.
	Detail string
}

// ErrorSubStatus is Dex's diagnostic service error classification.
type ErrorSubStatus uint8

const (
	// ErrorSubStatusUncategorized means Dex returned no specific status.
	ErrorSubStatusUncategorized ErrorSubStatus = iota + 1
	// ErrorSubStatusFlowAlreadyStarted identifies a Flow ID reuse conflict.
	ErrorSubStatusFlowAlreadyStarted
	// ErrorSubStatusFlowNotFound identifies an unknown or inactive Flow.
	ErrorSubStatusFlowNotFound
	// ErrorSubStatusWorkerAPI identifies a failed Step or RPC invocation.
	ErrorSubStatusWorkerAPI
	// ErrorSubStatusLongPollTimeout identifies an active wait whose deadline elapsed.
	ErrorSubStatusLongPollTimeout
	// ErrorSubStatusChannelMessageNotFound identifies a pending message that no longer exists.
	ErrorSubStatusChannelMessageNotFound
	// ErrorSubStatusRequestTimeout identifies an expired caller-visible request budget.
	ErrorSubStatusRequestTimeout
	// ErrorSubStatusFlowClosing identifies an update-class request rejected during Flow close cleanup.
	ErrorSubStatusFlowClosing
)

type flowTargetRequirement uint8

const (
	flowTargetNone flowTargetRequirement = iota
	flowTargetExisting
	flowTargetActive
)

func translateRPCError(
	err error,
	op string,
	flowID string,
	requirement flowTargetRequirement,
) error {
	if err == nil {
		return nil
	}
	rpcStatus, ok := status.FromError(err)
	if !ok {
		return err
	}
	serviceError := &ServiceError{
		Op:        op,
		FlowID:    flowID,
		Code:      rpcStatus.Code(),
		SubStatus: ErrorSubStatusUncategorized,
		Detail:    rpcStatus.Message(),
		cause:     err,
	}
	var response *dexpb.ServiceErrorResponse
	for _, detail := range rpcStatus.Details() {
		if malformed, isMalformed := detail.(error); isMalformed {
			serviceError.Detail = fmt.Sprintf(
				"Dex returned malformed error details: %v",
				malformed,
			)
			return serviceError
		}
		var isDexError bool
		response, isDexError = detail.(*dexpb.ServiceErrorResponse)
		if isDexError {
			break
		}
	}
	if response == nil {
		return serviceError
	}
	serviceError.hasDexErrorDetails = true
	serviceError.SubStatus = mapErrorSubStatus(response.SubStatus)
	if response.Detail != "" {
		serviceError.Detail = response.Detail
	}
	switch serviceError.SubStatus {
	case ErrorSubStatusFlowAlreadyStarted:
		return &FlowAlreadyStartedError{ServiceError: serviceError}
	case ErrorSubStatusFlowClosing:
		return &FlowClosingError{ServiceError: serviceError}
	case ErrorSubStatusFlowNotFound:
		switch requirement {
		case flowTargetExisting:
			return &FlowNotFoundError{ServiceError: serviceError}
		case flowTargetActive:
			return &FlowNotActiveOrNotFoundError{ServiceError: serviceError}
		default:
			return serviceError
		}
	case ErrorSubStatusWorkerAPI:
		if serviceError.Code == codes.Aborted {
			return &RPCLockConflictError{ServiceError: serviceError}
		}
		return &WorkerInvocationError{
			ServiceError: serviceError,
			Worker:       mapWorkerError(response),
		}
	case ErrorSubStatusLongPollTimeout:
		return &LongPollTimeoutError{ServiceError: serviceError}
	case ErrorSubStatusRequestTimeout:
		return &RequestTimeoutError{ServiceError: serviceError}
	case ErrorSubStatusChannelMessageNotFound:
		return &ChannelMessageNotFoundError{ServiceError: serviceError}
	default:
		return serviceError
	}
}

func mapWorkerError(response *dexpb.ServiceErrorResponse) *WorkerError {
	if response.OriginalWorkerErrorDetail == "" &&
		response.OriginalWorkerErrorType == "" &&
		response.OriginalWorkerErrorStatus == 0 {
		return nil
	}
	return &WorkerError{
		Code:   codes.Code(response.OriginalWorkerErrorStatus),
		Type:   response.OriginalWorkerErrorType,
		Detail: response.OriginalWorkerErrorDetail,
	}
}

func mapErrorSubStatus(subStatus dexpb.ErrorSubStatus) ErrorSubStatus {
	switch subStatus {
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_ALREADY_STARTED:
		return ErrorSubStatusFlowAlreadyStarted
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_NOT_EXISTS:
		return ErrorSubStatusFlowNotFound
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_WORKER_API_ERROR:
		return ErrorSubStatusWorkerAPI
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_LONG_POLL_TIME_OUT:
		return ErrorSubStatusLongPollTimeout
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_CHANNEL_MESSAGE_NOT_FOUND:
		return ErrorSubStatusChannelMessageNotFound
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_REQUEST_TIMEOUT:
		return ErrorSubStatusRequestTimeout
	case dexpb.ErrorSubStatus_ERROR_SUB_STATUS_FLOW_CLOSING:
		return ErrorSubStatusFlowClosing
	default:
		return ErrorSubStatusUncategorized
	}
}

func newFlowDefinitionError(
	flowType string,
	definition string,
	err error,
) error {
	var existing *FlowDefinitionError
	if errors.As(err, &existing) {
		return err
	}
	return &FlowDefinitionError{
		FlowType:   flowType,
		Definition: definition,
		Err:        err,
	}
}

func wrapValueMappingError(operation string, err error) error {
	if err == nil {
		return nil
	}
	var existing *ValueMappingError
	if errors.As(err, &existing) {
		return err
	}
	return &ValueMappingError{Operation: operation, Err: err}
}
