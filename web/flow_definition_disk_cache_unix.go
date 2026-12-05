// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

//go:build (darwin || linux) && !android && !ios

package web

import (
	"fmt"
	"os"
	"syscall"
	"time"
)

// checkFlowDefinitionCacheDirectoryOwnership refuses a directory that another user could fill with forged files.
func checkFlowDefinitionCacheDirectoryOwnership(directory string) error {
	info, err := os.Lstat(directory)
	if err != nil {
		return fmt.Errorf("inspect cache directory: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("cache directory is a symbolic link or not a directory: %s", directory)
	}
	stat, isUnixStat := info.Sys().(*syscall.Stat_t)
	if !isUnixStat {
		return fmt.Errorf("cannot read the owner of cache directory %s", directory)
	}
	if int(stat.Uid) != os.Geteuid() {
		return fmt.Errorf("cache directory %s belongs to another user", directory)
	}
	if info.Mode().Perm()&0o022 != 0 {
		return fmt.Errorf("other users can write in cache directory %s", directory)
	}
	return nil
}

func checkFlowDefinitionDiskCachePlatform() error {
	return nil
}

// openFlowDefinitionCacheEntry opens an entry without following a symbolic link or blocking on a special file.
func openFlowDefinitionCacheEntry(filePath string) (*os.File, error) {
	return os.OpenFile(filePath, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}

// touchFlowDefinitionCacheEntry sets the access and modification times of the open file, never of a path.
func touchFlowDefinitionCacheEntry(file *os.File, now time.Time) error {
	timeval := syscall.NsecToTimeval(now.UnixNano())
	connection, err := file.SyscallConn()
	if err != nil {
		return err
	}
	var touchErr error
	if err := connection.Control(func(descriptor uintptr) {
		touchErr = syscall.Futimes(int(descriptor), []syscall.Timeval{timeval, timeval})
	}); err != nil {
		return err
	}
	return touchErr
}
