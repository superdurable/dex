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
