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
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultFlowDefinitionCacheMaxBytes is the default size cap of the Flow definition disk cache, 64 MiB.
const DefaultFlowDefinitionCacheMaxBytes int64 = 64 << 20

const (
	// flowDefinitionCacheSubdirectory is the only directory the cache writes in, inside the configured one.
	flowDefinitionCacheSubdirectory = "flow-definitions-v1"
	flowDefinitionCacheFileSuffix   = ".fdc"
	flowDefinitionCacheTempPrefix   = ".tmp-"
	flowDefinitionCacheMagic        = "DEX-WEB-FLOW-DEFINITION-CACHE-1\n"
	// flowDefinitionCacheMaxHeaderBytes bounds the header; Flow types and revisions are far shorter.
	flowDefinitionCacheMaxHeaderBytes = 64 << 10
	// flowDefinitionCacheTempMaxAge keeps startup cleanup away from another process's write in progress.
	flowDefinitionCacheTempMaxAge = 10 * time.Minute
)

// errFlowDefinitionCacheEntryReplaced marks an entry replaced while it was opened; it is a miss, not a bad file.
var errFlowDefinitionCacheEntryReplaced = errors.New("cache entry changed while it was opened")

var (
	flowDefinitionCacheEntryName = regexp.MustCompile(`^[0-9a-f]{64}\.fdc$`)
	// os.CreateTemp replaces "*" with decimal digits.
	flowDefinitionCacheTempName = regexp.MustCompile(`^\.tmp-(probe-)?[0-9]+$`)
)

// ValidateFlowDefinitionCacheMaxBytes checks a configured Flow definition cache size cap; 0 is valid.
func ValidateFlowDefinitionCacheMaxBytes(maxBytes int64) error {
	if maxBytes < 0 {
		return fmt.Errorf("flow-definition-cache-max-bytes must not be negative: %d", maxBytes)
	}
	return nil
}

// DefaultFlowDefinitionCacheDirectory returns the directory under os.TempDir that an empty cache directory means.
func DefaultFlowDefinitionCacheDirectory() string {
	name := "dex-web-flow-definition-cache"
	if uid := os.Getuid(); uid >= 0 {
		name += "-" + strconv.Itoa(uid)
	}
	return filepath.Join(os.TempDir(), name)
}

// flowDefinitionDiskCache keeps uploaded definitions on disk; renamed writes and checked reads let processes share it.
type flowDefinitionDiskCache struct {
	// directory is the cache's own versioned subdirectory.
	directory string
	maxBytes  int64
	logger    *slog.Logger

	// mu serializes every operation of this process, including its file reads and writes.
	mu sync.Mutex
	// estimatedBytes counts the last scan plus this process's writes; exceeding maxBytes triggers a rescan.
	estimatedBytes int64
	// hasWarnedWriteFailure limits failed writes after startup to one warning.
	hasWarnedWriteFailure bool
	// listings lets concurrent by-type requests of one Dex Server identity share one listing.
	listings flowDefinitionListingGroup
}

// flowDefinitionDiskCaches gives every Server and EmbeddedSite of a process one cache per directory,
// so they share its lock and byte count.
var flowDefinitionDiskCaches = struct {
	mu          sync.Mutex
	byDirectory map[string]*flowDefinitionDiskCache
}{byDirectory: make(map[string]*flowDefinitionDiskCache)}

type flowDefinitionCacheFile struct {
	name    string
	size    int64
	modTime time.Time
}

// flowDefinitionCacheKey names one stored document of one Flow type on one Dex Server.
type flowDefinitionCacheKey struct {
	serverIdentity string
	flowType       string
	revision       string
}

// flowDefinitionCacheHeader precedes the document content in a cache file.
type flowDefinitionCacheHeader struct {
	ServerIdentitySHA256 string     `json:"serverIdentitySHA256"`
	FlowType             string     `json:"flowType"`
	Revision             string     `json:"revision"`
	GeneratedAt          *time.Time `json:"generatedAt,omitempty"`
	UploadedAt           *time.Time `json:"uploadedAt,omitempty"`
	ContentLength        int        `json:"contentLength"`
	ContentSHA256        string     `json:"contentSHA256"`
}

// openFlowDefinitionDiskCache returns this process's cache of directory, preparing it on first use.
// Preparing removes stale temp files and trims the cache to maxBytes. A later call for the same absolute
// directory returns the same cache and keeps its first maxBytes.
//
// It returns nil when maxBytes is 0. It also returns nil, after logging one warning, when the directory
// cannot be created, listed, or written, or is not safe to use.
func openFlowDefinitionDiskCache(directory string, maxBytes int64, logger *slog.Logger) *flowDefinitionDiskCache {
	if maxBytes <= 0 {
		return nil
	}
	if strings.TrimSpace(directory) == "" {
		directory = DefaultFlowDefinitionCacheDirectory()
	}
	absoluteDirectory, err := filepath.Abs(directory)
	if err != nil {
		logger.Warn("Flow definition disk cache is off; Dex Web reads every uploaded definition from the Dex Server",
			"directory", directory, "error", err)
		return nil
	}
	flowDefinitionDiskCaches.mu.Lock()
	defer flowDefinitionDiskCaches.mu.Unlock()
	if cache, isOpen := flowDefinitionDiskCaches.byDirectory[absoluteDirectory]; isOpen {
		if cache.maxBytes != maxBytes {
			logger.Debug("Flow definition disk cache is already open with another size cap; keeping it",
				"directory", absoluteDirectory, "maxBytes", cache.maxBytes)
		}
		return cache
	}
	cache := openUnsharedFlowDefinitionDiskCache(absoluteDirectory, maxBytes, logger)
	if cache != nil {
		flowDefinitionDiskCaches.byDirectory[absoluteDirectory] = cache
	}
	return cache
}

// openUnsharedFlowDefinitionDiskCache opens a cache that no other caller in this process shares,
// as a separate process would.
func openUnsharedFlowDefinitionDiskCache(directory string, maxBytes int64, logger *slog.Logger) *flowDefinitionDiskCache {
	cache, err := prepareFlowDefinitionDiskCache(directory, maxBytes, logger)
	if err != nil {
		logger.Warn("Flow definition disk cache is off; Dex Web reads every uploaded definition from the Dex Server",
			"directory", directory, "error", err)
		return nil
	}
	return cache
}

func prepareFlowDefinitionDiskCache(directory string, maxBytes int64, logger *slog.Logger) (*flowDefinitionDiskCache, error) {
	absoluteDirectory, err := filepath.Abs(directory)
	if err != nil {
		return nil, err
	}
	cacheDirectory := filepath.Join(absoluteDirectory, flowDefinitionCacheSubdirectory)
	for _, path := range []string{absoluteDirectory, cacheDirectory} {
		if err := os.MkdirAll(path, 0o700); err != nil {
			return nil, fmt.Errorf("create cache directory: %w", err)
		}
		if err := checkFlowDefinitionCacheDirectoryOwnership(path); err != nil {
			return nil, err
		}
	}
	if err := probeFlowDefinitionCacheWrite(cacheDirectory); err != nil {
		return nil, err
	}
	cache := &flowDefinitionDiskCache{directory: cacheDirectory, maxBytes: maxBytes, logger: logger}
	if err := cache.removeStaleTempFiles(); err != nil {
		return nil, fmt.Errorf("list cache directory: %w", err)
	}
	files, err := cache.scanEntries()
	if err != nil {
		return nil, fmt.Errorf("list cache directory: %w", err)
	}
	for _, file := range files {
		cache.estimatedBytes += file.size
	}
	cache.mu.Lock()
	defer cache.mu.Unlock()
	cache.evictLocked()
	return cache, nil
}

func probeFlowDefinitionCacheWrite(directory string) error {
	probe, err := os.CreateTemp(directory, flowDefinitionCacheTempPrefix+"probe-*")
	if err != nil {
		return fmt.Errorf("write in cache directory: %w", err)
	}
	probeName := probe.Name()
	closeErr := probe.Close()
	removeErr := os.Remove(probeName)
	if closeErr != nil || removeErr != nil {
		return fmt.Errorf("write in cache directory: %w", errors.Join(closeErr, removeErr))
	}
	return nil
}

func (c *flowDefinitionDiskCache) removeStaleTempFiles() error {
	directoryEntries, err := os.ReadDir(c.directory)
	if err != nil {
		return err
	}
	now := time.Now()
	for _, directoryEntry := range directoryEntries {
		if !directoryEntry.Type().IsRegular() || !flowDefinitionCacheTempName.MatchString(directoryEntry.Name()) {
			continue
		}
		info, infoErr := directoryEntry.Info()
		if infoErr == nil && now.Sub(info.ModTime()) > flowDefinitionCacheTempMaxAge {
			c.removeFile(directoryEntry.Name())
		}
	}
	return nil
}

// scanEntries returns the regular files whose names match the cache entry pattern; it touches nothing else.
func (c *flowDefinitionDiskCache) scanEntries() ([]flowDefinitionCacheFile, error) {
	directoryEntries, err := os.ReadDir(c.directory)
	if err != nil {
		return nil, err
	}
	files := make([]flowDefinitionCacheFile, 0, len(directoryEntries))
	for _, directoryEntry := range directoryEntries {
		if !directoryEntry.Type().IsRegular() || !flowDefinitionCacheEntryName.MatchString(directoryEntry.Name()) {
			continue
		}
		info, infoErr := directoryEntry.Info()
		if infoErr != nil {
			continue
		}
		files = append(files, flowDefinitionCacheFile{name: directoryEntry.Name(), size: info.Size(), modTime: info.ModTime()})
	}
	return files, nil
}

// read returns the cached document of key and true, or false on a miss; it removes an invalid file.
func (c *flowDefinitionDiskCache) read(key flowDefinitionCacheKey) (flowDefinitionDocument, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	fileName := key.fileName()
	filePath := filepath.Join(c.directory, fileName)
	data, size, err := readFlowDefinitionCacheFile(filePath)
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, errFlowDefinitionCacheEntryReplaced) {
		return flowDefinitionDocument{}, false
	}
	var document flowDefinitionDocument
	if err == nil {
		document, err = decodeFlowDefinitionCacheFile(data, key)
	}
	if err != nil {
		c.logger.Debug("Flow definition cache file is invalid; removing it", "flowType", key.flowType, "file", fileName, "error", err)
		if c.removeFile(fileName) {
			c.estimatedBytes = max(0, c.estimatedBytes-size)
		}
		return flowDefinitionDocument{}, false
	}
	now := time.Now()
	// A newer modification time keeps this file from eviction in every process that shares the directory.
	// Setting it by path can reach a file swapped in after the read; that changes only its eviction order.
	_ = os.Chtimes(filePath, now, now)
	return document, true
}

// write stores document under key through a temp file and rename, then evicts when over the cap.
func (c *flowDefinitionDiskCache) write(key flowDefinitionCacheKey, document flowDefinitionDocument) {
	data, err := encodeFlowDefinitionCacheFile(key, document)
	if err != nil || int64(len(data)) > c.maxBytes {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	fileName := key.fileName()
	previousSize := int64(0)
	if info, statErr := os.Lstat(filepath.Join(c.directory, fileName)); statErr == nil && info.Mode().IsRegular() {
		previousSize = info.Size()
	}
	if err := c.writeFile(fileName, data); err != nil {
		if !c.hasWarnedWriteFailure {
			c.hasWarnedWriteFailure = true
			c.logger.Warn("Flow definition disk cache cannot write; later failures are logged at debug level",
				"directory", c.directory, "error", err)
		} else {
			c.logger.Debug("Flow definition disk cache cannot write", "directory", c.directory, "error", err)
		}
		return
	}
	c.estimatedBytes += int64(len(data)) - previousSize
	c.evictLocked()
}

func (c *flowDefinitionDiskCache) writeFile(fileName string, data []byte) error {
	temp, err := os.CreateTemp(c.directory, flowDefinitionCacheTempPrefix+"*")
	if err != nil {
		return err
	}
	tempName := temp.Name()
	_, writeErr := temp.Write(data)
	closeErr := temp.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	if err := os.Rename(tempName, filepath.Join(c.directory, fileName)); err != nil {
		_ = os.Remove(tempName)
		return err
	}
	return nil
}

// evictLocked rescans the directory when over the cap, so other processes' files and reads count too.
// It then removes files with the oldest modification time until the cache fits maxBytes.
func (c *flowDefinitionDiskCache) evictLocked() {
	if c.estimatedBytes <= c.maxBytes {
		return
	}
	files, err := c.scanEntries()
	if err != nil {
		c.logger.Debug("Flow definition disk cache cannot list its directory", "directory", c.directory, "error", err)
		return
	}
	sort.Slice(files, func(left int, right int) bool {
		if !files[left].modTime.Equal(files[right].modTime) {
			return files[left].modTime.Before(files[right].modTime)
		}
		return files[left].name < files[right].name
	})
	total := int64(0)
	for _, file := range files {
		total += file.size
	}
	for _, file := range files {
		if total <= c.maxBytes {
			break
		}
		if c.removeFile(file.name) {
			total -= file.size
		}
	}
	c.estimatedBytes = total
}

// removeFile reports whether the file is gone, removed now or already absent.
func (c *flowDefinitionDiskCache) removeFile(fileName string) bool {
	err := os.Remove(filepath.Join(c.directory, fileName))
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return true
	}
	c.logger.Debug("Flow definition disk cache cannot remove a file", "file", fileName, "error", err)
	return false
}

// flowDefinitionListingGroup shares one in-flight listing per Dex Server identity; it keeps no finished result.
type flowDefinitionListingGroup struct {
	mu       sync.Mutex
	inFlight map[string]*flowDefinitionListingCall
}

type flowDefinitionListingCall struct {
	done             chan struct{}
	listed           []listedFlowDefinition
	err              error
	isRunnerCanceled bool
	// waiters counts the callers that joined this listing, guarded by the group's mu.
	waiters int
}

// list returns the result of a listing that started no earlier than this call or was in flight when it began.
func (g *flowDefinitionListingGroup) list(
	ctx context.Context, serverIdentity string, list func(context.Context) ([]listedFlowDefinition, error),
) ([]listedFlowDefinition, error) {
	for {
		g.mu.Lock()
		call, isShared := g.inFlight[serverIdentity]
		if !isShared {
			call = &flowDefinitionListingCall{done: make(chan struct{})}
			if g.inFlight == nil {
				g.inFlight = make(map[string]*flowDefinitionListingCall)
			}
			g.inFlight[serverIdentity] = call
		} else {
			call.waiters++
		}
		g.mu.Unlock()
		if !isShared {
			g.runListing(ctx, serverIdentity, call, list)
			return call.listed, call.err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-call.done:
		}
		// When the caller that ran the listing was canceled, this caller lists for itself.
		if !call.isRunnerCanceled || ctx.Err() != nil {
			return call.listed, call.err
		}
	}
}

func (g *flowDefinitionListingGroup) runListing(
	ctx context.Context, serverIdentity string, call *flowDefinitionListingCall,
	list func(context.Context) ([]listedFlowDefinition, error),
) {
	defer func() {
		call.isRunnerCanceled = call.isRunnerCanceled || ctx.Err() != nil
		g.mu.Lock()
		delete(g.inFlight, serverIdentity)
		g.mu.Unlock()
		close(call.done)
	}()
	// A panic in list leaves this error for the callers that wait.
	call.err = errors.New("list uploaded Flow definitions: the listing stopped")
	call.listed, call.err = list(ctx)
}

// fileName hashes every key part, length-framed, so no Flow type or revision reaches the file system.
func (key flowDefinitionCacheKey) fileName() string {
	hash := sha256.New()
	var length [8]byte
	for _, part := range []string{"dex-web-flow-definition-cache-v1", key.serverIdentity, key.flowType, key.revision} {
		binary.BigEndian.PutUint64(length[:], uint64(len(part)))
		_, _ = hash.Write(length[:])
		_, _ = hash.Write([]byte(part))
	}
	return hex.EncodeToString(hash.Sum(nil)) + flowDefinitionCacheFileSuffix
}

// readFlowDefinitionCacheFile returns the bytes and size of a regular file, without following a symbolic link.
func readFlowDefinitionCacheFile(filePath string) ([]byte, int64, error) {
	info, err := os.Lstat(filePath)
	if err != nil {
		return nil, 0, err
	}
	if !info.Mode().IsRegular() {
		return nil, 0, errors.New("cache entry is not a regular file")
	}
	maxFileBytes := int64(len(flowDefinitionCacheMagic) + flowDefinitionCacheMaxHeaderBytes + maxFlowDefinitionBytes)
	if info.Size() > maxFileBytes {
		return nil, info.Size(), fmt.Errorf("cache file exceeds %d bytes", maxFileBytes)
	}
	file, err := openFlowDefinitionCacheEntry(filePath)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, info.Size(), err
	}
	if err != nil {
		// Lstat saw a regular file, so a failed no-follow open means another file took its place.
		return nil, info.Size(), fmt.Errorf("%w: %w", errFlowDefinitionCacheEntryReplaced, err)
	}
	defer file.Close()
	return readOpenedFlowDefinitionCacheFile(info, file, maxFileBytes)
}

// readOpenedFlowDefinitionCacheFile reads file only when it is still the regular file that seen describes.
func readOpenedFlowDefinitionCacheFile(seen fs.FileInfo, file *os.File, maxFileBytes int64) ([]byte, int64, error) {
	openedInfo, err := file.Stat()
	if err != nil {
		return nil, seen.Size(), err
	}
	if !openedInfo.Mode().IsRegular() || !os.SameFile(seen, openedInfo) {
		return nil, seen.Size(), errFlowDefinitionCacheEntryReplaced
	}
	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil {
		return nil, seen.Size(), err
	}
	if int64(len(data)) > maxFileBytes {
		return nil, int64(len(data)), fmt.Errorf("cache file exceeds %d bytes", maxFileBytes)
	}
	return data, int64(len(data)), nil
}

func encodeFlowDefinitionCacheFile(key flowDefinitionCacheKey, document flowDefinitionDocument) ([]byte, error) {
	if document.readErr != nil || document.data == nil || len(document.data) > maxFlowDefinitionBytes {
		return nil, errors.New("document is not cacheable")
	}
	header, err := json.Marshal(flowDefinitionCacheHeader{
		ServerIdentitySHA256: sha256Hex([]byte(key.serverIdentity)),
		FlowType:             key.flowType,
		Revision:             key.revision,
		GeneratedAt:          document.generatedAt,
		UploadedAt:           document.uploadedAt,
		ContentLength:        len(document.data),
		ContentSHA256:        sha256Hex(document.data),
	})
	if err != nil {
		return nil, err
	}
	if len(header) > flowDefinitionCacheMaxHeaderBytes {
		return nil, errors.New("cache header is too large")
	}
	encoded := make([]byte, 0, len(flowDefinitionCacheMagic)+len(header)+1+len(document.data))
	encoded = append(encoded, flowDefinitionCacheMagic...)
	encoded = append(encoded, header...)
	encoded = append(encoded, '\n')
	return append(encoded, document.data...), nil
}

// decodeFlowDefinitionCacheFile checks the key, length, and digest of a cache file before trusting its content.
func decodeFlowDefinitionCacheFile(data []byte, key flowDefinitionCacheKey) (flowDefinitionDocument, error) {
	rest, hasMagic := bytes.CutPrefix(data, []byte(flowDefinitionCacheMagic))
	if !hasMagic {
		return flowDefinitionDocument{}, errors.New("unknown cache file format")
	}
	headerBytes, content, hasHeader := bytes.Cut(rest, []byte{'\n'})
	if !hasHeader || len(headerBytes) > flowDefinitionCacheMaxHeaderBytes {
		return flowDefinitionDocument{}, errors.New("cache file header is missing or too large")
	}
	var header flowDefinitionCacheHeader
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return flowDefinitionDocument{}, fmt.Errorf("decode cache file header: %w", err)
	}
	if header.ServerIdentitySHA256 != sha256Hex([]byte(key.serverIdentity)) || header.FlowType != key.flowType ||
		header.Revision != key.revision {
		return flowDefinitionDocument{}, errors.New("cache file belongs to another key")
	}
	if header.ContentLength != len(content) || header.ContentSHA256 != sha256Hex(content) {
		return flowDefinitionDocument{}, errors.New("cache file content is truncated or changed")
	}
	return flowDefinitionDocument{
		origin: flowDefinitionOriginUploaded, flowType: key.flowType, data: content,
		generatedAt: header.GeneratedAt, uploadedAt: header.UploadedAt, storageRevision: key.revision,
	}, nil
}

// flowDefinitionServerCache is the disk cache as one Dex Server identity sees it; a nil value caches nothing.
type flowDefinitionServerCache struct {
	disk           *flowDefinitionDiskCache
	serverIdentity string
}

// newFlowDefinitionServerCache returns nil when disk is nil or serverIdentity is empty.
func newFlowDefinitionServerCache(disk *flowDefinitionDiskCache, serverIdentity string) *flowDefinitionServerCache {
	if disk == nil || serverIdentity == "" {
		return nil
	}
	return &flowDefinitionServerCache{disk: disk, serverIdentity: serverIdentity}
}

func (c *flowDefinitionServerCache) read(flowType string, revision string) (flowDefinitionDocument, bool) {
	if c == nil || revision == "" {
		return flowDefinitionDocument{}, false
	}
	return c.disk.read(flowDefinitionCacheKey{serverIdentity: c.serverIdentity, flowType: flowType, revision: revision})
}

// store keeps a document that GetFlowDefinitions returned, under the revision that call returned.
func (c *flowDefinitionServerCache) store(document flowDefinitionDocument) {
	if c == nil || document.storageRevision == "" || document.readErr != nil {
		return
	}
	c.disk.write(flowDefinitionCacheKey{
		serverIdentity: c.serverIdentity, flowType: document.flowType, revision: document.storageRevision,
	}, document)
}

// listShared runs list, or waits for the run that another caller for this identity already started.
func (c *flowDefinitionServerCache) listShared(
	ctx context.Context, list func(context.Context) ([]listedFlowDefinition, error),
) ([]listedFlowDefinition, error) {
	return c.disk.listings.list(ctx, c.serverIdentity, list)
}

func (c *flowDefinitionServerCache) logMiss(flowType string, revision string) {
	if c != nil && revision != "" {
		c.disk.logger.Debug("Flow definition cache miss", "flowType", flowType, "revision", revision)
	}
}
