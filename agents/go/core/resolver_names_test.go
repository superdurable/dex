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
	"fmt"
	"os"
	"path/filepath"
	"strings"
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
	decoders := []struct {
		typeName   string
		key        string
		decodeName func(members string) (*string, error)
	}{
		{"ResolveInterruptRequest", "resolver_name", func(members string) (*string, error) {
			var request ResolveInterruptRequest
			err := json.Unmarshal([]byte(`{"interrupt_id":"call-1","approved":true,`+members+`}`), &request)
			return request.ResolverName, err
		}},
		{"AnswerQuestionRequest", "resolver_name", func(members string) (*string, error) {
			var request AnswerQuestionRequest
			err := json.Unmarshal([]byte(`{"interrupt_id":"call-1","answer":"yes",`+members+`}`), &request)
			return request.ResolverName, err
		}},
		{"AgentUserMessage", "sender_name", func(members string) (*string, error) {
			var message AgentUserMessage
			err := json.Unmarshal([]byte(`{"text":"hello",`+members+`}`), &message)
			return message.SenderName, err
		}},
		{"SteerUserMessageRequest", "sender_name", func(members string) (*string, error) {
			var request SteerUserMessageRequest
			err := json.Unmarshal([]byte(`{"message_id":null,"text":"hello",`+members+`}`), &request)
			return request.SenderName, err
		}},
	}
	replacement := string(rune(0xFFFD))
	type member struct {
		isUpperCaseKey bool
		value          string
	}
	cases := []struct {
		name     string
		members  []member
		expected *string
		isValid  bool
	}{
		{"lone high surrogate", []member{{value: quoted(jsonEscape(0xD800))}}, ptr("\xed\xa0\x80"), false},
		{"lone low surrogate after text", []member{{value: quoted("Al" + jsonEscape(0xDC00) + "ice")}}, ptr("Al\xed\xb0\x80ice"), false},
		{"reversed pair", []member{{value: quoted(jsonEscape(0xDE00) + jsonEscape(0xD83D))}}, ptr("\xed\xb8\x80\xed\xa0\xbd"), false},
		{"replacement character escape", []member{{value: quoted(jsonEscape(0xFFFD))}}, ptr(replacement), true},
		{"literal replacement character", []member{{value: quoted(replacement + " Alice")}}, ptr(replacement + " Alice"), true},
		{"surrogate pair escape", []member{{value: quoted(jsonEscape(0xD83D) + jsonEscape(0xDE00) + " " + jsonEscape(0xFFFD))}},
			ptr(string(rune(0x1F600)) + " " + replacement), true},
		{"upper-case key", []member{{isUpperCaseKey: true, value: quoted(jsonEscape(0xD800))}}, ptr("\xed\xa0\x80"), false},
		{"a later upper-case key wins", []member{{value: quoted(jsonEscape(0xD800))}, {isUpperCaseKey: true, value: quoted(jsonEscape(0xFFFD))}},
			ptr(replacement), true},
		{"a later exact key wins", []member{{isUpperCaseKey: true, value: quoted(jsonEscape(0xFFFD))}, {value: quoted(jsonEscape(0xD800))}},
			ptr("\xed\xa0\x80"), false},
		{"a later null wins", []member{{value: quoted(jsonEscape(0xD800))}, {value: "null"}}, nil, false},
	}
	for _, decoder := range decoders {
		for _, testCase := range cases {
			label := decoder.typeName + " " + testCase.name
			members := make([]string, 0, len(testCase.members))
			for _, entry := range testCase.members {
				key := decoder.key
				if entry.isUpperCaseKey {
					key = strings.ToUpper(key)
				}
				members = append(members, quoted(key)+":"+entry.value)
			}
			name, err := decoder.decodeName(strings.Join(members, ","))
			require.NoError(t, err, label)
			require.Equal(t, testCase.expected, name, label)
			if name != nil {
				require.Equal(t, testCase.isValid, IsValidSenderName(*name), label)
			}
		}
	}
}

// jsonEscape returns the JSON escape of one UTF-16 code unit.
func jsonEscape(unit rune) string {
	return fmt.Sprintf("\\u%04x", unit)
}

func quoted(text string) string {
	return `"` + text + `"`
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
