// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package blobcache

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestCacheRoundTripAndDelete(t *testing.T) {
	cache, rootDir := newTestCache(t, 1<<20)

	stringPayload := []byte("hello")
	cached, err := cache.Put("string-id", stringPayload)
	require.NoError(t, err)
	require.True(t, cached)

	objectPayload := []byte{0x0a, 0x04, 'j', 's', 'o', 'n'}
	cached, err = cache.Put("object-id", objectPayload)
	require.NoError(t, err)
	require.True(t, cached)

	actualString, found, err := cache.Get("string-id")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, stringPayload, actualString)
	actualString[0] = 'X'
	actualString, found, err = cache.Get("string-id")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, stringPayload, actualString)

	actualObject, found, err := cache.Get("object-id")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, objectPayload, actualObject)

	require.NoError(t, cache.Delete("string-id"))
	_, found, err = cache.Get("string-id")
	require.NoError(t, err)
	require.False(t, found)
	require.NoError(t, cache.Delete("missing-id"))
	require.LessOrEqual(t, cacheOwnedBytes(t, rootDir), cache.cfg.MaxBytes)
}

func TestCacheRejectsOversizedAndMismatchedContent(t *testing.T) {
	cache, rootDir := newTestCache(t, 64)

	cached, err := cache.Put("oversized", make([]byte, 128))
	require.NoError(t, err)
	require.False(t, cached)
	require.Zero(t, cacheOwnedBytes(t, rootDir))

	smallCache, smallRootDir := newTestCache(t, 1<<20)
	require.NotEmpty(t, smallRootDir)
	cached, err = smallCache.Put("immutable-id", []byte("first"))
	require.NoError(t, err)
	require.True(t, cached)

	cached, err = smallCache.Put("immutable-id", []byte("first"))
	require.NoError(t, err)
	require.True(t, cached)

	cached, err = smallCache.Put("immutable-id", []byte("second"))
	require.ErrorIs(t, err, ErrContentMismatch)
	require.False(t, cached)
}

func TestCacheKeepsIdenticalFileFromAnotherCacheOnTheSameDirectory(t *testing.T) {
	rootDir := t.TempDir()
	first := openTestCache(t, rootDir, 1<<20)
	second := openTestCache(t, rootDir, 1<<20)

	require.True(t, putForTest(t, first, "shared-id", []byte("shared-payload")))
	_, found, err := second.Get("shared-id")
	require.NoError(t, err)
	require.False(t, found)
	require.True(t, putForTest(t, second, "shared-id", []byte("shared-payload")))
	payload, found, err := second.Get("shared-id")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, []byte("shared-payload"), payload)
	require.Len(t, regularFiles(t, filepath.Join(rootDir, "blobs")), 1)
	require.Empty(t, regularFiles(t, filepath.Join(rootDir, "tmp")))

	require.True(t, putForTest(t, first, "taken-id", []byte("first-payload")))
	cached, err := second.Put("taken-id", []byte("second-payload"))
	require.ErrorIs(t, err, ErrContentMismatch)
	require.False(t, cached)
	_, found, err = second.Get("taken-id")
	require.NoError(t, err)
	require.False(t, found)
	payload, found, err = first.Get("taken-id")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, []byte("first-payload"), payload)
	require.Empty(t, regularFiles(t, filepath.Join(rootDir, "tmp")))
}

func TestCacheComparesEveryByteOfAFileFromAnotherCache(t *testing.T) {
	rootDir := t.TempDir()
	first := openTestCache(t, rootDir, 1<<20)
	second := openTestCache(t, rootDir, 1<<20)

	// Same length: the size matches, and the header's checksum differs.
	require.True(t, putForTest(t, first, "same-size-id", []byte("payload-one")))
	cached, err := second.Put("same-size-id", []byte("payload-two"))
	require.ErrorIs(t, err, ErrContentMismatch)
	require.False(t, cached)

	// One payload byte changed on disk: the size, the header and the blob ID still match.
	payload := []byte("flipped-payload")
	require.True(t, putForTest(t, first, "flipped-id", payload))
	path := first.store.pathFor("flipped-id")
	stored, err := os.ReadFile(path)
	require.NoError(t, err)
	stored[len(stored)-1] ^= 0x01
	require.NoError(t, os.WriteFile(path, stored, 0o600))
	cached, err = second.Put("flipped-id", payload)
	require.ErrorIs(t, err, ErrContentMismatch)
	require.False(t, cached)
	require.Empty(t, regularFiles(t, filepath.Join(rootDir, "tmp")))
}

func TestCacheRejectsASymlinkToAnIdenticalFile(t *testing.T) {
	// The final path must be a regular file, even when a link points at the same bytes.
	payload := []byte("linked-payload")
	source, _ := newTestCache(t, 1<<20)
	require.True(t, putForTest(t, source, "linked-id", payload))
	rootDir := t.TempDir()
	cache := openTestCache(t, rootDir, 1<<20)
	path := cache.store.pathFor("linked-id")
	require.NoError(t, os.MkdirAll(filepath.Dir(path), 0o700))
	require.NoError(t, os.Symlink(source.store.pathFor("linked-id"), path))

	cached, err := cache.Put("linked-id", payload)
	require.ErrorIs(t, err, ErrContentMismatch)
	require.False(t, cached)
	fileInfo, err := os.Lstat(path)
	require.NoError(t, err)
	require.Equal(t, os.ModeSymlink, fileInfo.Mode().Type())
	require.Empty(t, regularFiles(t, filepath.Join(rootDir, "tmp")))
}

func TestCacheCountsKeptFileAgainstMaxBytes(t *testing.T) {
	// The second cache holds one file. If the kept file cost nothing, it would admit
	// the next blob without evicting, and the directory would hold two files.
	payload := make([]byte, 64)
	maxBytes := int64(fixedHeaderSize + len("kept-a") + len(payload))
	rootDir := t.TempDir()
	first := openTestCache(t, rootDir, 1<<20)
	second := openTestCache(t, rootDir, maxBytes)

	require.True(t, putForTest(t, first, "kept-a", payload))
	require.True(t, putForTest(t, second, "kept-a", payload))
	putForTest(t, second, "kept-b", payload)
	require.LessOrEqual(t, cacheOwnedBytes(t, rootDir), maxBytes)
}

func TestCacheDeleteAllIsReusable(t *testing.T) {
	cache, rootDir := newTestCache(t, 1<<20)
	require.True(t, putForTest(t, cache, "first", []byte("one")))
	require.True(t, putForTest(t, cache, "second", []byte("two")))

	require.NoError(t, os.WriteFile(filepath.Join(rootDir, "tmp", "orphan.tmp"), []byte("partial"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(rootDir, "blobs", "corrupt.blob"), []byte("bad"), 0o600))

	require.NoError(t, cache.DeleteAll())
	require.Zero(t, cacheOwnedBytes(t, rootDir))
	_, found, err := cache.Get("first")
	require.NoError(t, err)
	require.False(t, found)

	require.True(t, putForTest(t, cache, "after-purge", []byte("fresh")))
	payload, found, err := cache.Get("after-purge")
	require.NoError(t, err)
	require.True(t, found)
	require.Equal(t, []byte("fresh"), payload)
}

func TestCacheEnforcesLogicalByteBudget(t *testing.T) {
	const maxBytes int64 = 256
	cache, rootDir := newTestCache(t, maxBytes)

	admitted := 0
	for index := 0; index < 40; index++ {
		blobID := "blob-" + strings.Repeat("x", index%7) + string(rune('A'+index))
		cached, err := cache.Put(blobID, make([]byte, 48))
		require.NoError(t, err)
		if cached {
			admitted++
		}
		require.LessOrEqual(t, cacheOwnedBytes(t, rootDir), maxBytes)
		require.Empty(t, regularFiles(t, filepath.Join(rootDir, "tmp")))
	}
	require.Positive(t, admitted)
}

func TestCacheAdmitsBlobThatEvictsEveryResident(t *testing.T) {
	// Ristretto refills its eviction sample without excluding keys it already
	// holds, so one admission that needs many victims can report a victim twice.
	// Each Put reads the policy twice. 24 Puts stay below the 64 reads
	// (defaultBufferItems) that fill a Ristretto read buffer, so no read reaches
	// the admission policy: every blob keeps the same frequency, and the large
	// blob is always admitted rather than rejected.
	smallPayload := make([]byte, 1000)
	smallBlobIDs := make([]string, 24)
	var maxBytes int64
	for index := range smallBlobIDs {
		smallBlobIDs[index] = "small-" + strconv.Itoa(index)
		maxBytes += fixedHeaderSize + int64(len(smallBlobIDs[index])+len(smallPayload))
	}
	largeBlobID := "large"
	largePayload := make([]byte, maxBytes-fixedHeaderSize-int64(len(largeBlobID)))

	for range 8 {
		cache, rootDir := newTestCache(t, maxBytes)
		for _, blobID := range smallBlobIDs {
			require.True(t, putForTest(t, cache, blobID, smallPayload))
		}

		require.True(t, putForTest(t, cache, largeBlobID, largePayload))
		for _, blobID := range smallBlobIDs {
			_, found, err := cache.Get(blobID)
			require.NoError(t, err)
			require.False(t, found)
		}
		payload, found, err := cache.Get(largeBlobID)
		require.NoError(t, err)
		require.True(t, found)
		require.Equal(t, largePayload, payload)
		require.Equal(t, maxBytes, cacheOwnedBytes(t, rootDir))
	}
}

func TestCacheValidatesInputsAndClosedState(t *testing.T) {
	require.Panics(t, func() {
		cache, err := New(nil)
		require.Nil(t, cache)
		require.NoError(t, err)
	})

	_, err := New(&Config{Dir: t.TempDir(), MaxBytes: 0})
	require.ErrorIs(t, err, ErrInvalidConfig)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	configuredCache, err := New(&Config{
		Dir:      t.TempDir(),
		MaxBytes: 1 << 20,
		Logger:   logger,
	})
	require.NoError(t, err)
	require.Same(t, logger, configuredCache.Logger())
	require.NoError(t, configuredCache.Close())

	cache, rootDir := newTestCache(t, 1<<20)
	require.NotEmpty(t, rootDir)
	_, err = cache.Put("", nil)
	require.ErrorIs(t, err, ErrInvalidBlob)

	require.NoError(t, cache.Close())
	require.NoError(t, cache.Close())
	_, _, err = cache.Get("id")
	require.ErrorIs(t, err, ErrClosed)
	_, err = cache.Put("id", nil)
	require.ErrorIs(t, err, ErrClosed)
	require.ErrorIs(t, cache.Delete("id"), ErrClosed)
	require.ErrorIs(t, cache.DeleteAll(), ErrClosed)
}

func TestCacheUsesSafeHashedPaths(t *testing.T) {
	cache, rootDir := newTestCache(t, 1<<20)
	blobID := "../../../../outside/雪"
	require.True(t, putForTest(t, cache, blobID, []byte("safe")))

	entry, found := cache.policy.Get(blobID)
	require.True(t, found)
	relativePath, err := filepath.Rel(rootDir, entry.path)
	require.NoError(t, err)
	require.False(t, strings.HasPrefix(relativePath, ".."))
	require.Regexp(t, `^blobs[/\\][0-9a-f]{2}[/\\][0-9a-f]{2}[/\\][0-9a-f]{64}\.blob$`, relativePath)

	fileInfo, err := os.Stat(entry.path)
	require.NoError(t, err)
	require.Zero(t, fileInfo.Mode().Perm()&0o077)
}

func newTestCache(t *testing.T, maxBytes int64) (*Cache, string) {
	t.Helper()

	rootDir := t.TempDir()
	return openTestCache(t, rootDir, maxBytes), rootDir
}

func openTestCache(t *testing.T, rootDir string, maxBytes int64) *Cache {
	t.Helper()

	cache, err := New(&Config{
		Dir:               rootDir,
		MaxBytes:          maxBytes,
		FrequencyCounters: 10_000,
	})
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, cache.Close())
	})
	return cache
}

func putForTest(t *testing.T, cache *Cache, blobID string, payload []byte) bool {
	t.Helper()

	cached, err := cache.Put(blobID, payload)
	require.NoError(t, err)
	return cached
}

func cacheOwnedBytes(t *testing.T, rootDir string) int64 {
	t.Helper()

	var total int64
	for _, subdirectory := range []string{"tmp", "blobs"} {
		for _, path := range regularFiles(t, filepath.Join(rootDir, subdirectory)) {
			fileInfo, err := os.Stat(path)
			require.NoError(t, err)
			total += fileInfo.Size()
		}
	}
	return total
}

func regularFiles(t *testing.T, rootDir string) []string {
	t.Helper()

	collector := &regularFileCollector{}
	err := filepath.WalkDir(rootDir, collector.visit)
	require.NoError(t, err)
	return collector.paths
}

type regularFileCollector struct {
	paths []string
}

func (collector *regularFileCollector) visit(
	path string,
	entry os.DirEntry,
	walkErr error,
) error {
	if errors.Is(walkErr, os.ErrNotExist) {
		return nil
	}
	if walkErr != nil {
		return walkErr
	}
	if entry.Type().IsRegular() {
		collector.paths = append(collector.paths, path)
	}
	return nil
}
