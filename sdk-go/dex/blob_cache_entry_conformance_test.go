// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package dex

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/superdurable/dex/blob-cache-go/blobcache"
	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"google.golang.org/grpc"
	"google.golang.org/protobuf/proto"
)

// The cases live in protos/conformance/blob-cache/entries.json; every SDK asserts them.

type blobCacheFixtureBlob struct {
	FlowID           string  `json:"flowId"`
	BlobID           string  `json:"blobId"`
	BlobKind         string  `json:"blobKind"`
	Text             *string `json:"text"`
	Encoding         *string `json:"encoding"`
	ObjectPayloadHex *string `json:"objectPayloadHex"`
}

type blobCacheFixtureEntry struct {
	Name string `json:"name"`
	blobCacheFixtureBlob
	CacheKey        string `json:"cacheKey"`
	CachePayloadHex string `json:"cachePayloadHex"`
	FilePath        string `json:"filePath"`
	FileHex         string `json:"fileHex"`
}

type blobCacheFixtureForeignEntry struct {
	Name string `json:"name"`
	Why  string `json:"why"`
	blobCacheFixtureBlob
	SeededKey        string `json:"seededKey"`
	SeededPayloadHex string `json:"seededPayloadHex"`
	CacheKey         string `json:"cacheKey"`
	CachePayloadHex  string `json:"cachePayloadHex"`
}

type blobCacheFixture struct {
	Description    string                         `json:"description"`
	CacheKeyFormat string                         `json:"cacheKeyFormat"`
	Entries        []blobCacheFixtureEntry        `json:"entries"`
	ForeignEntries []blobCacheFixtureForeignEntry `json:"foreignEntries"`
}

type blobCacheFixtureFlowServiceClient struct {
	dexpb.FlowServiceClient
	t              *testing.T
	blobs          []blobCacheFixtureBlob
	loadBlobsCalls int
}

func (client *blobCacheFixtureFlowServiceClient) LoadBlobs(
	_ context.Context,
	request *dexpb.LoadBlobsRequest,
	_ ...grpc.CallOption,
) (*dexpb.LoadBlobsResponse, error) {
	client.loadBlobsCalls++
	values := make(map[string]*dexpb.Value, len(request.Entries))
	for _, entry := range request.Entries {
		blobID, found, err := getBlobID(entry.BlobValue)
		require.NoError(client.t, err)
		require.True(client.t, found)
		matched := false
		for _, blob := range client.blobs {
			if blob.FlowID == entry.FlowId && blob.BlobID == blobID.value {
				values[blob.BlobID] = blob.hydratedValue(client.t)
				matched = true
			}
		}
		require.True(client.t, matched, "unexpected LoadBlobs entry %s %s", entry.FlowId, blobID.value)
	}
	return &dexpb.LoadBlobsResponse{Values: values}, nil
}

func TestBlobCacheEntriesAreWrittenAsEverySDKWritesThem(t *testing.T) {
	fixture := readBlobCacheFixture(t)
	directory := t.TempDir()
	cache := openBlobCacheForConformance(t, directory)
	client := &blobCacheFixtureFlowServiceClient{t: t, blobs: fixtureEntryBlobs(fixture.Entries)}
	hydrator := newValueHydrator(client, cache, nil, "flow-test")

	expectedFiles := make(map[string]string, len(fixture.Entries))
	for _, entry := range fixture.Entries {
		values := []*dexpb.Value{entry.blobReference()}
		require.NoError(t, hydrator.HydrateValuesInPlace(context.Background(), valuePointers(entry.FlowID, values)), entry.Name)
		require.True(t, proto.Equal(entry.hydratedValue(t), values[0]), entry.Name)
		requireCachedPayloadHex(t, cache, entry.CacheKey, entry.CachePayloadHex)
		expectedFiles[entry.FilePath] = entry.FileHex
	}
	require.Equal(t, len(fixture.Entries), client.loadBlobsCalls)
	require.Equal(t, expectedFiles, committedBlobCacheFiles(t, directory))
}

func TestBlobCacheEntriesWrittenByEverySDKAreReadExactly(t *testing.T) {
	fixture := readBlobCacheFixture(t)
	directory := t.TempDir()
	for _, entry := range fixture.Entries {
		file, err := hex.DecodeString(entry.FileHex)
		require.NoError(t, err)
		path := filepath.Join(directory, filepath.FromSlash(entry.FilePath))
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
		require.NoError(t, os.WriteFile(path, file, 0o600))
	}
	cache := openBlobCacheForConformance(t, directory)
	client := &blobCacheFixtureFlowServiceClient{t: t}
	hydrator := newValueHydrator(client, cache, nil, "flow-test")

	for _, entry := range fixture.Entries {
		values := []*dexpb.Value{entry.blobReference()}
		require.NoError(t, hydrator.HydrateValuesInPlace(context.Background(), valuePointers(entry.FlowID, values)), entry.Name)
		require.True(t, proto.Equal(entry.hydratedValue(t), values[0]), entry.Name)
	}
	require.Zero(t, client.loadBlobsCalls)
}

func TestBlobCacheForeignEntriesAreMisses(t *testing.T) {
	for _, entry := range readBlobCacheFixture(t).ForeignEntries {
		t.Run(entry.Name, func(t *testing.T) {
			seeded, err := hex.DecodeString(entry.SeededPayloadHex)
			require.NoError(t, err)
			cache := openBlobCacheForConformance(t, t.TempDir())
			retained, err := cache.Put(entry.SeededKey, seeded)
			require.NoError(t, err)
			require.True(t, retained)
			client := &blobCacheFixtureFlowServiceClient{t: t, blobs: []blobCacheFixtureBlob{entry.blobCacheFixtureBlob}}
			hydrator := newValueHydrator(client, cache, nil, "flow-test")

			for range 2 {
				values := []*dexpb.Value{entry.blobReference()}
				require.NoError(t, hydrator.HydrateValuesInPlace(context.Background(), valuePointers(entry.FlowID, values)))
				require.True(t, proto.Equal(entry.hydratedValue(t), values[0]))
			}
			require.Equal(t, 1, client.loadBlobsCalls, "the miss loads once, and the rewritten entry is a hit")
			requireCachedPayloadHex(t, cache, entry.CacheKey, entry.CachePayloadHex)
			if entry.SeededKey != entry.CacheKey {
				requireCachedPayloadHex(t, cache, entry.SeededKey, entry.SeededPayloadHex)
			}
		})
	}
}

func readBlobCacheFixture(t *testing.T) blobCacheFixture {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "protos", "conformance", "blob-cache", "entries.json"))
	require.NoError(t, err)
	var fixture blobCacheFixture
	require.NoError(t, json.Unmarshal(data, &fixture))
	require.NotEmpty(t, fixture.Entries)
	require.NotEmpty(t, fixture.ForeignEntries)
	return fixture
}

func openBlobCacheForConformance(t *testing.T, directory string) *blobcache.Cache {
	t.Helper()
	cache, err := blobcache.New(&blobcache.Config{Dir: directory, MaxBytes: 1 << 20})
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, cache.Close()) })
	return cache
}

func fixtureEntryBlobs(entries []blobCacheFixtureEntry) []blobCacheFixtureBlob {
	blobs := make([]blobCacheFixtureBlob, 0, len(entries))
	for _, entry := range entries {
		blobs = append(blobs, entry.blobCacheFixtureBlob)
	}
	return blobs
}

func requireCachedPayloadHex(t *testing.T, cache *blobcache.Cache, key string, payloadHex string) {
	t.Helper()
	payload, found, err := cache.Get(key)
	require.NoError(t, err)
	require.True(t, found, key)
	require.Equal(t, payloadHex, hex.EncodeToString(payload), key)
}

// committedBlobCacheFiles maps each file under blobs/, relative to directory with "/", to its hex bytes.
func committedBlobCacheFiles(t *testing.T, directory string) map[string]string {
	t.Helper()
	files := make(map[string]string)
	require.NoError(t, filepath.WalkDir(filepath.Join(directory, "blobs"), func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(directory, path)
		if err != nil {
			return err
		}
		files[filepath.ToSlash(relative)] = hex.EncodeToString(content)
		return nil
	}))
	return files
}

func (blob blobCacheFixtureBlob) blobReference() *dexpb.Value {
	if blob.BlobKind == "string" {
		return &dexpb.Value{Kind: &dexpb.Value_InternalBlobIdForStringValue{InternalBlobIdForStringValue: blob.BlobID}}
	}
	return &dexpb.Value{Kind: &dexpb.Value_InternalBlobIdForObjValue{InternalBlobIdForObjValue: blob.BlobID}}
}

func (blob blobCacheFixtureBlob) hydratedValue(t *testing.T) *dexpb.Value {
	t.Helper()
	if blob.BlobKind == "string" {
		return &dexpb.Value{Kind: &dexpb.Value_StringValue{StringValue: *blob.Text}}
	}
	payload, err := hex.DecodeString(*blob.ObjectPayloadHex)
	require.NoError(t, err)
	return &dexpb.Value{Kind: &dexpb.Value_ObjValue{ObjValue: &dexpb.EncodedObject{
		Encoding: *blob.Encoding,
		Payload:  payload,
	}}}
}
