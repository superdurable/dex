// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package dexagents

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/agents/go/core/internal/pythonjson"
)

// Conformance values with and without a resolver name decode and re-encode to their canonical bytes.
func TestResolverNameConformanceValuesRoundTrip(t *testing.T) {
	t.Parallel()
	resolverNames := map[string]*string{}
	roundTrip := func(fileName string, decode func(wire []byte) (any, *string, error)) {
		text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "values", fileName))
		require.NoError(t, err)
		var document struct {
			Cases []struct {
				Name      string `json:"name"`
				Wire      string `json:"wire"`
				Canonical string `json:"canonical"`
			} `json:"cases"`
		}
		require.NoError(t, json.Unmarshal(text, &document))
		for _, testCase := range document.Cases {
			value, resolverName, err := decode([]byte(testCase.Wire))
			require.NoError(t, err, testCase.Name)
			encoded, err := json.Marshal(value)
			require.NoError(t, err, testCase.Name)
			canonical, err := pythonjson.Marshal(json.RawMessage(encoded),
				pythonjson.Options{IsCompact: true, ShouldSortKeys: true, ShouldEscapeNonASCII: true})
			require.NoError(t, err, testCase.Name)
			require.Equal(t, testCase.Canonical, canonical, fileName+" "+testCase.Name)
			resolverNames[fileName+" "+testCase.Name] = resolverName
		}
	}
	roundTrip("ResolveInterruptRequest.json", func(wire []byte) (any, *string, error) {
		var request ResolveInterruptRequest
		err := json.Unmarshal(wire, &request)
		return request, request.ResolverName, err
	})
	roundTrip("AnswerQuestionRequest.json", func(wire []byte) (any, *string, error) {
		var request AnswerQuestionRequest
		err := json.Unmarshal(wire, &request)
		return request, request.ResolverName, err
	})
	roundTrip("AgentInterruptResolution.json", func(wire []byte) (any, *string, error) {
		var resolution AgentInterruptResolution
		err := json.Unmarshal(wire, &resolution)
		return resolution, resolution.ResolverName, err
	})
	roundTrip("AgentToolCall.json", func(wire []byte) (any, *string, error) {
		var toolCall AgentToolCall
		err := json.Unmarshal(wire, &toolCall)
		return toolCall, toolCall.ResolverName, err
	})
	require.Equal(t, ptr("Åsa \U0001F600"), resolverNames["ResolveInterruptRequest.json resolver-name"])
	require.Equal(t, ptr("Alice"), resolverNames["AnswerQuestionRequest.json resolver-name"])
	require.Equal(t, ptr("Åsa \U0001F600"), resolverNames["AgentInterruptResolution.json resolver-name"])
	require.Equal(t, ptr("Alice"), resolverNames["AgentToolCall.json rejected-by-resolver-name"])
	for _, name := range []string{
		"ResolveInterruptRequest.json approve",
		"ResolveInterruptRequest.json explicit-null-resolver-name",
		"AgentInterruptResolution.json released-0.1.0",
		"AgentToolCall.json released-0.1.0",
		"AgentToolCall.json explicit-null-resolver-name",
	} {
		require.Contains(t, resolverNames, name)
		require.Nil(t, resolverNames[name], name)
	}
}
