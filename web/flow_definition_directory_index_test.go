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
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

func TestFlowDefinitionDirectoryParsesEachFileOnceAcrossPerTypeReads(t *testing.T) {
	directory := t.TempDir()
	flowTypes := []string{"AFlow", "BFlow", "CFlow", "DFlow"}
	for _, flowType := range flowTypes {
		writeFlowDefinitionTestFile(t, directory, strings.ToLower(flowType)+".json", validFlowDefinitionV2(flowType, true))
	}
	assets := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}}
	service := newFakeDefinitionFlowService(nil)
	sources, err := newFlowDefinitionSources(directory, service, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	server, err := newServer(&Config{FlowRenderingDirectory: directory}, service, assets, sources)
	if err != nil {
		t.Fatal(err)
	}
	handler := server.Handler()
	index := sources.directoryIndex

	// Designs reads the list, then every listed Flow type; directory types have no storage revision.
	openDesigns := func() {
		t.Helper()
		getFlowDefinitionTypeList(t, handler)
		for _, flowType := range flowTypes {
			getFlowTypeDefinitions(t, handler, flowType)
		}
	}
	openDesigns()
	if parsed := index.parsedFileCount(); parsed != len(flowTypes) {
		t.Fatalf("first Designs load parsed %d files, want %d", parsed, len(flowTypes))
	}
	openDesigns()
	if parsed := index.parsedFileCount(); parsed != len(flowTypes) {
		t.Fatalf("a navigation with unchanged files parsed %d files in total, want %d", parsed, len(flowTypes))
	}

	// An edit, an addition, and a removal are each visible on the next read.
	edited := strings.Replace(validFlowDefinitionV2("AFlow", true), `"path":"flow.go"`, `"path":"edited.go"`, 1)
	writeFlowDefinitionTestFile(t, directory, "aflow.json", edited)
	later := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(filepath.Join(directory, "aflow.json"), later, later); err != nil {
		t.Fatal(err)
	}
	writeFlowDefinitionTestFile(t, directory, "eflow.json", validFlowDefinitionV2("EFlow", true))
	if err := os.Remove(filepath.Join(directory, "dflow.json")); err != nil {
		t.Fatal(err)
	}
	if path := getFlowTypeDefinitions(t, handler, "AFlow").Definitions[0].SourcePath; path != "edited.go" {
		t.Fatalf("sourcePath = %q, want the edited file", path)
	}
	if parsed := index.parsedFileCount(); parsed != len(flowTypes)+2 {
		t.Fatalf("parsed %d files after one edit and one addition, want %d", parsed, len(flowTypes)+2)
	}
	listed := make([]string, 0)
	for _, entry := range getFlowDefinitionTypeList(t, handler).FlowTypes {
		listed = append(listed, entry["flowType"])
	}
	if strings.Join(listed, ",") != "AFlow,BFlow,CFlow,EFlow" {
		t.Fatalf("flowTypes = %v", listed)
	}
}

func TestEmbeddedSiteParsesEachDirectoryFileOnceAcrossRequests(t *testing.T) {
	directory := t.TempDir()
	flowTypes := []string{"AFlow", "BFlow", "CFlow"}
	for _, flowType := range flowTypes {
		writeFlowDefinitionTestFile(t, directory, strings.ToLower(flowType)+".json", validFlowDefinitionV2(flowType, true))
	}
	site, err := NewEmbeddedSite(&EmbeddedSiteConfig{}, fstest.MapFS{
		"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")},
	})
	if err != nil {
		t.Fatal(err)
	}
	service := newFakeDefinitionFlowService(nil)
	// Each request builds its target anew, as an embedding host does.
	handler := http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		site.ServeTarget(response, request, EmbeddedSiteTarget{
			FlowServiceClient: service, BasePath: "/", FlowRenderingDirectory: directory + string(filepath.Separator),
		})
	})
	openDesigns := func() {
		t.Helper()
		getFlowDefinitionTypeList(t, handler)
		for _, flowType := range flowTypes {
			getFlowTypeDefinitions(t, handler, flowType)
		}
	}
	openDesigns()
	openDesigns()
	absoluteDirectory, err := filepath.Abs(directory)
	if err != nil {
		t.Fatal(err)
	}
	index := site.flowDefinitionDirectoryIndexes.indexFor(absoluteDirectory)
	if parsed := index.parsedFileCount(); parsed != len(flowTypes) {
		t.Fatalf("two Designs loads over %d requests parsed %d files, want %d", 2*(len(flowTypes)+1), parsed, len(flowTypes))
	}

	edited := strings.Replace(validFlowDefinitionV2("BFlow", true), `"path":"flow.go"`, `"path":"edited.go"`, 1)
	writeFlowDefinitionTestFile(t, directory, "bflow.json", edited)
	later := time.Now().Add(2 * time.Second)
	if err := os.Chtimes(filepath.Join(directory, "bflow.json"), later, later); err != nil {
		t.Fatal(err)
	}
	if path := getFlowTypeDefinitions(t, handler, "BFlow").Definitions[0].SourcePath; path != "edited.go" {
		t.Fatalf("sourcePath = %q, want the edited file", path)
	}
	if parsed := index.parsedFileCount(); parsed != len(flowTypes)+1 {
		t.Fatalf("parsed %d files after one edit, want %d", parsed, len(flowTypes)+1)
	}
}

func getFlowTypeDefinitions(t *testing.T, handler http.Handler, flowType string) flowTypeDefinitionsResponse {
	t.Helper()
	response := httptest.NewRecorder()
	target := "/api/flow-definitions/by-type?" + url.Values{"flowType": {flowType}}.Encode()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, target, nil))
	if response.Code != http.StatusOK {
		t.Fatalf("by-type %s status = %d: %s", flowType, response.Code, response.Body.String())
	}
	var body flowTypeDefinitionsResponse
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}
