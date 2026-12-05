// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//go:build !((darwin || linux) && !android && !ios)

package web

import (
	"errors"
	"os"
	"time"
)

var errFlowDefinitionDiskCacheUnsupported = errors.New("the Flow definition disk cache runs only on Linux and macOS")

// checkFlowDefinitionDiskCachePlatform keeps the cache off where entries cannot be opened without following links.
func checkFlowDefinitionDiskCachePlatform() error {
	return errFlowDefinitionDiskCacheUnsupported
}

func checkFlowDefinitionCacheDirectoryOwnership(string) error {
	return errFlowDefinitionDiskCacheUnsupported
}

func openFlowDefinitionCacheEntry(string) (*os.File, error) {
	return nil, errFlowDefinitionDiskCacheUnsupported
}

func touchFlowDefinitionCacheEntry(*os.File, time.Time) error {
	return errFlowDefinitionDiskCacheUnsupported
}
