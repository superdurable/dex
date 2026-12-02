// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package api

import (
	"bytes"
	"encoding/json"
	"os"
	"reflect"
	"testing"
)

// actionInputValueTypeCases are shared with web/lib/actionRPCInput.test.ts, which builds encrypted inputs.
type actionInputValueTypeCases struct {
	Cases []struct {
		ValueType string          `json:"valueType"`
		Value     json.RawMessage `json:"value"`
		InputJSON *string         `json:"inputJSON"`
	} `json:"cases"`
}

func TestActionInputValueTypesMatchTheSharedCases(t *testing.T) {
	data, err := os.ReadFile("testdata/action_input_value_types.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture actionInputValueTypeCases
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, testCase := range fixture.Cases {
		name := testCase.ValueType + " " + string(testCase.Value)
		action := V2Action{Input: V2ActionInput{Kind: "object", Fields: []V2ActionInputField{{
			FieldName: "field", ValueType: testCase.ValueType, Source: "user",
		}}}}
		value := decodeJSONWithNumbers(t, testCase.Value)
		built, err := buildActionInput(action, map[string]interface{}{"field": value}, nil)
		if testCase.InputJSON == nil {
			if err == nil {
				t.Errorf("%s: accepted, want refused", name)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		got := decodeJSONWithNumbers(t, built.GetObjValue().GetPayload())
		want := map[string]interface{}{"field": decodeJSONWithNumbers(t, []byte(*testCase.InputJSON))}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: input = %s, want field %s", name, built.GetObjValue().GetPayload(), *testCase.InputJSON)
		}
	}
}

// An absent resolver_name of an agent session Action is left out, as the agents cores write it.
func TestActionInputLeavesOutAnAbsentResolverName(t *testing.T) {
	fields := []V2ActionInputField{
		{FieldName: "interrupt_id", ValueType: "string", Source: "user", Required: true},
		{FieldName: "approved", ValueType: "bool", Source: "user", Required: true},
		{FieldName: "rejection_message", ValueType: "string", Source: "user"},
		{FieldName: "resolver_name", ValueType: "string", Source: "user"},
	}
	cases := []struct {
		name    string
		rpcName string
		input   map[string]interface{}
		want    string
	}{
		{"no name", "resolve_interrupt", map[string]interface{}{"interrupt_id": "c1", "approved": true},
			`{"approved":true,"interrupt_id":"c1","rejection_message":null}`},
		{"a name", "resolve_interrupt", map[string]interface{}{"interrupt_id": "c1", "approved": true, "resolver_name": "Alice"},
			`{"approved":true,"interrupt_id":"c1","rejection_message":null,"resolver_name":"Alice"}`},
		{"another RPC", "other_rpc", map[string]interface{}{"interrupt_id": "c1", "approved": true},
			`{"approved":true,"interrupt_id":"c1","rejection_message":null,"resolver_name":null}`},
	}
	for _, testCase := range cases {
		action := V2Action{RPCName: testCase.rpcName, Input: V2ActionInput{Kind: "object", Fields: fields}}
		built, err := buildActionInput(action, testCase.input, nil)
		if err != nil {
			t.Fatalf("%s: %v", testCase.name, err)
		}
		got := decodeJSONWithNumbers(t, built.GetObjValue().GetPayload())
		want := decodeJSONWithNumbers(t, []byte(testCase.want))
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: input = %s, want %s", testCase.name, built.GetObjValue().GetPayload(), testCase.want)
		}
	}
}

func decodeJSONWithNumbers(t *testing.T, data []byte) interface{} {
	t.Helper()
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value interface{}
	if err := decoder.Decode(&value); err != nil {
		t.Fatal(err)
	}
	return value
}
