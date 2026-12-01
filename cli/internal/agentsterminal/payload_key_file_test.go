// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package agentsterminal

import (
	"bytes"
	"encoding/base64"
	"log"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

// Reading the key file silently leaves log and slog writing where they did,
// after a successful and a failed read.
func TestReadingTheKeyFileRestoresLogging(t *testing.T) {
	previousLogger, previousWriter, previousFlags := slog.Default(), log.Writer(), log.Flags()
	t.Cleanup(func() {
		slog.SetDefault(previousLogger)
		log.SetOutput(previousWriter)
		log.SetFlags(previousFlags)
	})
	var output bytes.Buffer
	log.SetOutput(&output)
	log.SetFlags(log.Lmsgprefix)
	directory := t.TempDir()
	keyFile := filepath.Join(directory, "payload-keys.json")
	key := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{7}, 32))
	// Mode 0644 makes the SDK warn about a shared key file.
	require.NoError(t, os.WriteFile(keyFile, []byte(`{"current_key_id":"k1","keys":{"k1":"`+key+`"}}`), 0o644))

	for name, path := range map[string]string{"read": keyFile, "failed": filepath.Join(directory, "missing.json")} {
		output.Reset()
		_, err := readPayloadKeyFileSilently(path)
		require.Equal(t, name == "failed", err != nil, name)
		require.Empty(t, output.String(), "%s: the read wrote nothing", name)
		require.Equal(t, log.Lmsgprefix, log.Flags(), name)
		log.Print("log after " + name)
		slog.Warn("slog after " + name)
		require.True(t, strings.Contains(output.String(), "log after "+name), "%s: %q", name, output.String())
		require.True(t, strings.Contains(output.String(), "slog after "+name), "%s: %q", name, output.String())
	}
}
