// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
)

func newFlowDefinitionCacheTestLogger() (*slog.Logger, *bytes.Buffer) {
	var output bytes.Buffer
	return slog.New(slog.NewTextHandler(&output, &slog.HandlerOptions{Level: slog.LevelDebug})), &output
}

// openTestFlowDefinitionDiskCache opens a cache of its own, as another process or a restarted one would.
func openTestFlowDefinitionDiskCache(t *testing.T, directory string, maxBytes int64) *flowDefinitionDiskCache {
	t.Helper()
	logger, _ := newFlowDefinitionCacheTestLogger()
	cache := openUnsharedFlowDefinitionDiskCache(directory, maxBytes, logger)
	if cache == nil {
		t.Fatalf("cache in %s did not open", directory)
	}
	return cache
}

func newCachedTestSources(
	t *testing.T, service *fakeDefinitionFlowService, disk *flowDefinitionDiskCache, serverIdentity string,
) flowDefinitionSources {
	t.Helper()
	sources, err := newFlowDefinitionSources("", service, newFlowDefinitionServerCache(disk, serverIdentity))
	if err != nil {
		t.Fatal(err)
	}
	return sources
}

func newRevisionedFakeService(count int) *fakeDefinitionFlowService {
	definitions := make(map[string]string, count)
	revisions := make(map[string]string, count)
	for index := range count {
		flowType := fmt.Sprintf("Flow%02d", index)
		definitions[flowType] = validFlowDefinitionV2(flowType, true)
		revisions[flowType] = "r1-" + flowType
	}
	service := newFakeDefinitionFlowService(definitions)
	service.revisions = revisions
	return service
}

// cacheFileNames lists the cache's own subdirectory of the configured directory.
func cacheFileNames(t *testing.T, directory string) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(directory, flowDefinitionCacheSubdirectory))
	if err != nil {
		t.Fatal(err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	return names
}

func readFlowTypesSince(service *fakeDefinitionFlowService, previousRequests int) []string {
	flowTypes := make([]string, 0)
	for _, request := range service.readRequests()[previousRequests:] {
		flowTypes = append(flowTypes, request...)
	}
	return flowTypes
}

func TestFlowDefinitionCacheServesUnchangedRevisionsFromDisk(t *testing.T) {
	service := newRevisionedFakeService(20)
	cacheDirectory := t.TempDir()
	sources := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes), "server-a")

	cold, err := sources.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	coldRequests := len(service.readRequests())
	if coldRequests != 2 || len(cold.V2Definitions) != 20 {
		t.Fatalf("cold load: %d GetFlowDefinitions calls, %d definitions", coldRequests, len(cold.V2Definitions))
	}
	if files := cacheFileNames(t, cacheDirectory); len(files) != 20 {
		t.Fatalf("cache files = %v", files)
	}

	// A fresh cache object over the same directory stands for a restarted Dex Web.
	restarted := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes), "server-a")
	for _, warmSources := range []flowDefinitionSources{sources, restarted} {
		warm, err := warmSources.Load(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if read := readFlowTypesSince(service, coldRequests); len(read) != 0 {
			t.Fatalf("warm load read %v", read)
		}
		if !bytes.Equal(warm.Response, cold.Response) || !bytes.Equal(warm.metadataResponse, cold.metadataResponse) ||
			warm.DefinitionRevision != cold.DefinitionRevision || !maps.Equal(warm.flowTypeRevisions, cold.flowTypeRevisions) {
			t.Fatalf("warm snapshot differs:\n%s\n%s", warm.metadataResponse, cold.metadataResponse)
		}
	}
	service.mu.Lock()
	listCalls := service.listCalls
	service.mu.Unlock()
	if listCalls != 3 {
		t.Fatalf("ListFlowDefinitions calls = %d; want one per load", listCalls)
	}
}

func TestFlowDefinitionCacheRereadsOnlyTheChangedFlowType(t *testing.T) {
	service := newRevisionedFakeService(5)
	sources := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, t.TempDir(), DefaultFlowDefinitionCacheMaxBytes), "server-a")
	if _, err := sources.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	previousRequests := len(service.readRequests())
	changed := strings.Replace(validFlowDefinitionV2("Flow03", true), `"path":"flow.go"`, `"path":"changed.go"`, 1)
	service.mu.Lock()
	service.stored["Flow03"] = []byte(changed)
	service.revisions["Flow03"] = "r2-Flow03"
	service.mu.Unlock()

	snapshot, err := sources.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if read := readFlowTypesSince(service, previousRequests); !slices.Equal(read, []string{"Flow03"}) {
		t.Fatalf("read %v; want only Flow03", read)
	}
	if definition := definitionByID(t, snapshot, "uploaded:Flow03"); definition.SourcePath != "changed.go" || definition.storageRevision != "r2-Flow03" {
		t.Fatalf("Flow03 = %+v", definition)
	}
}

func TestFlowDefinitionCacheReadsOldServersAsBeforeAndWritesNothing(t *testing.T) {
	service := newRevisionedFakeService(3)
	service.revisions = nil
	cacheDirectory := t.TempDir()
	sources := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes), "server-a")
	uncached := newTestFlowDefinitionSources(t, "", service)

	for range 2 {
		previousRequests := len(service.readRequests())
		snapshot, err := sources.Load(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if read := readFlowTypesSince(service, previousRequests); len(read) != 3 {
			t.Fatalf("read %v; want every Flow type", read)
		}
		expected, err := uncached.Load(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(snapshot.Response, expected.Response) {
			t.Fatalf("cached sources changed the snapshot:\n%s\n%s", snapshot.metadataResponse, expected.metadataResponse)
		}
	}
	if files := cacheFileNames(t, cacheDirectory); len(files) != 0 {
		t.Fatalf("old server left cache files %v", files)
	}
	list, err := sources.listFlowTypes(context.Background())
	if err != nil || len(list.FlowTypes) != 3 || list.FlowTypes[0].Revision != "" {
		t.Fatalf("list = %+v, err = %v", list, err)
	}
}

func TestFlowDefinitionCacheIgnoresRevisionsThatDoNotMatchTheFlowTypes(t *testing.T) {
	for _, revisions := range [][]*dexpb.FlowDefinitionRevision{
		{{FlowType: "FlowB", Revision: "rB"}, {FlowType: "FlowA", Revision: "rA"}},
		{{FlowType: "FlowA", Revision: "rA"}},
	} {
		listed := listedPage(&dexpb.ListFlowDefinitionsResponse{FlowTypes: []string{"FlowA", "FlowB"}, Revisions: revisions})
		if !slices.Equal(listed, []listedFlowDefinition{{flowType: "FlowA"}, {flowType: "FlowB"}}) {
			t.Fatalf("listed = %+v", listed)
		}
	}
	listed := listedPage(&dexpb.ListFlowDefinitionsResponse{
		FlowTypes: []string{"FlowA"}, Revisions: []*dexpb.FlowDefinitionRevision{{FlowType: "FlowA", Revision: "rA"}},
	})
	if !slices.Equal(listed, []listedFlowDefinition{{flowType: "FlowA", revision: "rA"}}) {
		t.Fatalf("listed = %+v", listed)
	}
}

func TestFlowDefinitionCacheStoresUnderTheRevisionThatGetReturned(t *testing.T) {
	service := newRevisionedFakeService(3)
	service.readRevisions = map[string]string{"Flow00": "", "Flow01": "r2-Flow01"}
	cacheDirectory := t.TempDir()
	sources := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes), "server-a")
	if _, err := sources.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	if files := cacheFileNames(t, cacheDirectory); len(files) != 2 {
		t.Fatalf("cache files = %v; want Flow01 under r2 and Flow02", files)
	}
	previousRequests := len(service.readRequests())
	if _, err := sources.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	// Flow00 has no Get revision, and Flow01 is still listed under r1, which nothing stored.
	if read := readFlowTypesSince(service, previousRequests); !slices.Equal(read, []string{"Flow00", "Flow01"}) {
		t.Fatalf("read %v", read)
	}
	service.mu.Lock()
	service.revisions["Flow01"] = "r2-Flow01"
	service.mu.Unlock()
	previousRequests = len(service.readRequests())
	if _, err := sources.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	if read := readFlowTypesSince(service, previousRequests); !slices.Equal(read, []string{"Flow00"}) {
		t.Fatalf("read %v; want only Flow00", read)
	}
}

func TestFlowDefinitionCacheEvictsTheLeastRecentlyUsedFile(t *testing.T) {
	directory := t.TempDir()
	document := func(flowType string) flowDefinitionDocument {
		return flowDefinitionDocument{origin: flowDefinitionOriginUploaded, flowType: flowType, data: []byte(validFlowDefinitionV2(flowType, true))}
	}
	key := func(flowType string) flowDefinitionCacheKey {
		return flowDefinitionCacheKey{serverIdentity: "server-a", flowType: flowType, revision: "r1"}
	}
	encoded, err := encodeFlowDefinitionCacheFile(key("FlowA"), document("FlowA"))
	if err != nil {
		t.Fatal(err)
	}
	cache := openTestFlowDefinitionDiskCache(t, directory, int64(2*len(encoded)+len(encoded)/2))
	cache.write(key("FlowA"), document("FlowA"))
	cache.write(key("FlowB"), document("FlowB"))
	setCacheFileTime(t, cache, key("FlowA"), -2*time.Minute)
	setCacheFileTime(t, cache, key("FlowB"), -time.Minute)
	// Another instance's read marks FlowA as recently used for every process.
	if _, found := openTestFlowDefinitionDiskCache(t, directory, cache.maxBytes).read(key("FlowA")); !found {
		t.Fatal("FlowA missed")
	}
	cache.write(key("FlowC"), document("FlowC"))

	if _, found := cache.read(key("FlowB")); found {
		t.Fatal("FlowB, the least recently used, was kept")
	}
	for _, flowType := range []string{"FlowA", "FlowC"} {
		if _, found := cache.read(key(flowType)); !found {
			t.Fatalf("%s was evicted", flowType)
		}
	}
	if files := cacheFileNames(t, directory); len(files) != 2 {
		t.Fatalf("cache files = %v", files)
	}
}

func setCacheFileTime(t *testing.T, cache *flowDefinitionDiskCache, key flowDefinitionCacheKey, age time.Duration) {
	t.Helper()
	modified := time.Now().Add(age)
	if err := os.Chtimes(filepath.Join(cache.directory, key.fileName()), modified, modified); err != nil {
		t.Fatal(err)
	}
}

func cacheEntryBytes(t *testing.T, directory string) int64 {
	t.Helper()
	total := int64(0)
	for _, name := range cacheFileNames(t, directory) {
		if !flowDefinitionCacheEntryName.MatchString(name) {
			continue
		}
		info, err := os.Stat(filepath.Join(directory, flowDefinitionCacheSubdirectory, name))
		if err != nil {
			t.Fatal(err)
		}
		total += info.Size()
	}
	return total
}

func TestFlowDefinitionCacheInstancesSharingADirectoryStayNearTheCap(t *testing.T) {
	directory := t.TempDir()
	key := func(flowType string) flowDefinitionCacheKey {
		return flowDefinitionCacheKey{serverIdentity: "server-a", flowType: flowType, revision: "r1"}
	}
	document := func(flowType string) flowDefinitionDocument {
		return flowDefinitionDocument{flowType: flowType, data: []byte(validFlowDefinitionV2(flowType, true))}
	}
	encoded, err := encodeFlowDefinitionCacheFile(key("Flow00"), document("Flow00"))
	if err != nil {
		t.Fatal(err)
	}
	maxBytes := int64(4*len(encoded) + len(encoded)/2)
	first := openTestFlowDefinitionDiskCache(t, directory, maxBytes)
	second := openTestFlowDefinitionDiskCache(t, directory, maxBytes)
	for index := range 20 {
		writer := first
		if index%2 == 1 {
			writer = second
		}
		flowType := fmt.Sprintf("Flow%02d", index)
		writer.write(key(flowType), document(flowType))
		setCacheFileTime(t, writer, key(flowType), time.Duration(index-100)*time.Second)
	}
	if total := cacheEntryBytes(t, directory); total > maxBytes {
		t.Fatalf("two instances left %d bytes; cap %d", total, maxBytes)
	}
	for _, flowType := range []string{"Flow18", "Flow19"} {
		if _, found := first.read(key(flowType)); !found {
			t.Fatalf("newest entry %s was evicted", flowType)
		}
	}
}

func TestFlowDefinitionCacheLeavesLookAlikeFilesAlone(t *testing.T) {
	directory := t.TempDir()
	entryDirectory := filepath.Join(directory, flowDefinitionCacheSubdirectory)
	if err := os.MkdirAll(entryDirectory, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := time.Now().Add(-time.Hour)
	userFiles := []string{
		filepath.Join(directory, "notes.fdc"),
		filepath.Join(directory, ".tmp-123"),
		filepath.Join(directory, strings.Repeat("a", 64)+".fdc"),
		filepath.Join(entryDirectory, "notes.fdc"),
		filepath.Join(entryDirectory, ".tmp-draft"),
		filepath.Join(entryDirectory, strings.Repeat("A", 64)+".fdc"),
	}
	for _, userFile := range userFiles {
		if err := os.WriteFile(userFile, bytes.Repeat([]byte("x"), 4096), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(userFile, stale, stale); err != nil {
			t.Fatal(err)
		}
	}
	key := flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "FlowA", revision: "r1"}
	document := flowDefinitionDocument{flowType: "FlowA", data: []byte(validFlowDefinitionV2("FlowA", true))}
	encoded, err := encodeFlowDefinitionCacheFile(key, document)
	if err != nil {
		t.Fatal(err)
	}
	cache := openTestFlowDefinitionDiskCache(t, directory, int64(len(encoded)))
	for _, flowType := range []string{"FlowA", "FlowB", "FlowC"} {
		cache.write(flowDefinitionCacheKey{serverIdentity: "server-a", flowType: flowType, revision: "r1"},
			flowDefinitionDocument{flowType: flowType, data: []byte(validFlowDefinitionV2(flowType, true))})
	}
	openTestFlowDefinitionDiskCache(t, directory, 1)
	for _, userFile := range userFiles {
		if _, err := os.Stat(userFile); err != nil {
			t.Fatalf("user file %s was removed: %v", userFile, err)
		}
	}
}

func TestFlowDefinitionCacheReadsOnlyRegularFiles(t *testing.T) {
	directory := t.TempDir()
	cache := openTestFlowDefinitionDiskCache(t, directory, DefaultFlowDefinitionCacheMaxBytes)
	key := flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "FlowA", revision: "r1"}
	target := filepath.Join(t.TempDir(), "target")
	encoded, err := encodeFlowDefinitionCacheFile(key, flowDefinitionDocument{flowType: "FlowA", data: []byte(validFlowDefinitionV2("FlowA", true))})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, encoded, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(cache.directory, key.fileName())); err != nil {
		t.Fatal(err)
	}
	if _, found := cache.read(key); found {
		t.Fatal("a symbolic link was followed")
	}
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("the link target was touched: %v", err)
	}
}

func TestFlowDefinitionCacheStaysOffWhenItsDirectoryCannotBeListed(t *testing.T) {
	directory := t.TempDir()
	entryDirectory := filepath.Join(directory, flowDefinitionCacheSubdirectory)
	if err := os.Mkdir(entryDirectory, 0o300); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(entryDirectory, 0o700) })
	logger, output := newFlowDefinitionCacheTestLogger()
	if cache := openFlowDefinitionDiskCache(directory, DefaultFlowDefinitionCacheMaxBytes, logger); cache != nil {
		t.Fatal("cache opened in a directory it cannot list")
	}
	if warnings := strings.Count(output.String(), "level=WARN"); warnings != 1 || !strings.Contains(output.String(), "list cache directory") {
		t.Fatalf("log = %s", output.String())
	}
}

func TestFlowDefinitionCacheRemovesCorruptedAndTruncatedFiles(t *testing.T) {
	service := newRevisionedFakeService(2)
	cacheDirectory := t.TempDir()
	sources := newCachedTestSources(t, service, openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes), "server-a")
	cold, err := sources.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	entryDirectory := filepath.Join(cacheDirectory, flowDefinitionCacheSubdirectory)
	flow00File := filepath.Join(entryDirectory, flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "Flow00", revision: "r1-Flow00"}.fileName())
	flow01File := filepath.Join(entryDirectory, flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "Flow01", revision: "r1-Flow01"}.fileName())
	flow00Data, err := os.ReadFile(flow00File)
	if err != nil {
		t.Fatal(err)
	}
	corrupted := bytes.Replace(flow00Data, []byte("Flow00"), []byte("Flow99"), 2)
	if err := os.WriteFile(flow00File, corrupted, 0o600); err != nil {
		t.Fatal(err)
	}
	flow01Data, err := os.ReadFile(flow01File)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(flow01File, flow01Data[:len(flow01Data)-10], 0o600); err != nil {
		t.Fatal(err)
	}

	previousRequests := len(service.readRequests())
	snapshot, err := sources.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if read := readFlowTypesSince(service, previousRequests); !slices.Equal(read, []string{"Flow00", "Flow01"}) {
		t.Fatalf("read %v; want both damaged Flow types", read)
	}
	if !bytes.Equal(snapshot.Response, cold.Response) {
		t.Fatal("damaged cache files reached the snapshot")
	}
	for _, filePath := range []string{flow00File, flow01File} {
		data, err := os.ReadFile(filePath)
		if err != nil || !bytes.Equal(data, map[string][]byte{flow00File: flow00Data, flow01File: flow01Data}[filePath]) {
			t.Fatalf("%s was not replaced by a good copy: %v", filePath, err)
		}
	}

	if err := os.WriteFile(flow00File, []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	cache := openTestFlowDefinitionDiskCache(t, cacheDirectory, DefaultFlowDefinitionCacheMaxBytes)
	if _, found := cache.read(flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "Flow00", revision: "r1-Flow00"}); found {
		t.Fatal("garbage was a hit")
	}
	if _, err := os.Stat(flow00File); !os.IsNotExist(err) {
		t.Fatalf("garbage file was kept: %v", err)
	}
}

func TestFlowDefinitionCacheWarnsOnceAndStaysOffWhenTheDirectoryIsUnusable(t *testing.T) {
	parentFile := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(parentFile, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	logger, output := newFlowDefinitionCacheTestLogger()
	if cache := openFlowDefinitionDiskCache(filepath.Join(parentFile, "cache"), DefaultFlowDefinitionCacheMaxBytes, logger); cache != nil {
		t.Fatal("cache opened under a regular file")
	}
	if warnings := strings.Count(output.String(), "level=WARN"); warnings != 1 {
		t.Fatalf("warnings = %d:\n%s", warnings, output.String())
	}

	service := newRevisionedFakeService(2)
	assets := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}}
	server, err := NewServer(&Config{
		FlowDefinitionCacheMaxBytes: DefaultFlowDefinitionCacheMaxBytes, FlowDefinitionCacheDirectory: filepath.Join(parentFile, "cache"),
		FlowDefinitionCacheServerIdentity: "server-a",
	}, service, assets)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/flow-definitions", nil))
		if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"definitionCount":2`) {
			t.Fatalf("GET /api/flow-definitions = %d %s", response.Code, response.Body.String())
		}
	}
	if len(service.readRequests()) != 2 {
		t.Fatalf("GetFlowDefinitions calls = %d; want one per load", len(service.readRequests()))
	}
}

func TestFlowDefinitionCacheRefusesADirectoryOthersCanWrite(t *testing.T) {
	directory := filepath.Join(t.TempDir(), "shared")
	if err := os.Mkdir(directory, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(directory, 0o777); err != nil {
		t.Fatal(err)
	}
	logger, output := newFlowDefinitionCacheTestLogger()
	if cache := openFlowDefinitionDiskCache(directory, DefaultFlowDefinitionCacheMaxBytes, logger); cache != nil {
		t.Fatal("cache opened in a world-writable directory")
	}
	if !strings.Contains(output.String(), "other users can write") {
		t.Fatalf("log = %s", output.String())
	}
}

func TestFlowDefinitionCacheKeepsDexServerIdentitiesApart(t *testing.T) {
	disk := openTestFlowDefinitionDiskCache(t, t.TempDir(), DefaultFlowDefinitionCacheMaxBytes)
	serverA := newRevisionedFakeService(1)
	serverB := newRevisionedFakeService(1)
	serverB.stored["Flow00"] = []byte(strings.Replace(validFlowDefinitionV2("Flow00", true), `"path":"flow.go"`, `"path":"server-b.go"`, 1))
	sourcesA := newCachedTestSources(t, serverA, disk, "server-a")
	sourcesB := newCachedTestSources(t, serverB, disk, "server-b")

	if _, err := sourcesA.Load(context.Background()); err != nil {
		t.Fatal(err)
	}
	snapshotB, err := sourcesB.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(serverB.readRequests()) != 1 || definitionByID(t, snapshotB, "uploaded:Flow00").SourcePath != "server-b.go" {
		t.Fatalf("server B reads = %v, definition = %+v", serverB.readRequests(), definitionByID(t, snapshotB, "uploaded:Flow00"))
	}
	snapshotA, err := sourcesA.Load(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(serverA.readRequests()) != 1 || definitionByID(t, snapshotA, "uploaded:Flow00").SourcePath != "flow.go" {
		t.Fatalf("server A reads = %v, definition = %+v", serverA.readRequests(), definitionByID(t, snapshotA, "uploaded:Flow00"))
	}
}

func TestFlowDefinitionCacheStartupRemovesStaleTempFilesAndTrimsToTheCap(t *testing.T) {
	cache := openTestFlowDefinitionDiskCache(t, t.TempDir(), DefaultFlowDefinitionCacheMaxBytes)
	directory := cache.directory
	key := func(flowType string) flowDefinitionCacheKey {
		return flowDefinitionCacheKey{serverIdentity: "server-a", flowType: flowType, revision: "r1"}
	}
	for index, flowType := range []string{"FlowA", "FlowB", "FlowC"} {
		cache.write(key(flowType), flowDefinitionDocument{flowType: flowType, data: []byte(validFlowDefinitionV2(flowType, true))})
		modified := time.Now().Add(time.Duration(index-10) * time.Minute)
		if err := os.Chtimes(filepath.Join(directory, key(flowType).fileName()), modified, modified); err != nil {
			t.Fatal(err)
		}
	}
	staleTemp := filepath.Join(directory, flowDefinitionCacheTempPrefix+"1234")
	activeTemp := filepath.Join(directory, flowDefinitionCacheTempPrefix+"5678")
	for _, temp := range []string{staleTemp, activeTemp} {
		if err := os.WriteFile(temp, []byte("partial"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	stale := time.Now().Add(-time.Hour)
	if err := os.Chtimes(staleTemp, stale, stale); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(directory, key("FlowC").fileName()))
	if err != nil {
		t.Fatal(err)
	}

	reopened := openTestFlowDefinitionDiskCache(t, filepath.Dir(directory), info.Size()+1)
	if _, err := os.Stat(staleTemp); !os.IsNotExist(err) {
		t.Fatalf("stale temp file was kept: %v", err)
	}
	if _, err := os.Stat(activeTemp); err != nil {
		t.Fatalf("recent temp file was removed: %v", err)
	}
	if _, found := reopened.read(key("FlowC")); !found {
		t.Fatal("the newest file was trimmed")
	}
	for _, flowType := range []string{"FlowA", "FlowB"} {
		if _, err := os.Stat(filepath.Join(directory, key(flowType).fileName())); !os.IsNotExist(err) {
			t.Fatalf("%s was kept over the cap: %v", flowType, err)
		}
	}
}

func TestFlowDefinitionRoutesReportStorageRevisionsInBodiesAndETags(t *testing.T) {
	newHandler := func(revisions map[string]string) (http.Handler, *fakeDefinitionFlowService) {
		service := newRevisionedFakeService(1)
		service.revisions = revisions
		assets := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}}
		server, err := NewServer(&Config{
			FlowDefinitionCacheMaxBytes: DefaultFlowDefinitionCacheMaxBytes, FlowDefinitionCacheDirectory: t.TempDir(),
			FlowDefinitionCacheServerIdentity: "server-a",
		}, service, assets)
		if err != nil {
			t.Fatal(err)
		}
		return server.Handler(), service
	}
	get := func(handler http.Handler, target string, ifNoneMatch string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, target, nil)
		if ifNoneMatch != "" {
			request.Header.Set("If-None-Match", ifNoneMatch)
		}
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return response
	}
	withRevisions, withRevisionsService := newHandler(map[string]string{"Flow00": "r1-Flow00"})
	withoutRevisions, _ := newHandler(nil)

	var types struct {
		FlowTypes []map[string]string `json:"flowTypes"`
	}
	if err := json.Unmarshal(get(withRevisions, "/api/flow-definition-types", "").Body.Bytes(), &types); err != nil {
		t.Fatal(err)
	}
	if len(types.FlowTypes) != 1 || types.FlowTypes[0]["revision"] != "r1-Flow00" {
		t.Fatalf("flowTypes = %+v", types.FlowTypes)
	}
	if body := get(withoutRevisions, "/api/flow-definition-types", "").Body.String(); !strings.Contains(body, `"revision":""`) {
		t.Fatalf("old server body = %s", body)
	}

	byType := get(withRevisions, "/api/flow-definitions/by-type?flowType=Flow00", "")
	var body struct {
		Revision string `json:"revision"`
	}
	if err := json.Unmarshal(byType.Body.Bytes(), &body); err != nil || body.Revision != "r1-Flow00" {
		t.Fatalf("by-type revision = %q, err = %v", body.Revision, err)
	}
	oldByType := get(withoutRevisions, "/api/flow-definitions/by-type?flowType=Flow00", "")
	if !strings.Contains(oldByType.Body.String(), `"revision":""`) {
		t.Fatalf("old server by-type = %s", oldByType.Body.String())
	}
	var definitionRevision struct {
		DefinitionRevision string `json:"definitionRevision"`
	}
	if err := json.Unmarshal(oldByType.Body.Bytes(), &definitionRevision); err != nil {
		t.Fatal(err)
	}
	// Without a storage revision, the ETag stays the Dex Web revision that older pages send back.
	if oldByType.Header().Get("ETag") != strconv.Quote(definitionRevision.DefinitionRevision) {
		t.Fatalf("old server ETag = %q", oldByType.Header().Get("ETag"))
	}
	oldStyleETag := strconv.Quote(definitionRevision.DefinitionRevision)
	if revalidated := get(withoutRevisions, "/api/flow-definitions/by-type?flowType=Flow00", oldStyleETag); revalidated.Code != http.StatusNotModified {
		t.Fatalf("old-style If-None-Match without a storage revision = %d", revalidated.Code)
	}
	etag := byType.Header().Get("ETag")
	if etag == "" || etag == oldByType.Header().Get("ETag") || !strings.Contains(byType.Body.String(), definitionRevision.DefinitionRevision) {
		t.Fatalf("ETag = %q; without revisions %q", etag, oldByType.Header().Get("ETag"))
	}
	if notModified := get(withRevisions, "/api/flow-definitions/by-type?flowType=Flow00", etag); notModified.Code != http.StatusNotModified {
		t.Fatalf("If-None-Match status = %d", notModified.Code)
	}
	// Equal content under a new storage revision changes the ETag, so the stale answer is not revalidated.
	withRevisionsService.mu.Lock()
	withRevisionsService.revisions["Flow00"] = "r2-Flow00"
	withRevisionsService.mu.Unlock()
	if replaced := get(withRevisions, "/api/flow-definitions/by-type?flowType=Flow00", etag); replaced.Code != http.StatusOK ||
		replaced.Header().Get("ETag") == etag || !strings.Contains(replaced.Body.String(), `"revision":"r2-Flow00"`) {
		t.Fatalf("new storage revision = %d %s %s", replaced.Code, replaced.Header().Get("ETag"), replaced.Body.String())
	}
	if catalog, oldCatalog := get(withRevisions, "/api/flow-definitions", ""), get(withoutRevisions, "/api/flow-definitions", ""); catalog.Header().Get("ETag") != oldCatalog.Header().Get("ETag") ||
		catalog.Body.String() != oldCatalog.Body.String() {
		t.Fatalf("catalog changed:\n%s\n%s", catalog.Body.String(), oldCatalog.Body.String())
	}
}

func TestFlowTypeDefinitionRouteServesARequestedRevisionFromTheCache(t *testing.T) {
	service := newRevisionedFakeService(2)
	assets := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}}
	server, err := NewServer(&Config{
		FlowDefinitionCacheMaxBytes: DefaultFlowDefinitionCacheMaxBytes, FlowDefinitionCacheDirectory: t.TempDir(),
		FlowDefinitionCacheServerIdentity: "server-a",
	}, service, assets)
	if err != nil {
		t.Fatal(err)
	}
	get := func(target string, ifNoneMatch string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(http.MethodGet, target, nil)
		if ifNoneMatch != "" {
			request.Header.Set("If-None-Match", ifNoneMatch)
		}
		response := httptest.NewRecorder()
		server.Handler().ServeHTTP(response, request)
		return response
	}
	revisionOf := func(response *httptest.ResponseRecorder) string {
		var body struct {
			Revision string `json:"revision"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
			t.Fatalf("body = %s: %v", response.Body.String(), err)
		}
		return body.Revision
	}

	listCalls := func() int {
		service.mu.Lock()
		defer service.mu.Unlock()
		return service.listCalls
	}

	// No parameter: read as before, and the read fills the cache.
	plain := get("/api/flow-definitions/by-type?flowType=Flow00", "")
	if plain.Code != http.StatusOK || revisionOf(plain) != "r1-Flow00" || len(service.readRequests()) != 1 {
		t.Fatalf("no revision: %d %s, reads %v", plain.Code, plain.Body.String(), service.readRequests())
	}
	again := get("/api/flow-definitions/by-type?flowType=Flow00", "")
	if again.Code != http.StatusOK || len(service.readRequests()) != 2 || listCalls() != 0 {
		t.Fatalf("no revision reads again: reads %v, list calls %d", service.readRequests(), listCalls())
	}

	// A listed and cached revision: exactly one List and no Get.
	cached := get("/api/flow-definitions/by-type?flowType=Flow00&revision=r1-Flow00", "")
	if cached.Code != http.StatusOK || revisionOf(cached) != "r1-Flow00" || len(service.readRequests()) != 2 || listCalls() != 1 {
		t.Fatalf("cached revision: %d %s, reads %v, list calls %d", cached.Code, cached.Body.String(), service.readRequests(), listCalls())
	}
	if cached.Body.String() != plain.Body.String() || cached.Header().Get("ETag") != plain.Header().Get("ETag") {
		t.Fatalf("cached response differs:\n%s\n%s", cached.Body.String(), plain.Body.String())
	}
	notModified := get("/api/flow-definitions/by-type?flowType=Flow00&revision=r1-Flow00", plain.Header().Get("ETag"))
	if notModified.Code != http.StatusNotModified || len(service.readRequests()) != 2 || listCalls() != 2 {
		t.Fatalf("If-None-Match: %d, reads %v, list calls %d", notModified.Code, service.readRequests(), listCalls())
	}

	// A revision the listing does not show is read: once, stored under Get's revision, then served from disk.
	unknown := get("/api/flow-definitions/by-type?flowType=Flow01&revision=stale", "")
	if unknown.Code != http.StatusOK || revisionOf(unknown) != "r1-Flow01" || len(service.readRequests()) != 3 || listCalls() != 3 {
		t.Fatalf("unknown revision: %d %s, reads %v, list calls %d", unknown.Code, unknown.Body.String(), service.readRequests(), listCalls())
	}
	if stored := get("/api/flow-definitions/by-type?flowType=Flow01&revision=r1-Flow01", ""); stored.Code != http.StatusOK ||
		len(service.readRequests()) != 3 || listCalls() != 4 {
		t.Fatalf("stored revision: %d, reads %v, list calls %d", stored.Code, service.readRequests(), listCalls())
	}

	// A listing that no longer shows r1 makes the cached r1 a miss.
	setRevision := func(revision string) {
		service.mu.Lock()
		defer service.mu.Unlock()
		service.revisions["Flow00"] = revision
	}
	setRevision("r2-Flow00")
	relisted := get("/api/flow-definitions/by-type?flowType=Flow00&revision=r1-Flow00", "")
	if relisted.Code != http.StatusOK || revisionOf(relisted) != "r2-Flow00" || len(service.readRequests()) != 4 {
		t.Fatalf("relisted: %d %s, reads %v", relisted.Code, relisted.Body.String(), service.readRequests())
	}
	// r2 is cached now too; once the listing shows r1 again, the cached r2 is read from the Dex Server.
	setRevision("r1-Flow00")
	if unlisted := get("/api/flow-definitions/by-type?flowType=Flow00&revision=r2-Flow00", ""); unlisted.Code != http.StatusOK ||
		revisionOf(unlisted) != "r1-Flow00" || len(service.readRequests()) != 5 {
		t.Fatalf("cached but unlisted: %d %s, reads %v", unlisted.Code, unlisted.Body.String(), service.readRequests())
	}

	// A failed listing fails the request instead of serving the cached copy.
	service.mu.Lock()
	service.failure = errors.New("listing refused")
	service.mu.Unlock()
	if failed := get("/api/flow-definitions/by-type?flowType=Flow00&revision=r1-Flow00", ""); failed.Code != http.StatusServiceUnavailable ||
		!strings.Contains(failed.Body.String(), flowDefinitionSourceUnavailable) || len(service.readRequests()) != 5 {
		t.Fatalf("failed listing: %d %s, reads %v", failed.Code, failed.Body.String(), service.readRequests())
	}
	service.mu.Lock()
	service.failure = nil
	service.mu.Unlock()

	for _, query := range []string{
		"flowType=Flow00&revision=a&revision=b",
		"flowType=Flow00&revision=" + strings.Repeat("r", 257),
		"flowType=Flow00&revision=%FF",
		"flowType=Flow00&revision=%G1",
	} {
		invalid := get("/api/flow-definitions/by-type?"+query, "")
		if invalid.Code != http.StatusBadRequest || !strings.Contains(invalid.Body.String(), "FLOW_DEFINITION_REVISION_INVALID") {
			t.Fatalf("%s = %d %s", query, invalid.Code, invalid.Body.String())
		}
	}
	if longest := get("/api/flow-definitions/by-type?flowType=Flow00&revision="+strings.Repeat("r", 256), ""); longest.Code != http.StatusOK {
		t.Fatalf("256-byte revision = %d %s", longest.Code, longest.Body.String())
	}
}

func TestFlowDefinitionCacheConcurrentRevisionReadsShareOneListing(t *testing.T) {
	service := newRevisionedFakeService(1)
	disk := openTestFlowDefinitionDiskCache(t, t.TempDir(), DefaultFlowDefinitionCacheMaxBytes)
	sources := newCachedTestSources(t, service, disk, "server-a")
	if _, err := sources.loadFlowTypes(context.Background(), []string{"Flow00"}); err != nil {
		t.Fatal(err)
	}
	readsBefore := len(service.readRequests())
	service.listGate = make(chan struct{})

	const requestCount = 5
	errs := make(chan error, requestCount)
	for range requestCount {
		go func() {
			snapshot, err := sources.loadFlowTypeAtRevision(context.Background(), "Flow00", "r1-Flow00")
			if err == nil && snapshot.flowTypeRevisions["Flow00"] == "" {
				err = errors.New("snapshot has no Flow00")
			}
			errs <- err
		}()
	}
	waiters := func() int {
		disk.listings.mu.Lock()
		defer disk.listings.mu.Unlock()
		if call := disk.listings.inFlight["server-a"]; call != nil {
			return call.waiters
		}
		return -1
	}
	for deadline := time.Now().Add(10 * time.Second); waiters() != requestCount-1; {
		if time.Now().After(deadline) {
			t.Fatalf("waiters = %d", waiters())
		}
		runtime.Gosched()
	}
	close(service.listGate)
	for range requestCount {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
	service.mu.Lock()
	listCalls := service.listCalls
	service.mu.Unlock()
	if listCalls != 1 || len(service.readRequests()) != readsBefore {
		t.Fatalf("list calls %d, reads %v", listCalls, service.readRequests()[readsBefore:])
	}
	if _, isKept := disk.listings.inFlight["server-a"]; isKept {
		t.Fatal("the finished listing was kept")
	}
}

func TestFlowDefinitionCacheIsSharedBySitesOnOneDirectory(t *testing.T) {
	directory := t.TempDir()
	key := func(flowType string) flowDefinitionCacheKey {
		return flowDefinitionCacheKey{serverIdentity: "server-a", flowType: flowType, revision: "r1"}
	}
	document := func(flowType string) flowDefinitionDocument {
		return flowDefinitionDocument{flowType: flowType, data: []byte(validFlowDefinitionV2(flowType, true))}
	}
	encoded, err := encodeFlowDefinitionCacheFile(key("Flow00"), document("Flow00"))
	if err != nil {
		t.Fatal(err)
	}
	maxBytes := int64(3*len(encoded) + len(encoded)/2)
	sites := make([]*EmbeddedSite, 0, 2)
	for _, configuredDirectory := range []string{directory, filepath.Join(directory, "unused", "..")} {
		site, err := NewEmbeddedSite(&EmbeddedSiteConfig{
			FlowDefinitionCacheMaxBytes: maxBytes, FlowDefinitionCacheDirectory: configuredDirectory,
		}, fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}})
		if err != nil {
			t.Fatal(err)
		}
		sites = append(sites, site)
	}
	first, second := sites[0].flowDefinitionCache, sites[1].flowDefinitionCache
	if first == nil || first != second {
		t.Fatalf("sites on one directory use caches %p and %p", first, second)
	}
	first.write(key("Flow00"), document("Flow00"))
	if _, found := second.read(key("Flow00")); !found {
		t.Fatal("the second site missed the first site's entry")
	}
	for index := 1; index < 12; index++ {
		writer := sites[index%2].flowDefinitionCache
		flowType := fmt.Sprintf("Flow%02d", index)
		writer.write(key(flowType), document(flowType))
		setCacheFileTime(t, writer, key(flowType), time.Duration(index-100)*time.Second)
		if total := cacheEntryBytes(t, directory); total > maxBytes {
			t.Fatalf("after %s the sites left %d bytes; cap %d", flowType, total, maxBytes)
		}
	}
}

func TestFlowDefinitionCacheTreatsAnEntryReplacedWhileOpeningAsAMiss(t *testing.T) {
	directory := t.TempDir()
	cache := openTestFlowDefinitionDiskCache(t, directory, DefaultFlowDefinitionCacheMaxBytes)
	key := flowDefinitionCacheKey{serverIdentity: "server-a", flowType: "Flow00", revision: "r1"}
	cache.write(key, flowDefinitionDocument{flowType: "Flow00", data: []byte(validFlowDefinitionV2("Flow00", true))})
	entryPath := filepath.Join(cache.directory, key.fileName())
	seen, err := os.Lstat(entryPath)
	if err != nil {
		t.Fatal(err)
	}
	replacement := filepath.Join(cache.directory, "replacement")
	if err := os.WriteFile(replacement, []byte("replacement"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(replacement, entryPath); err != nil {
		t.Fatal(err)
	}
	opened, err := openFlowDefinitionCacheEntry(entryPath)
	if err != nil {
		t.Fatal(err)
	}
	defer opened.Close()
	if _, _, err := readOpenedFlowDefinitionCacheFile(seen, opened, 1<<20); !errors.Is(err, errFlowDefinitionCacheEntryReplaced) {
		t.Fatalf("reading a replaced entry: %v", err)
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "linux" {
		target := filepath.Join(t.TempDir(), "target")
		if err := os.WriteFile(target, []byte("target"), 0o600); err != nil {
			t.Fatal(err)
		}
		link := filepath.Join(cache.directory, "link")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		if file, err := openFlowDefinitionCacheEntry(link); err == nil {
			file.Close()
			t.Fatal("opening an entry followed a symbolic link")
		}
	}
}

func TestServerConfigValidatesTheFlowDefinitionCache(t *testing.T) {
	assets := fstest.MapFS{"dist/index.html": &fstest.MapFile{Data: []byte("<html><head></head><body></body></html>")}}
	for _, testCase := range []struct {
		cfg     Config
		message string
	}{
		{cfg: Config{FlowDefinitionCacheMaxBytes: -1}, message: "must not be negative"},
		{cfg: Config{FlowDefinitionCacheMaxBytes: 1}, message: "FlowDefinitionCacheServerIdentity is required"},
	} {
		if _, err := NewServer(&testCase.cfg, newFakeDefinitionFlowService(nil), assets); err == nil || !strings.Contains(err.Error(), testCase.message) {
			t.Fatalf("NewServer(%+v) error = %v", testCase.cfg, err)
		}
	}
	if _, err := NewServer(&Config{FlowDefinitionCacheServerIdentity: "unused when the cache is off"}, newFakeDefinitionFlowService(nil), assets); err != nil {
		t.Fatal(err)
	}
}
