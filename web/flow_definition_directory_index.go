// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// flowDefinitionDirectoryIndex keeps each directory file's validated definition while its size and
// modification time hold, so per-type reads do not parse every file again.
type flowDefinitionDirectoryIndex struct {
	mutex sync.Mutex
	// files holds only the files the last walk found, keyed by their path relative to the directory.
	files map[string]indexedFlowDefinitionFile
	// parsedFiles counts the files read and validated, for tests.
	parsedFiles int
}

type indexedFlowDefinitionFile struct {
	size       int64
	modTime    time.Time
	definition flowDefinition
}

func newFlowDefinitionDirectoryIndex() *flowDefinitionDirectoryIndex {
	return &flowDefinitionDirectoryIndex{files: make(map[string]indexedFlowDefinitionFile)}
}

// flowDefinitionDirectoryIndexes shares one index per absolute directory across an embedded site's requests.
type flowDefinitionDirectoryIndexes struct {
	mutex       sync.Mutex
	byDirectory map[string]*flowDefinitionDirectoryIndex
}

func newFlowDefinitionDirectoryIndexes() *flowDefinitionDirectoryIndexes {
	return &flowDefinitionDirectoryIndexes{byDirectory: make(map[string]*flowDefinitionDirectoryIndex)}
}

// indexFor returns the shared index of an absolute, cleaned directory; nil indexes return a new one.
func (indexes *flowDefinitionDirectoryIndexes) indexFor(directory string) *flowDefinitionDirectoryIndex {
	if indexes == nil {
		return newFlowDefinitionDirectoryIndex()
	}
	indexes.mutex.Lock()
	defer indexes.mutex.Unlock()
	index, ok := indexes.byDirectory[directory]
	if !ok {
		index = newFlowDefinitionDirectoryIndex()
		indexes.byDirectory[directory] = index
	}
	return index
}

// readDefinitions stats every file on each call and parses only new or changed ones.
// It returns the definitions sorted by path, with repeated Flow types marked, as a fresh read would.
func (index *flowDefinitionDirectoryIndex) readDefinitions(directory string) ([]flowDefinition, error) {
	info, err := os.Stat(directory)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("Flow rendering path is not a directory: %s", directory)
	}
	// One walk at a time, so concurrent per-type reads of a changed directory parse each file once.
	index.mutex.Lock()
	defer index.mutex.Unlock()
	found := make(map[string]indexedFlowDefinitionFile, len(index.files))
	err = filepath.WalkDir(directory, func(filePath string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(entry.Name()), ".json") {
			return nil
		}
		relativePath, relativeErr := filepath.Rel(directory, filePath)
		if relativeErr != nil {
			return relativeErr
		}
		relativePath = filepath.ToSlash(relativePath)
		fileInfo, infoErr := entry.Info()
		if infoErr != nil {
			return infoErr
		}
		if known, ok := index.files[relativePath]; ok && known.size == fileInfo.Size() && known.modTime.Equal(fileInfo.ModTime()) {
			found[relativePath] = known
			return nil
		}
		document, readErr := readDirectoryDefinitionFile(filePath, relativePath, fileInfo.Size())
		if readErr != nil {
			return readErr
		}
		index.parsedFiles++
		found[relativePath] = indexedFlowDefinitionFile{
			size: fileInfo.Size(), modTime: fileInfo.ModTime(), definition: buildFlowDefinition(document),
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	index.files = found
	definitions := make([]flowDefinition, 0, len(found))
	for _, file := range found {
		definitions = append(definitions, file.definition)
	}
	sort.Slice(definitions, func(left int, right int) bool { return definitions[left].File < definitions[right].File })
	markRepeatedV2FlowTypes(definitions)
	return definitions, nil
}

func (index *flowDefinitionDirectoryIndex) parsedFileCount() int {
	index.mutex.Lock()
	defer index.mutex.Unlock()
	return index.parsedFiles
}

// readDirectoryDefinitionFile reads one file; a file too large to read is kept as an invalid document.
func readDirectoryDefinitionFile(filePath string, relativePath string, size int64) (flowDefinitionDocument, error) {
	document := flowDefinitionDocument{origin: flowDefinitionOriginDirectory, path: relativePath}
	if size > maxFlowDefinitionBytes {
		document.readErr = fmt.Errorf("Flow Definition Graph is too large: it exceeds %d bytes: %s", maxFlowDefinitionBytes, relativePath)
		document.claimsNoFlowType = true
		return document, nil
	}
	data, err := os.ReadFile(filePath)
	if err != nil {
		return flowDefinitionDocument{}, err
	}
	document.data = data
	return document, nil
}
