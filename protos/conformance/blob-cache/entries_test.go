// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package main

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"
	"unicode/utf8"
)

// Every SDK writes and reads the entries in its own tests; Go does so in sdk-go/dex.

func TestEntriesFileIsGeneratorOutput(t *testing.T) {
	committed, err := os.ReadFile(entriesFileName)
	if err != nil {
		t.Fatal(err)
	}
	generated, err := buildEntriesFileBytes()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(committed, generated) {
		t.Fatalf("%s is not the generator output; run `go run .` in this directory and review the diff", entriesFileName)
	}
}

func TestEntriesCoverTheShortestStringBlobs(t *testing.T) {
	file := readEntriesFile(t)
	found := false
	for _, entry := range file.Entries {
		if entry.BlobKind == blobKindString && len(*entry.Text) > 100 && len(*entry.Text) < 128 {
			found = true
		}
	}
	if !found {
		t.Fatal("no string entry of 101-127 bytes, the length a whole-Value prefix keeps valid UTF-8")
	}
}

func TestUnversionedTypeScriptStringIsValidUTF8WithAPrefix(t *testing.T) {
	// A raw-text reader of the unversioned key would return this, which is why v2 readers skip that key.
	for _, entry := range readEntriesFile(t).ForeignEntries {
		if entry.Name != "unversioned-typescript-string-120-bytes" {
			continue
		}
		seeded, err := hex.DecodeString(entry.SeededPayloadHex)
		if err != nil {
			t.Fatal(err)
		}
		if !utf8.Valid(seeded) || !strings.HasSuffix(string(seeded), *entry.Text) || len(seeded) != len(*entry.Text)+2 {
			t.Fatalf("seeded payload %x is not the text with a two-byte prefix", seeded)
		}
		return
	}
	t.Fatal("unversioned-typescript-string-120-bytes is missing")
}

func TestForeignEntriesNeverHoldTheCanonicalBytesUnderTheV2Key(t *testing.T) {
	for _, entry := range readEntriesFile(t).ForeignEntries {
		if entry.SeededKey == entry.CacheKey && entry.SeededPayloadHex == entry.CachePayloadHex {
			t.Fatalf("%s seeds the canonical entry, so it cannot test a miss", entry.Name)
		}
		if entry.SeededKey != entry.CacheKey && strings.HasPrefix(entry.SeededKey, cacheKeyFormatPrefix) {
			t.Fatalf("%s seeds another v2 key %q", entry.Name, entry.SeededKey)
		}
	}
}

func readEntriesFile(t *testing.T) entriesFile {
	t.Helper()
	data, err := os.ReadFile(entriesFileName)
	if err != nil {
		t.Fatal(err)
	}
	var file entriesFile
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&file); err != nil {
		t.Fatal(err)
	}
	return file
}
