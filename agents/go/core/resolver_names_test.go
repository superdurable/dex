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
	decoders := []struct {
		fileName string
		decode   func(wire []byte) (any, *string, error)
	}{
		{"ResolveInterruptRequest.json", func(wire []byte) (any, *string, error) {
			var request ResolveInterruptRequest
			err := json.Unmarshal(wire, &request)
			return request, request.ResolverName, err
		}},
		{"AnswerQuestionRequest.json", func(wire []byte) (any, *string, error) {
			var request AnswerQuestionRequest
			err := json.Unmarshal(wire, &request)
			return request, request.ResolverName, err
		}},
		{"AgentInterruptResolution.json", func(wire []byte) (any, *string, error) {
			var resolution AgentInterruptResolution
			err := json.Unmarshal(wire, &resolution)
			return resolution, resolution.ResolverName, err
		}},
		{"AgentToolCall.json", func(wire []byte) (any, *string, error) {
			var toolCall AgentToolCall
			err := json.Unmarshal(wire, &toolCall)
			return toolCall, toolCall.ResolverName, err
		}},
	}
	expectedNames := map[string]*string{
		"ResolveInterruptRequest.json resolver-name":                ptr("Åsa \U0001F600"),
		"ResolveInterruptRequest.json approve":                      nil,
		"ResolveInterruptRequest.json explicit-null-resolver-name":  nil,
		"AnswerQuestionRequest.json resolver-name":                  ptr("Alice"),
		"AnswerQuestionRequest.json explicit-null-resolver-name":    nil,
		"AgentInterruptResolution.json resolver-name":               ptr("Åsa \U0001F600"),
		"AgentInterruptResolution.json released-0.1.0":              nil,
		"AgentInterruptResolution.json explicit-null-resolver-name": nil,
		"AgentToolCall.json rejected-by-resolver-name":              ptr("Alice"),
		"AgentToolCall.json released-0.1.0":                         nil,
		"AgentToolCall.json explicit-null-resolver-name":            nil,
	}
	decodedNames := map[string]*string{}
	for _, decoder := range decoders {
		for _, testCase := range readValueCases(t, decoder.fileName) {
			name := decoder.fileName + " " + testCase.Name
			value, resolverName, err := decoder.decode([]byte(testCase.Wire))
			require.NoError(t, err, name)
			encoded, err := json.Marshal(value)
			require.NoError(t, err, name)
			canonical, err := pythonjson.Marshal(json.RawMessage(encoded),
				pythonjson.Options{IsCompact: true, ShouldSortKeys: true, ShouldEscapeNonASCII: true})
			require.NoError(t, err, name)
			require.Equal(t, testCase.Canonical, canonical, name)
			decodedNames[name] = resolverName
		}
	}
	for name, expected := range expectedNames {
		require.Contains(t, decodedNames, name)
		require.Equal(t, expected, decodedNames[name], name)
	}
}

// A lone surrogate escape in a declared name is refused, as in Python and TypeScript; U+FFFD itself is not.
func TestDeclaredNamesKeepLoneSurrogatesSoTheRuleRefusesThem(t *testing.T) {
	t.Parallel()
	decodeNames := map[string]func(name string) (*string, error){
		"ResolveInterruptRequest": func(name string) (*string, error) {
			var request ResolveInterruptRequest
			err := json.Unmarshal([]byte(`{"interrupt_id":"call-1","approved":true,"resolver_name":"`+name+`"}`), &request)
			return request.ResolverName, err
		},
		"AnswerQuestionRequest": func(name string) (*string, error) {
			var request AnswerQuestionRequest
			err := json.Unmarshal([]byte(`{"interrupt_id":"call-1","answer":"yes","resolver_name":"`+name+`"}`), &request)
			return request.ResolverName, err
		},
		"AgentUserMessage": func(name string) (*string, error) {
			var message AgentUserMessage
			err := json.Unmarshal([]byte(`{"text":"hello","sender_name":"`+name+`"}`), &message)
			return message.SenderName, err
		},
		"SteerUserMessageRequest": func(name string) (*string, error) {
			var request SteerUserMessageRequest
			err := json.Unmarshal([]byte(`{"message_id":null,"text":"hello","sender_name":"`+name+`"}`), &request)
			return request.SenderName, err
		},
	}
	cases := []struct {
		name     string
		escaped  string
		expected string
		isValid  bool
	}{
		{name: "lone high surrogate", escaped: `\ud800`, expected: "\xed\xa0\x80", isValid: false},
		{name: "lone low surrogate after text", escaped: `Al\udc00ice`, expected: "Al\xed\xb0\x80ice", isValid: false},
		{name: "reversed pair", escaped: `\ude00\ud83d`, expected: "\xed\xb8\x80\xed\xa0\xbd", isValid: false},
		{name: "replacement character escape", escaped: `�`, expected: "�", isValid: true},
		{name: "literal replacement character", escaped: "� Alice", expected: "� Alice", isValid: true},
		{name: "surrogate pair", escaped: `😀 �`, expected: "\U0001F600 �", isValid: true},
	}
	for typeName, decodeName := range decodeNames {
		for _, testCase := range cases {
			name, err := decodeName(testCase.escaped)
			require.NoError(t, err, typeName+" "+testCase.name)
			require.NotNil(t, name, typeName+" "+testCase.name)
			require.Equal(t, testCase.expected, *name, typeName+" "+testCase.name)
			require.Equal(t, testCase.isValid, IsValidSenderName(*name), typeName+" "+testCase.name)
		}
	}
}

type valueCase struct {
	Name      string `json:"name"`
	Wire      string `json:"wire"`
	Canonical string `json:"canonical"`
}

func readValueCases(t *testing.T, fileName string) []valueCase {
	t.Helper()
	text, err := os.ReadFile(filepath.Join("..", "..", "conformance", "values", fileName))
	require.NoError(t, err)
	var document struct {
		Cases []valueCase `json:"cases"`
	}
	require.NoError(t, json.Unmarshal(text, &document))
	return document.Cases
}
