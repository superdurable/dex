// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//go:build !darwin && !linux

package web

import (
	"fmt"
	"os"
)

// checkFlowDefinitionCacheDirectoryOwnership refuses only a symbolic link; other systems keep their own ACLs.
func checkFlowDefinitionCacheDirectoryOwnership(directory string) error {
	info, err := os.Lstat(directory)
	if err != nil {
		return fmt.Errorf("inspect cache directory: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("cache directory is a symbolic link or not a directory: %s", directory)
	}
	return nil
}

// openFlowDefinitionCacheEntry opens an entry; the caller checks that the opened file is the regular file it saw.
func openFlowDefinitionCacheEntry(filePath string) (*os.File, error) {
	return os.Open(filePath)
}
