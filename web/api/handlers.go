// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	maxRequestBytes = 1 << 20
	// DefaultHistoryWaitTimeout limits the wait for new Flow history events.
	// Finish before common 60-second proxy timeouts.
	DefaultHistoryWaitTimeout = 50 * time.Second
)

// serverProtocolUnsupportedCode marks a request for an option the connected server's protocol lacks.
const serverProtocolUnsupportedCode = "SERVER_PROTOCOL_UNSUPPORTED"

type handler struct {
	client             dexpb.FlowServiceClient
	serverEngine       *ServerEngineResolver
	webVersion         string
	localCodecServer   LocalCodecServerSettings
	historyWaitTimeout time.Duration
}

// HandlerConfig holds the optional settings of RegisterHandlersWithConfig.
type HandlerConfig struct {
	// WebVersion defaults empty and names the build that serves Dex Web, such as "dex-web 1.45.11".
	// GET /api/server-info reports it as webVersion; empty means unknown.
	WebVersion string
	// LocalCodecServer defaults empty. GET /api/codec-server reports it.
	LocalCodecServer LocalCodecServerSettings
	// HistoryWaitTimeout limits GET /api/flows/wait. Nonpositive values use DefaultHistoryWaitTimeout.
	HistoryWaitTimeout time.Duration
}

// LocalCodecServerSettings names a local codec server that the browser calls directly.
type LocalCodecServerSettings struct {
	// Endpoint is the codec server base URL, such as http://127.0.0.1:53124; empty means none.
	Endpoint string `json:"endpoint"`
	// Token is sent as "Authorization: Bearer <token>" on every /encode and /decode request.
	Token string `json:"token"`
}

// codecServerResponse is what GET /api/codec-server returns.
type codecServerResponse struct {
	// Configured is false when Dex Web knows no codec server; Endpoint and Token are then empty.
	Configured bool   `json:"configured"`
	Endpoint   string `json:"endpoint"`
	Token      string `json:"token"`
}

// serverInfoResponse is what GET /api/server-info returns.
type serverInfoResponse struct {
	ServerEngine string `json:"serverEngine"`
	// CurrentProtocolVersion is 0 when the server does not report one or cannot answer.
	CurrentProtocolVersion uint32 `json:"currentProtocolVersion"`
	// MinimumSupportedProtocolVersion is 0 when the server does not report one or cannot answer.
	MinimumSupportedProtocolVersion uint32 `json:"minimumSupportedProtocolVersion"`
	// ServerVersion is empty when the server does not report one or cannot answer.
	ServerVersion string `json:"serverVersion"`
	// WebVersion is empty when the Dex Web build is unknown.
	WebVersion string `json:"webVersion"`
}

// RegisterHandlers registers the Dex Web API routes for client with the default HandlerConfig.
func RegisterHandlers(mux *http.ServeMux, client dexpb.FlowServiceClient) {
	RegisterHandlersWithConfig(mux, client, HandlerConfig{})
}

// RegisterHandlersWithConfig registers the Dex Web API routes for client.
func RegisterHandlersWithConfig(mux *http.ServeMux, client dexpb.FlowServiceClient, config HandlerConfig) {
	if mux == nil {
		panic("HTTP mux must not be nil")
	}
	if client == nil {
		panic("Dex FlowService client must not be nil")
	}
	if config.HistoryWaitTimeout <= 0 {
		config.HistoryWaitTimeout = DefaultHistoryWaitTimeout
	}
	handler := &handler{
		client: client, serverEngine: NewServerEngineResolver(client), webVersion: config.WebVersion,
		localCodecServer:   config.LocalCodecServer,
		historyWaitTimeout: config.HistoryWaitTimeout,
	}
	mux.HandleFunc("GET /api/server-info", handler.getServerInfo)
	mux.HandleFunc("GET /api/codec-server", handler.getCodecServer)
	mux.HandleFunc("POST /api/flows/search", handler.searchFlows)
	mux.HandleFunc("GET /api/flows/summary", handler.getFlowSummary)
	mux.HandleFunc("GET /api/flows/history", handler.getHistoryEvents)
	mux.HandleFunc("GET /api/flows/state", handler.getFlowState)
	mux.HandleFunc("POST /api/flows/channels/messages", handler.publishChannelMessage)
	mux.HandleFunc("DELETE /api/flows/channels/messages", handler.deleteChannelMessage)
	mux.HandleFunc("PUT /api/flows/attributes", handler.setAttribute)
	mux.HandleFunc("PUT /api/flows/config/history", handler.updateFlowHistoryConfig)
	mux.HandleFunc("PUT /api/flows/config", handler.updateFlowConfig)
	mux.HandleFunc("GET /api/flows/wait", handler.waitForHistoryEvent)
	mux.HandleFunc("GET /api/flows/stream", handler.readStream)
	mux.HandleFunc("POST /api/flows/time-travel", handler.timeTravelFlow)
	mux.HandleFunc("POST /api/flows/clone-fork", handler.cloneForkFlow)
	mux.HandleFunc("POST /api/flows/stop", handler.stopFlow)
	mux.HandleFunc("POST /api/blobs/load", handler.loadBlobs)
	mux.HandleFunc("GET /healthz", health)
}

func (h *handler) getCodecServer(response http.ResponseWriter, _ *http.Request) {
	settings := h.localCodecServer
	response.Header().Set("Cache-Control", "no-store")
	writeJSON(response, http.StatusOK, codecServerResponse{
		Configured: settings.Endpoint != "", Endpoint: settings.Endpoint, Token: settings.Token,
	})
}

func (h *handler) publishChannelMessage(response http.ResponseWriter, request *http.Request) {
	var body publishChannelMessageRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.ChannelName == "" {
		WriteError(response, http.StatusBadRequest, "flowId and channelName are required", nil)
		return
	}
	value, err := debugOrEncodedValue(body.Value, body.ValueType, body.EncodedValue)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	_, err = h.client.PublishToChannel(request.Context(), &dexpb.PublishToChannelRequest{
		FlowId: body.FlowID,
		RunId:  body.RunID,
		Messages: []*dexpb.ChannelMessage{{
			ChannelName: body.ChannelName,
			Value:       value,
		}},
	})
	if err != nil {
		writeGRPCError(response, err, "PublishToChannel")
		return
	}
	writeJSON(response, http.StatusOK, map[string]bool{"published": true})
}

func (h *handler) setAttribute(response http.ResponseWriter, request *http.Request) {
	var body setAttributeRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.Key == "" {
		WriteError(response, http.StatusBadRequest, "flowId and key are required", nil)
		return
	}
	value, err := debugOrEncodedValue(body.Value, body.ValueType, body.EncodedValue)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	_, err = h.client.SetAttributes(request.Context(), &dexpb.SetAttributesRequest{
		FlowId:     body.FlowID,
		RunId:      body.RunID,
		Attributes: []*dexpb.AttributeWrite{{Key: body.Key, Value: value}},
		RequestId:  uuid.NewString(),
	})
	if err != nil {
		writeGRPCError(response, err, "SetAttributes")
		return
	}
	writeJSON(response, http.StatusOK, map[string]bool{"updated": true})
}

// historyWindowEventsRangeError rejects a negative window; 0 disables event-count pruning.
const historyWindowEventsRangeError = "historyWindowEvents must be 0, which disables event-count pruning, or a positive integer"

// updateFlowHistoryConfig sends only the window because UpdateFlowConfig merges set fields.
// deleteExpiredHistoryObjects is never forwarded, since the server always deletes expired history.
func (h *handler) updateFlowHistoryConfig(response http.ResponseWriter, request *http.Request) {
	var body updateFlowHistoryConfigRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.RunID == "" {
		WriteError(response, http.StatusBadRequest, "flowId and runId are required", nil)
		return
	}
	if body.HistoryWindowEvents == nil && body.DeleteExpiredHistoryObjects == nil {
		WriteError(
			response,
			http.StatusBadRequest,
			"historyWindowEvents or deleteExpiredHistoryObjects is required",
			nil,
		)
		return
	}
	if body.HistoryWindowEvents == nil {
		// An older page may still send only the delete switch; check the run and change nothing.
		_, err := h.client.GetFlowSummary(request.Context(), &dexpb.GetFlowSummaryRequest{
			FlowId: body.FlowID,
			RunId:  body.RunID,
		})
		if err != nil {
			writeGRPCError(response, err, "GetFlowSummary")
			return
		}
		writeJSON(response, http.StatusOK, map[string]bool{"updated": true})
		return
	}
	if *body.HistoryWindowEvents < 0 {
		WriteError(response, http.StatusBadRequest, historyWindowEventsRangeError, nil)
		return
	}
	_, err := h.client.UpdateFlowConfig(request.Context(), &dexpb.UpdateFlowConfigRequest{
		FlowId: body.FlowID,
		RunId:  body.RunID,
		FlowConfig: &dexpb.FlowConfig{
			HistoryWindowEvents: body.HistoryWindowEvents,
		},
	})
	if err != nil {
		writeGRPCError(response, err, "UpdateFlowConfig")
		return
	}
	writeJSON(response, http.StatusOK, map[string]bool{"updated": true})
}

// updateFlowConfig forwards only edited fields, since UpdateFlowConfig merges set fields.
func (h *handler) updateFlowConfig(response http.ResponseWriter, request *http.Request) {
	var body updateFlowConfigRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	flowConfig, err := flowConfigUpdateOf(body)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	_, err = h.client.UpdateFlowConfig(request.Context(), &dexpb.UpdateFlowConfigRequest{
		FlowId:     body.FlowID,
		RunId:      body.RunID,
		FlowConfig: flowConfig,
	})
	if err != nil {
		writeGRPCError(response, err, "UpdateFlowConfig")
		return
	}
	writeJSON(response, http.StatusOK, map[string]bool{"updated": true})
}

// flowConfigUpdateOf returns the FlowConfig that sets only the request's fields, or an input error
// when the run is missing, no field is set, or a value is outside its field's range.
func flowConfigUpdateOf(body updateFlowConfigRequest) (*dexpb.FlowConfig, error) {
	if body.FlowID == "" || body.RunID == "" {
		return nil, errors.New("flowId and runId are required")
	}
	if body.HistoryWindowEvents == nil && body.StepDurability == nil &&
		body.ActiveStepSearchMode == nil && body.AttributeStoreNames == nil {
		return nil, errors.New("historyWindowEvents, stepDurability, activeStepSearchMode, or attributeStoreNames is required")
	}
	flowConfig := &dexpb.FlowConfig{HistoryWindowEvents: body.HistoryWindowEvents}
	if body.HistoryWindowEvents != nil && *body.HistoryWindowEvents < 0 {
		return nil, errors.New(historyWindowEventsRangeError)
	}
	if body.StepDurability != nil {
		durability := dexpb.StepDurability(*body.StepDurability)
		if durability != dexpb.StepDurability_STEP_DURABILITY_SYNC && durability != dexpb.StepDurability_STEP_DURABILITY_ASYNC {
			return nil, errors.New("stepDurability must be 1 (sync) or 2 (async)")
		}
		flowConfig.StepDurability = &durability
	}
	if body.ActiveStepSearchMode != nil {
		mode := dexpb.ActiveStepSearchMode(*body.ActiveStepSearchMode)
		if mode < dexpb.ActiveStepSearchMode_ACTIVE_STEP_SEARCH_MODE_ENABLED_FOR_ALL ||
			mode > dexpb.ActiveStepSearchMode_ACTIVE_STEP_SEARCH_MODE_DISABLED {
			return nil, errors.New("activeStepSearchMode must be 1, 2, or 3")
		}
		flowConfig.ActiveStepSearchMode = &mode
	}
	if body.AttributeStoreNames != nil {
		for _, name := range *body.AttributeStoreNames {
			if name == "" {
				return nil, errors.New("attributeStoreNames must not contain an empty name")
			}
		}
		flowConfig.AttributeStoreNames = &dexpb.AttributeStoreNames{Names: *body.AttributeStoreNames}
	}
	return flowConfig, nil
}

// encodeDebugValue accepts only the scalar and JSON types a person can type into the debug view.
func encodeDebugValue(value interface{}, valueType string) (*dexpb.Value, error) {
	switch valueType {
	case "string", "int64", "double", "bool", "json":
		return encodeV2Value(value, valueType)
	default:
		return nil, fmt.Errorf("valueType must be string, int64, double, bool, or json")
	}
}

func (h *handler) deleteChannelMessage(response http.ResponseWriter, request *http.Request) {
	var body deleteChannelMessageRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.ChannelName == "" || body.MessageID == "" {
		WriteError(response, http.StatusBadRequest, "flowId, channelName, and messageId are required", nil)
		return
	}
	_, err := h.client.DeleteChannelMessage(request.Context(), &dexpb.DeleteChannelMessageRequest{
		FlowId:      body.FlowID,
		RunId:       body.RunID,
		ChannelName: body.ChannelName,
		MessageId:   body.MessageID,
		RequestId:   uuid.NewString(),
	})
	if err != nil {
		writeGRPCError(response, err, "DeleteChannelMessage")
		return
	}
	writeJSON(response, http.StatusOK, map[string]bool{"deleted": true})
}

func (h *handler) searchFlows(response http.ResponseWriter, request *http.Request) {
	var body searchFlowsRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.PageSize < 0 {
		WriteError(response, http.StatusBadRequest, "pageSize must be non-negative", nil)
		return
	}
	if body.PageSize == 0 {
		body.PageSize = 50
	}
	result, err := h.client.SearchFlows(request.Context(), &dexpb.SearchFlowsRequest{
		Query:         body.Query,
		PageSize:      body.PageSize,
		NextPageToken: body.NextPageToken,
	})
	if err != nil {
		writeGRPCError(response, err, "SearchFlows")
		return
	}
	flows := make([]flowExecution, 0, len(result.GetFlowRuns()))
	for _, entry := range result.GetFlowRuns() {
		flows = append(flows, mapSearchEntry(entry))
	}
	writeJSON(response, http.StatusOK, searchFlowsResponse{
		Flows:         flows,
		NextPageToken: result.GetNextPageToken(),
	})
}

func (h *handler) getFlowSummary(response http.ResponseWriter, request *http.Request) {
	flowID := request.URL.Query().Get("flowId")
	if flowID == "" {
		WriteError(response, http.StatusBadRequest, "flowId is required", nil)
		return
	}
	result, err := h.client.GetFlowSummary(request.Context(), &dexpb.GetFlowSummaryRequest{
		FlowId: flowID,
		RunId:  request.URL.Query().Get("runId"),
	})
	if err != nil {
		writeGRPCError(response, err, "GetFlowSummary")
		return
	}
	writeJSON(response, http.StatusOK, mapSummary(result))
}

func (h *handler) getHistoryEvents(response http.ResponseWriter, request *http.Request) {
	flowID, runID, ok := flowRunIDs(response, request)
	if !ok {
		return
	}
	startEventID, err := parseNonNegativeInt64(request, "startInternalEventId", 0)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	eventIDFormat, err := historyEventIDFormatOf(request)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	pageSize, err := parseNonNegativeInt64(request, "estimatePageSize", 100)
	if err != nil || pageSize > int64(^uint32(0)>>1) {
		if err == nil {
			err = fmt.Errorf("estimatePageSize is too large")
		}
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	pageToken, err := base64.StdEncoding.DecodeString(request.URL.Query().Get("nextPageToken"))
	if err != nil {
		WriteError(response, http.StatusBadRequest, "nextPageToken must be base64", nil)
		return
	}
	runAttempt, err := parseNonNegativeInt32(request, "runAttempt")
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	result, err := h.client.GetHistoryEvents(request.Context(), &dexpb.GetHistoryEventsRequest{
		FlowId:               flowID,
		RunId:                runID,
		StartInternalEventId: startEventID,
		EstimatePageSize:     int32(pageSize),
		NextPageToken:        pageToken,
		RunAttempt:           runAttempt,
	})
	if err != nil {
		writeGRPCError(response, err, "GetHistoryEvents")
		return
	}
	page, err := mapHistoryPage(result, eventIDFormat)
	if err != nil {
		WriteError(response, http.StatusBadGateway, err.Error(), nil)
		return
	}
	writeJSON(response, http.StatusOK, page)
}

func (h *handler) getFlowState(response http.ResponseWriter, request *http.Request) {
	flowID, runID, ok := flowRunIDs(response, request)
	if !ok {
		return
	}
	result, err := h.client.GetFlowState(request.Context(), &dexpb.GetFlowStateRequest{
		FlowId: flowID,
		RunId:  runID,
	})
	if err != nil {
		writeGRPCError(response, err, "GetFlowState")
		return
	}
	mapped, err := mapFlowState(result)
	if err != nil {
		WriteError(response, http.StatusBadGateway, err.Error(), nil)
		return
	}
	writeJSON(response, http.StatusOK, mapped)
}

func (h *handler) waitForHistoryEvent(response http.ResponseWriter, request *http.Request) {
	flowID, runID, ok := flowRunIDs(response, request)
	if !ok {
		return
	}
	nextEventID, err := parseNonNegativeInt64(request, "nextInternalEventId", 0)
	if err != nil || nextEventID == 0 {
		WriteError(
			response,
			http.StatusBadRequest,
			"flowId, runId, and positive nextInternalEventId are required",
			nil,
		)
		return
	}
	waitTimeout := h.historyWaitTimeout
	if timeoutSeconds := request.URL.Query()["timeoutSeconds"]; len(timeoutSeconds) > 0 {
		requestedSeconds := strings.TrimLeft(strings.TrimPrefix(timeoutSeconds[0], "+"), "0")
		if requestedSeconds == "" || strings.Trim(requestedSeconds, "0123456789") != "" {
			WriteError(response, http.StatusBadRequest, "timeoutSeconds must be a positive integer", nil)
			return
		}
		// An integer too large for int64 already exceeds the configured limit.
		if seconds, err := strconv.ParseInt(requestedSeconds, 10, 64); err == nil && seconds <= int64(waitTimeout/time.Second) {
			waitTimeout = time.Duration(seconds) * time.Second
		}
	}
	waitContext, cancelWait := context.WithTimeout(request.Context(), waitTimeout)
	defer cancelWait()
	result, err := h.client.WaitForHistoryEvent(
		waitContext,
		&dexpb.WaitForHistoryEventRequest{
			FlowId:              flowID,
			RunId:               runID,
			NextInternalEventId: nextEventID,
		},
	)
	if err != nil {
		writeGRPCError(response, err, "WaitForHistoryEvent")
		return
	}
	mapped, err := protoMap(result)
	if err != nil {
		WriteError(response, http.StatusBadGateway, err.Error(), nil)
		return
	}
	writeJSON(response, http.StatusOK, mapped)
}

func (h *handler) readStream(response http.ResponseWriter, request *http.Request) {
	flowID := request.URL.Query().Get("flowId")
	flowType := request.URL.Query().Get("flowType")
	streamName := strings.TrimSpace(request.URL.Query().Get("streamName"))
	if flowID == "" || flowType == "" || streamName == "" {
		WriteError(response, http.StatusBadRequest, "flowId, flowType, and streamName are required", nil)
		return
	}
	result, err := h.client.ReadStream(request.Context(), &dexpb.ReadStreamRequest{
		FlowId:      flowID,
		FlowType:    flowType,
		StreamName:  streamName,
		ResumeToken: request.URL.Query().Get("resumeToken"),
	})
	if err != nil {
		writeGRPCError(response, err, "ReadStream")
		return
	}
	if result.GetMessage() == nil {
		WriteError(response, http.StatusBadGateway, "ReadStream returned no message", nil)
		return
	}
	writeJSON(response, http.StatusOK, mapStreamMessage(result.GetMessage()))
}

func (h *handler) timeTravelFlow(response http.ResponseWriter, request *http.Request) {
	var body timeTravelFlowRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.RunID == "" || body.TimeTravelType == 0 || strings.TrimSpace(body.Reason) == "" {
		WriteError(
			response,
			http.StatusBadRequest,
			"flowId, runId, timeTravelType, and reason are required",
			nil,
		)
		return
	}
	if body.RunAttempt < 0 {
		WriteError(response, http.StatusBadRequest, "runAttempt must be a non-negative integer", nil)
		return
	}
	isEventIDPoint := body.TimeTravelType == int32(dexpb.FlowResetType_FLOW_RESET_TYPE_EVENT_ID)
	if isEventIDPoint && body.EventID <= 0 {
		WriteError(response, http.StatusBadRequest, "eventId must be a positive integer", nil)
		return
	}
	// Older servers ignore subFlowResetPolicy, so the gate stops a silently dropped option.
	if isEventIDPoint || body.SubFlowResetPolicy != 0 {
		if !h.requireServerProtocol(response, request, "the Event ID time travel point and subFlowResetPolicy",
			runHistoryForkProtocolVersion, "0.1.33") {
			return
		}
	}
	result, err := h.client.ResetFlow(request.Context(), resetFlowRequestOf(body))
	if err != nil {
		writeGRPCError(response, err, "TimeTravel")
		return
	}
	writeJSON(response, http.StatusOK, timeTravelFlowResponse{
		RunID:      result.GetRunId(),
		RunAttempt: result.GetRunAttempt(),
	})
}

func (h *handler) cloneForkFlow(response http.ResponseWriter, request *http.Request) {
	eventIDFormat, err := historyEventIDFormatOf(request)
	if err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	var body cloneForkFlowRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	body.FlowID = strings.TrimSpace(body.FlowID)
	body.TaskQueue = strings.TrimSpace(body.TaskQueue)
	if body.SourceFlowID == "" || body.FlowID == "" || strings.TrimSpace(body.Reason) == "" {
		WriteError(response, http.StatusBadRequest, "sourceFlowId, flowId, and reason are required", nil)
		return
	}
	if body.FlowID == body.SourceFlowID {
		WriteError(response, http.StatusBadRequest, "flowId must differ from sourceFlowId; use time travel to return a Flow to an earlier point", nil)
		return
	}
	if body.RunAttempt < 0 {
		WriteError(response, http.StatusBadRequest, "runAttempt must be a non-negative integer", nil)
		return
	}
	if body.PointType == int32(dexpb.FlowCloneForkPointType_FLOW_CLONE_FORK_POINT_TYPE_EVENT_ID) && body.EventID <= 0 {
		WriteError(response, http.StatusBadRequest, "eventId must be a positive integer", nil)
		return
	}
	if slices.Contains(body.DeleteAttributeKeys, "") {
		WriteError(response, http.StatusBadRequest, "deleteAttributeKeys must not contain an empty key", nil)
		return
	}
	if !h.requireServerProtocol(response, request, "Clone Fork", runHistoryForkProtocolVersion, "0.1.33") {
		return
	}
	requestID := body.RequestID
	if requestID == "" {
		requestID = uuid.NewString()
	}
	result, err := h.client.CloneForkFlow(request.Context(), cloneForkFlowRequestOf(body, requestID))
	if err != nil {
		writeGRPCError(response, err, "CloneForkFlow")
		return
	}
	writeJSON(response, http.StatusOK, cloneForkFlowResponse{
		FlowID:           body.FlowID,
		RunID:            result.GetRunId(),
		SourceRunID:      result.GetSourceRunId(),
		SourceRunAttempt: result.GetSourceRunAttempt(),
		SourceEventID:    historyEventIDOutput{eventID: result.GetSourceEventId(), format: eventIDFormat},
	})
}

// requireServerProtocol writes an error and returns false unless the server supports the required protocol.
// It reads the protocol fresh, so a server rollback blocks the write at once.
func (h *handler) requireServerProtocol(
	response http.ResponseWriter, request *http.Request, feature string, minimumProtocolVersion uint32, minimumServerZDVersion string,
) bool {
	protocolVersion, err := h.serverEngine.ReadCurrentProtocolVersion(request.Context())
	if err != nil {
		slog.Warn("Dex Web cannot read the server protocol version", "error", err)
		WriteCodedError(response, http.StatusServiceUnavailable, "FLOW_SERVICE_UNAVAILABLE",
			"Dex Web cannot read the server protocol version; try again")
		return false
	}
	if protocolVersion < minimumProtocolVersion {
		WriteCodedError(response, http.StatusBadRequest, serverProtocolUnsupportedCode, fmt.Sprintf(
			"the connected server speaks protocol %d; %s requires protocol %d (server-zd %s or later)",
			protocolVersion, feature, minimumProtocolVersion, minimumServerZDVersion))
		return false
	}
	return true
}

func (h *handler) getServerInfo(response http.ResponseWriter, request *http.Request) {
	// An unanswered lookup reports the unspecified engine and protocol 0, so the browser hides newer options.
	serverInfo, _ := h.serverEngine.resolveCachedServerInfo(request.Context())
	writeJSON(response, http.StatusOK, serverInfoResponse{
		ServerEngine:                    serverEngineName(serverInfo.engine),
		CurrentProtocolVersion:          serverInfo.currentProtocolVersion,
		MinimumSupportedProtocolVersion: serverInfo.minimumProtocolVersion,
		ServerVersion:                   serverInfo.serverVersion,
		WebVersion:                      h.webVersion,
	})
}

func (h *handler) stopFlow(response http.ResponseWriter, request *http.Request) {
	var body stopFlowRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" || body.StopType == 0 {
		WriteError(response, http.StatusBadRequest, "flowId and stopType are required", nil)
		return
	}
	stopType := dexpb.StopType(body.StopType)
	isCompleteStopType := false
	switch stopType {
	case dexpb.StopType_STOP_TYPE_CANCEL:
	case dexpb.StopType_STOP_TYPE_TERMINATE,
		dexpb.StopType_STOP_TYPE_FAIL:
		if strings.TrimSpace(body.Reason) == "" {
			WriteError(response, http.StatusBadRequest, "reason is required for terminate and fail", nil)
			return
		}
	case dexpb.StopType_STOP_TYPE_GRACEFUL_COMPLETE,
		dexpb.StopType_STOP_TYPE_FORCE_COMPLETE:
		isCompleteStopType = true
	default:
		WriteError(response, http.StatusBadRequest,
			"stopType must be cancel, terminate, fail, graceful complete, or force complete", nil)
		return
	}
	var output *dexpb.Value
	if hasEncodedValue(body.EncodedOutput) {
		if !isCompleteStopType || strings.TrimSpace(body.Output) != "" {
			WriteError(response, http.StatusBadRequest,
				"encodedOutput requires graceful complete or force complete and no output", nil)
			return
		}
		var err error
		output, err = encodedStoredValue(body.EncodedOutput)
		if err != nil {
			WriteError(response, http.StatusBadRequest, "encodedOutput: "+err.Error(), nil)
			return
		}
	} else if strings.TrimSpace(body.Output) != "" {
		if !isCompleteStopType {
			WriteError(response, http.StatusBadRequest, "output requires graceful complete or force complete", nil)
			return
		}
		var err error
		output, err = encodeNaturalJSONValue(body.Output)
		if err != nil {
			WriteError(response, http.StatusBadRequest, "output: "+err.Error(), nil)
			return
		}
	}
	if isCompleteStopType && !h.requireServerProtocol(response, request, "Graceful complete and Force complete",
		completeStopProtocolVersion, "0.1.34") {
		return
	}
	_, err := h.client.StopFlow(request.Context(), &dexpb.StopFlowRequest{
		FlowId:   body.FlowID,
		RunId:    body.RunID,
		Reason:   body.Reason,
		StopType: stopType,
		Output:   output,
	})
	if err != nil {
		writeGRPCError(response, err, "StopFlow")
		return
	}
	writeJSON(response, http.StatusOK, map[string]struct{}{})
}

// encodeNaturalJSONValue maps one JSON value to a Dex Value with the SDK encoding rules, as dexcli does.
func encodeNaturalJSONValue(text string) (*dexpb.Value, error) {
	decoder := json.NewDecoder(strings.NewReader(text))
	decoder.UseNumber()
	var value interface{}
	if err := decoder.Decode(&value); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return nil, fmt.Errorf("must contain exactly one JSON value")
	}
	switch typed := value.(type) {
	case string:
		return &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: typed}}, nil
	case bool:
		return &dexpb.Value{Kind: &dexpb.Value_BoolValue{BoolValue: typed}}, nil
	case json.Number:
		if integer, err := typed.Int64(); err == nil {
			return &dexpb.Value{Kind: &dexpb.Value_IntValue{IntValue: integer}}, nil
		}
		floating, err := typed.Float64()
		if err != nil || math.IsInf(floating, 0) || math.IsNaN(floating) {
			return nil, fmt.Errorf("number %q is outside Dex's numeric range", typed)
		}
		return &dexpb.Value{Kind: &dexpb.Value_DoubleValue{DoubleValue: floating}}, nil
	default:
		payload, err := json.Marshal(typed)
		if err != nil {
			return nil, fmt.Errorf("encode JSON value: %w", err)
		}
		return &dexpb.Value{Kind: &dexpb.Value_ObjValue{ObjValue: &dexpb.EncodedObject{
			Encoding: "json", Payload: payload,
		}}}, nil
	}
}

func (h *handler) loadBlobs(response http.ResponseWriter, request *http.Request) {
	var body loadBlobsRequest
	if err := decodeJSON(response, request, &body); err != nil {
		WriteError(response, http.StatusBadRequest, err.Error(), nil)
		return
	}
	if body.FlowID == "" {
		WriteError(response, http.StatusBadRequest, "flowId is required", nil)
		return
	}
	entries := make([]*dexpb.LoadBlobRequestEntry, 0, len(body.Values))
	seen := make(map[string]struct{}, len(body.Values))
	for _, reference := range body.Values {
		cacheKey := blobCacheKey(reference)
		if reference.ID == "" || cacheKey == "" {
			WriteError(response, http.StatusBadRequest, "blob id and kind are required", nil)
			return
		}
		if _, exists := seen[cacheKey]; exists {
			continue
		}
		seen[cacheKey] = struct{}{}
		value := &dexpb.Value{}
		switch reference.Kind {
		case "string":
			value.Kind = &dexpb.Value_InternalBlobIdForStringValue{InternalBlobIdForStringValue: reference.ID}
		case "object":
			value.Kind = &dexpb.Value_InternalBlobIdForObjValue{InternalBlobIdForObjValue: reference.ID}
		default:
			WriteError(response, http.StatusBadRequest, "blob kind must be string or object", nil)
			return
		}
		entries = append(entries, &dexpb.LoadBlobRequestEntry{FlowId: body.FlowID, BlobValue: value})
	}
	values, unavailable, err := loadBlobValues(request.Context(), h.client, entries)
	if err != nil {
		writeGRPCErrorMessage(response, err, "Value blob unavailable")
		return
	}
	result := loadBlobsResponse{Values: make(map[string]interface{}, len(values))}
	for _, reference := range body.Values {
		if value, exists := values[reference.ID]; exists {
			result.Values[blobCacheKey(reference)] = dexValue(value)
		} else if reason, isUnavailable := unavailable[reference.ID]; isUnavailable {
			if result.Unavailable == nil {
				result.Unavailable = make(map[string]string)
			}
			result.Unavailable[blobCacheKey(reference)] = reason
		}
	}
	writeJSON(response, http.StatusOK, result)
}

func blobCacheKey(reference blobReference) string {
	if reference.Kind != "string" && reference.Kind != "object" {
		return ""
	}
	return reference.Kind + ":" + reference.ID
}

func health(response http.ResponseWriter, request *http.Request) {
	writeJSON(response, http.StatusOK, map[string]string{"status": "ok"})
}

func flowRunIDs(
	response http.ResponseWriter,
	request *http.Request,
) (string, string, bool) {
	flowID := request.URL.Query().Get("flowId")
	runID := request.URL.Query().Get("runId")
	if flowID == "" || runID == "" {
		WriteError(response, http.StatusBadRequest, "flowId and runId are required", nil)
		return "", "", false
	}
	return flowID, runID, true
}

func decodeJSON(response http.ResponseWriter, request *http.Request, value interface{}) error {
	request.Body = http.MaxBytesReader(response, request.Body, maxRequestBytes)
	decoder := json.NewDecoder(request.Body)
	decoder.DisallowUnknownFields()
	decoder.UseNumber()
	if err := decoder.Decode(value); err != nil {
		return fmt.Errorf("invalid JSON body: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return fmt.Errorf("invalid JSON body: trailing data")
	}
	return nil
}

func parseNonNegativeInt64(request *http.Request, name string, fallback int64) (int64, error) {
	value := request.URL.Query().Get(name)
	if value == "" {
		return fallback, nil
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed < 0 {
		return 0, fmt.Errorf("%s must be a non-negative integer", name)
	}
	return parsed, nil
}

// parseNonNegativeInt32 returns zero when the query parameter is absent.
func parseNonNegativeInt32(request *http.Request, name string) (int32, error) {
	value, err := parseNonNegativeInt64(request, name, 0)
	if err != nil {
		return 0, err
	}
	if value > math.MaxInt32 {
		return 0, fmt.Errorf("%s is too large", name)
	}
	return int32(value), nil
}

func writeGRPCError(response http.ResponseWriter, err error, operation string) {
	writeGRPCErrorMessage(response, err, publicGRPCErrorMessage(err, operation))
}

func publicGRPCErrorMessage(err error, operation string) string {
	statusError := status.Convert(err)
	message := statusError.Message()
	switch statusError.Code() {
	case codes.Unknown, codes.Internal, codes.Unavailable, codes.Unauthenticated, codes.PermissionDenied:
		slog.Error("Dex Web FlowService request failed", "operation", operation, "grpc_code", statusError.Code().String(), "error", err)
		message = operation + " failed"
	}
	if message == "" {
		message = operation + " failed"
	}
	return flowRunNotFoundMessage(statusError.Code(), message)
}

func writeGRPCErrorMessage(response http.ResponseWriter, err error, message string) {
	statusError := status.Convert(err)
	httpStatus := http.StatusBadGateway
	switch statusError.Code() {
	case codes.InvalidArgument:
		httpStatus = http.StatusBadRequest
	case codes.AlreadyExists:
		httpStatus = http.StatusConflict
	case codes.NotFound:
		httpStatus = http.StatusNotFound
	case codes.FailedPrecondition:
		httpStatus = http.StatusConflict
	case codes.DeadlineExceeded:
		httpStatus = http.StatusRequestTimeout
	case codes.Canceled:
		httpStatus = 499
	}
	grpcCode := int32(statusError.Code())
	if isEncodedStatusMessage(statusError, message) {
		writeJSON(response, httpStatus, errorResponse{
			Error: encryptedErrorMessage, GRPCCode: &grpcCode, EncodedError: message,
		})
		return
	}
	WriteError(response, httpStatus, message, &grpcCode)
}

func flowRunNotFoundMessage(code codes.Code, message string) string {
	const temporalPrefix = "workflow execution not found for workflow ID "
	if code != codes.NotFound || !strings.HasPrefix(message, temporalPrefix) {
		return message
	}
	return "Flow run is not found for flow ID " + strings.TrimPrefix(message, temporalPrefix)
}

func WriteError(response http.ResponseWriter, statusCode int, message string, grpcCode *int32) {
	writeJSON(response, statusCode, errorResponse{Error: message, GRPCCode: grpcCode})
}

// WriteCodedError writes a stable application error code for browser recovery behavior.
func WriteCodedError(response http.ResponseWriter, statusCode int, code string, message string) {
	writeJSON(response, statusCode, errorResponse{Error: message, Code: code})
}

func writeJSON(response http.ResponseWriter, statusCode int, value interface{}) {
	response.Header().Set("Content-Type", "application/json; charset=utf-8")
	response.WriteHeader(statusCode)
	if err := json.NewEncoder(response).Encode(value); err != nil {
		panic(fmt.Sprintf("encode HTTP response: %v", err))
	}
}
