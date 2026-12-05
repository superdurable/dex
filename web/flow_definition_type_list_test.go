// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type flowDefinitionTypeListBody struct {
	FlowTypes     []map[string]string `json:"flowTypes"`
	Directory     *string             `json:"directory"`
	RejectedFiles []map[string]any    `json:"rejectedFiles"`
}

func getFlowDefinitionTypeList(t *testing.T, handler http.Handler) flowDefinitionTypeListBody {
	t.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/flow-definition-types", nil))
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", response.Code, response.Body.String())
	}
	var body flowDefinitionTypeListBody
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func TestFlowDefinitionTypeListNamesTheDirectoryAndItsRejectedFiles(t *testing.T) {
	directory := t.TempDir()
	writeFlowDefinitionTestFile(t, directory, "order.json", validFlowDefinitionV2("OrderFlow", true))
	// A malformed file is listed under the Flow type named after it, so by-type reaches it.
	writeFlowDefinitionTestFile(t, directory, "malformed.json", `{"schemaVersion":`)
	// A file too large to read names no Flow type, so only the list reaches it.
	padding := `{"id":"pad","kind":"attribute","name":"` + strings.Repeat("p", 1000) + `"},`
	nodes := strings.Repeat(padding, (maxFlowDefinitionBytes/len(padding))+10)
	writeFlowDefinitionTestFile(t, directory, "huge.json", strings.Replace(
		validFlowDefinitionV2("HugeFlow", true), `"nodes":[]`, `"nodes":[`+strings.TrimSuffix(nodes, ",")+`]`, 1,
	))
	service := newFakeDefinitionFlowService(map[string]string{"RefundFlow": validFlowDefinitionV2("RefundFlow", true)})
	handler := newDefinitionTestServer(t, directory, service)

	body := getFlowDefinitionTypeList(t, handler)
	if body.Directory == nil || *body.Directory != directory {
		t.Fatalf("directory = %v, want %q", body.Directory, directory)
	}
	listedFlowTypes := make([]string, 0, len(body.FlowTypes))
	for _, entry := range body.FlowTypes {
		listedFlowTypes = append(listedFlowTypes, entry["flowType"])
	}
	if strings.Join(listedFlowTypes, ",") != "OrderFlow,RefundFlow,malformed" {
		t.Fatalf("flowTypes = %+v", body.FlowTypes)
	}
	if len(body.RejectedFiles) != 1 {
		t.Fatalf("rejectedFiles = %+v", body.RejectedFiles)
	}
	rejected := body.RejectedFiles[0]
	if rejected["file"] != "huge.json" || rejected["flowName"] != "" || rejected["error"] == "" || rejected["valid"] != false {
		t.Fatalf("rejected file = %+v", rejected)
	}
	if _, hasGraph := rejected["graph"]; hasGraph {
		t.Fatalf("rejected file carries a graph: %+v", rejected)
	}
	if len(service.readFlowTypes) != 0 {
		t.Fatalf("the list read uploaded definitions: %v", service.readFlowTypes)
	}

	// The list reports a rejected file exactly as GET /api/flow-definitions does.
	catalogResponse := httptest.NewRecorder()
	handler.ServeHTTP(catalogResponse, httptest.NewRequest(http.MethodGet, "/api/flow-definitions", nil))
	var catalog struct {
		Directory   string           `json:"directory"`
		Definitions []map[string]any `json:"definitions"`
	}
	if err := json.Unmarshal(catalogResponse.Body.Bytes(), &catalog); err != nil {
		t.Fatal(err)
	}
	if catalog.Directory != directory {
		t.Fatalf("catalog directory = %q", catalog.Directory)
	}
	for _, definition := range catalog.Definitions {
		if definition["file"] == "huge.json" {
			if !jsonEqual(t, definition, rejected) {
				t.Fatalf("catalog entry = %+v, list entry = %+v", definition, rejected)
			}
			return
		}
	}
	t.Fatalf("catalog has no huge.json: %+v", catalog.Definitions)
}

func TestFlowDefinitionTypeListOmitsTheDirectoryWithoutOne(t *testing.T) {
	service := newFakeDefinitionFlowService(map[string]string{"RefundFlow": validFlowDefinitionV2("RefundFlow", true)})
	body := getFlowDefinitionTypeList(t, newDefinitionTestServer(t, "", service))
	if body.Directory != nil {
		t.Fatalf("directory = %q, want none", *body.Directory)
	}
	if body.RejectedFiles != nil {
		t.Fatalf("rejectedFiles = %+v, want none", body.RejectedFiles)
	}
	if len(body.FlowTypes) != 1 || body.FlowTypes[0]["flowType"] != "RefundFlow" {
		t.Fatalf("flowTypes = %+v", body.FlowTypes)
	}
}

func jsonEqual(t *testing.T, left any, right any) bool {
	t.Helper()
	leftJSON, err := json.Marshal(left)
	if err != nil {
		t.Fatal(err)
	}
	rightJSON, err := json.Marshal(right)
	if err != nil {
		t.Fatal(err)
	}
	return string(leftJSON) == string(rightJSON)
}
