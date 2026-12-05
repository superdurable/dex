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
	"container/list"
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
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DefaultFlowDefinitionCacheMaxBytes is the default size cap of the Flow definition disk cache, 64 MiB.
const DefaultFlowDefinitionCacheMaxBytes int64 = 64 << 20

const (
	flowDefinitionCacheFileSuffix = ".fdc"
	flowDefinitionCacheTempPrefix = ".tmp-"
	flowDefinitionCacheMagic      = "DEX-WEB-FLOW-DEFINITION-CACHE-1\n"
	// flowDefinitionCacheMaxHeaderBytes bounds the header; Flow types and revisions are far shorter.
	flowDefinitionCacheMaxHeaderBytes = 64 << 10
	// flowDefinitionCacheTempMaxAge keeps startup cleanup away from another process's write in progress.
	flowDefinitionCacheTempMaxAge = 10 * time.Minute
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

// flowDefinitionDiskCache keeps uploaded Flow definition documents on disk, keyed by their storage revision.
// Many Dex Web processes may share one directory: every write is a rename, and every read checks the digest.
type flowDefinitionDiskCache struct {
	directory string
	maxBytes  int64
	logger    *slog.Logger

	mu sync.Mutex
	// recency holds *flowDefinitionCacheEntry values, most recently used first.
	recency    *list.List
	entries    map[string]*list.Element
	totalBytes int64
	// hasWarnedWriteFailure limits failed writes after startup to one warning.
	hasWarnedWriteFailure bool
}

type flowDefinitionCacheEntry struct {
	fileName string
	size     int64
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

// openFlowDefinitionDiskCache prepares directory, removes stale temp files, and trims the cache to maxBytes.
//
// It returns nil when maxBytes is 0. It also returns nil after logging one warning when the directory cannot
// be created, is not safe to use, or cannot be written; Dex Web then reads every definition from the server.
func openFlowDefinitionDiskCache(directory string, maxBytes int64, logger *slog.Logger) *flowDefinitionDiskCache {
	if maxBytes <= 0 {
		return nil
	}
	if strings.TrimSpace(directory) == "" {
		directory = DefaultFlowDefinitionCacheDirectory()
	}
	absoluteDirectory, err := filepath.Abs(directory)
	if err == nil {
		err = prepareFlowDefinitionCacheDirectory(absoluteDirectory)
	}
	if err != nil {
		logger.Warn("Flow definition disk cache is off; Dex Web reads every uploaded definition from the Dex Server",
			"directory", directory, "error", err)
		return nil
	}
	cache := &flowDefinitionDiskCache{
		directory: absoluteDirectory, maxBytes: maxBytes, logger: logger,
		recency: list.New(), entries: make(map[string]*list.Element),
	}
	cache.loadExistingEntries()
	return cache
}

// prepareFlowDefinitionCacheDirectory creates the directory and proves this process can write in it.
func prepareFlowDefinitionCacheDirectory(directory string) error {
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("create cache directory: %w", err)
	}
	if err := checkFlowDefinitionCacheDirectoryOwnership(directory); err != nil {
		return err
	}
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

// loadExistingEntries indexes files that earlier processes wrote, oldest modification first, then trims the cache.
func (c *flowDefinitionDiskCache) loadExistingEntries() {
	directoryEntries, err := os.ReadDir(c.directory)
	if err != nil {
		c.logger.Warn("Flow definition disk cache cannot list its directory", "directory", c.directory, "error", err)
		return
	}
	type existingFile struct {
		name    string
		size    int64
		modTime time.Time
	}
	existing := make([]existingFile, 0, len(directoryEntries))
	now := time.Now()
	for _, directoryEntry := range directoryEntries {
		if !directoryEntry.Type().IsRegular() {
			continue
		}
		info, infoErr := directoryEntry.Info()
		if infoErr != nil {
			continue
		}
		name := directoryEntry.Name()
		switch {
		case strings.HasPrefix(name, flowDefinitionCacheTempPrefix):
			if now.Sub(info.ModTime()) > flowDefinitionCacheTempMaxAge {
				c.removeFile(name)
			}
		case strings.HasSuffix(name, flowDefinitionCacheFileSuffix):
			existing = append(existing, existingFile{name: name, size: info.Size(), modTime: info.ModTime()})
		}
	}
	sort.Slice(existing, func(left int, right int) bool { return existing[left].modTime.Before(existing[right].modTime) })
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, file := range existing {
		c.recordUseLocked(file.name, file.size)
	}
	c.evictLocked()
}

// read returns the cached document of key. A missing, unreadable, or invalid file is a miss; an invalid one is removed.
func (c *flowDefinitionDiskCache) read(key flowDefinitionCacheKey) (flowDefinitionDocument, bool) {
	fileName := key.fileName()
	filePath := filepath.Join(c.directory, fileName)
	data, err := readFlowDefinitionCacheFile(filePath)
	if errors.Is(err, fs.ErrNotExist) {
		c.forget(fileName)
		return flowDefinitionDocument{}, false
	}
	var document flowDefinitionDocument
	if err == nil {
		document, err = decodeFlowDefinitionCacheFile(data, key)
	}
	if err != nil {
		c.logger.Debug("Flow definition cache file is invalid; removing it", "flowType", key.flowType, "file", fileName, "error", err)
		c.removeFile(fileName)
		c.forget(fileName)
		return flowDefinitionDocument{}, false
	}
	now := time.Now()
	// A newer modification time keeps this file from eviction in every process that shares the directory.
	_ = os.Chtimes(filePath, now, now)
	c.mu.Lock()
	c.recordUseLocked(fileName, int64(len(data)))
	c.evictLocked()
	c.mu.Unlock()
	return document, true
}

// write stores document under key with a temp file and a rename, then evicts least recently used files.
func (c *flowDefinitionDiskCache) write(key flowDefinitionCacheKey, document flowDefinitionDocument) {
	data, err := encodeFlowDefinitionCacheFile(key, document)
	if err != nil || int64(len(data)) > c.maxBytes {
		return
	}
	fileName := key.fileName()
	if err := c.writeFile(fileName, data); err != nil {
		c.mu.Lock()
		isFirstFailure := !c.hasWarnedWriteFailure
		c.hasWarnedWriteFailure = true
		c.mu.Unlock()
		if isFirstFailure {
			c.logger.Warn("Flow definition disk cache cannot write; later failures are logged at debug level",
				"directory", c.directory, "error", err)
		} else {
			c.logger.Debug("Flow definition disk cache cannot write", "directory", c.directory, "error", err)
		}
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.recordUseLocked(fileName, int64(len(data)))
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

// recordUseLocked marks fileName as the most recently used entry with size bytes.
func (c *flowDefinitionDiskCache) recordUseLocked(fileName string, size int64) {
	if element, exists := c.entries[fileName]; exists {
		entry := element.Value.(*flowDefinitionCacheEntry)
		c.totalBytes += size - entry.size
		entry.size = size
		c.recency.MoveToFront(element)
		return
	}
	c.entries[fileName] = c.recency.PushFront(&flowDefinitionCacheEntry{fileName: fileName, size: size})
	c.totalBytes += size
}

// evictLocked removes least recently used files until the cache fits maxBytes.
func (c *flowDefinitionDiskCache) evictLocked() {
	for c.totalBytes > c.maxBytes {
		oldest := c.recency.Back()
		if oldest == nil {
			return
		}
		entry := oldest.Value.(*flowDefinitionCacheEntry)
		c.removeFile(entry.fileName)
		c.recency.Remove(oldest)
		delete(c.entries, entry.fileName)
		c.totalBytes -= entry.size
	}
}

func (c *flowDefinitionDiskCache) forget(fileName string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if element, exists := c.entries[fileName]; exists {
		c.totalBytes -= element.Value.(*flowDefinitionCacheEntry).size
		c.recency.Remove(element)
		delete(c.entries, fileName)
	}
}

func (c *flowDefinitionDiskCache) removeFile(fileName string) {
	if err := os.Remove(filepath.Join(c.directory, fileName)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		c.logger.Debug("Flow definition disk cache cannot remove a file", "file", fileName, "error", err)
	}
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

func readFlowDefinitionCacheFile(filePath string) ([]byte, error) {
	file, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	maxFileBytes := int64(len(flowDefinitionCacheMagic) + flowDefinitionCacheMaxHeaderBytes + maxFlowDefinitionBytes)
	data, err := io.ReadAll(io.LimitReader(file, maxFileBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxFileBytes {
		return nil, fmt.Errorf("cache file exceeds %d bytes", maxFileBytes)
	}
	return data, nil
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

func (c *flowDefinitionServerCache) logMiss(flowType string, revision string) {
	if c != nil && revision != "" {
		c.disk.logger.Debug("Flow definition cache miss", "flowType", flowType, "revision", revision)
	}
}
