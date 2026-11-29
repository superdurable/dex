// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

// Command blob-cache writes entries.json. Run `go run .` to rewrite it, `go run . -check` to verify it.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"hash/crc32"
	"os"
	"strings"
)

const (
	entriesFileName = "entries.json"

	cacheKeyFormatPrefix = "v2:"

	blobKindString = "string"
	blobKindObject = "object"

	fileMagic       = "DXBC"
	fileVersion     = 1
	fixedHeaderSize = 24

	valueStringValueTag  = 0x1a
	valueObjValueTag     = 0x22
	encodedObjectEncTag  = 0x0a
	encodedObjectBodyTag = 0x12
)

func main() {
	check := flag.Bool("check", false, "verify that entries.json matches the generator output instead of rewriting it")
	flag.Parse()
	generated, err := buildEntriesFileBytes()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	if *check {
		committed, err := os.ReadFile(entriesFileName)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		if !bytes.Equal(committed, generated) {
			fmt.Fprintf(os.Stderr, "%s is not the generator output; run `go run .` and review the diff\n", entriesFileName)
			os.Exit(1)
		}
		return
	}
	if err := os.WriteFile(entriesFileName, generated, 0o644); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

type entriesFile struct {
	Description    string         `json:"description"`
	CacheKeyFormat string         `json:"cacheKeyFormat"`
	Entries        []cacheEntry   `json:"entries"`
	ForeignEntries []foreignEntry `json:"foreignEntries"`
}

// blobValue names one blob reference and the concrete Value that Dex hydrates it to.
type blobValue struct {
	FlowID           string  `json:"flowId"`
	BlobID           string  `json:"blobId"`
	BlobKind         string  `json:"blobKind"`
	Text             *string `json:"text,omitempty"`
	Encoding         *string `json:"encoding,omitempty"`
	ObjectPayloadHex *string `json:"objectPayloadHex,omitempty"`
}

// cacheEntry is an entry that every SDK writes exactly and reads back as its Value.
type cacheEntry struct {
	Name string `json:"name"`
	blobValue
	CacheKey        string `json:"cacheKey"`
	CachePayloadHex string `json:"cachePayloadHex"`
	FilePath        string `json:"filePath"`
	FileHex         string `json:"fileHex"`
}

// foreignEntry is bytes another writer may have left; every SDK must treat it as a miss.
type foreignEntry struct {
	Name string `json:"name"`
	Why  string `json:"why"`
	blobValue
	SeededKey        string `json:"seededKey"`
	SeededPayloadHex string `json:"seededPayloadHex"`
	CacheKey         string `json:"cacheKey"`
	CachePayloadHex  string `json:"cachePayloadHex"`
}

func buildEntriesFileBytes() ([]byte, error) {
	file := entriesFile{
		Description: "Blob cache entries that every SDK writes and reads. Each SDK must write every entry " +
			"under cacheKey with exactly cachePayloadHex, which leaves exactly filePath with fileHex in the " +
			"cache directory, and must read each such file back as its Value without calling LoadBlobs. Each " +
			"foreign entry seeds seededKey with seededPayloadHex; hydrating its blob must be a cache miss " +
			"that loads the Value from Dex and leaves cacheKey holding cachePayloadHex. See README.md.",
		CacheKeyFormat: cacheKeyFormatPrefix + "<UTF-8 byte length of flowId in decimal>:<flowId><blobId>",
	}
	for _, value := range cacheEntryValues() {
		entry, err := newCacheEntry(value.name, value.blob)
		if err != nil {
			return nil, err
		}
		file.Entries = append(file.Entries, entry)
	}
	for _, foreign := range foreignEntryValues() {
		entry, err := newForeignEntry(foreign)
		if err != nil {
			return nil, err
		}
		file.ForeignEntries = append(file.ForeignEntries, entry)
	}
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(file); err != nil {
		return nil, err
	}
	// An escaped byte order mark stays visible in editors and diffs.
	return bytes.ReplaceAll(buffer.Bytes(), []byte("\ufeff"), []byte(`\ufeff`)), nil
}

type namedBlobValue struct {
	name string
	blob blobValue
}

const (
	orderFlowID     = "order-42"
	multibyteFlowID = "订单-42"
)

// The Server inlines strings up to 100 bytes, so 101-127 byte strings are the shortest blobs.
var deliveryNote120Bytes = repeatToLength("Leave order 42 at the side door after 5 pm and ring twice. ", 120)

func cacheEntryValues() []namedBlobValue {
	return []namedBlobValue{
		{"object-json", objectBlob(orderFlowID, "zd1|run-1|14-0", "json", []byte(`{"order":42,"items":["tea","rice"]}`))},
		{"object-raw-binary", objectBlob(orderFlowID, "zd1|run-1|14-1", "raw", []byte{0x00, 0x1a, 0x78, 0xff, 0x0a, 0x22, 0x80, 0x01})},
		{"string-short", stringBlob(orderFlowID, "zd1|run-1|14-2", "large order note")},
		{"string-120-bytes", stringBlob(orderFlowID, "zd1|run-1|14-3", deliveryNote120Bytes)},
		{"string-that-looks-like-a-whole-value", stringBlob(orderFlowID, "zd1|run-1|14-4", "\x1a\x0bhello world")},
		{"string-starting-with-byte-order-mark", stringBlob(orderFlowID, "zd1|run-1|14-5", "\ufeffinvoice 42")},
		{"string-multibyte-flow-id", stringBlob(multibyteFlowID, "zd1|run-2|3-0", "请把订单放在门口。Thanks ✓")},
		{"object-multibyte-flow-id", objectBlob(multibyteFlowID, "zd1|run-2|3-1", "json", []byte(`{"note":"门口"}`))},
	}
}

type foreignEntryValue struct {
	name          string
	why           string
	blob          blobValue
	seededKey     string
	seededPayload []byte
}

func foreignEntryValues() []foreignEntryValue {
	legacyString := stringBlob(orderFlowID, "zd1|run-1|15-0", deliveryNote120Bytes)
	legacyObject := objectBlob(orderFlowID, "zd1|run-1|15-1", "json", []byte(`{"order":42}`))
	legacyRawString := stringBlob(orderFlowID, "zd1|run-1|15-2", deliveryNote120Bytes)
	legacyRawObject := objectBlob(orderFlowID, "zd1|run-1|15-3", "json", []byte(`{"order":42}`))
	invalidUTF8 := stringBlob(orderFlowID, "zd1|run-1|16-0", "loaded from Dex")
	notProtobuf := objectBlob(orderFlowID, "zd1|run-1|16-1", "json", []byte(`{"order":42}`))
	unsupportedEncoding := objectBlob(orderFlowID, "zd1|run-1|16-2", "json", []byte(`{"order":42}`))
	wholeValue := objectBlob(orderFlowID, "zd1|run-1|16-3", "json", []byte(`{"order":42}`))
	return []foreignEntryValue{
		{
			name: "unversioned-typescript-string-120-bytes",
			why: "TypeScript SDK 1.45.17 and earlier stored the whole Value under the unversioned key. " +
				"A reader of raw text would return this text with two extra bytes in front.",
			blob:          legacyString,
			seededKey:     unversionedCacheKey(legacyString),
			seededPayload: wholeValueBytes(legacyString),
		},
		{
			name:          "unversioned-typescript-object",
			why:           "TypeScript SDK 1.45.17 and earlier stored the whole Value of an object blob under the unversioned key.",
			blob:          legacyObject,
			seededKey:     unversionedCacheKey(legacyObject),
			seededPayload: wholeValueBytes(legacyObject),
		},
		{
			name: "unversioned-string-text",
			why: "The other SDKs stored the raw text under the unversioned key. A v2 reader never reads unversioned keys, " +
				"because it cannot tell this text from a TypeScript entry.",
			blob:          legacyRawString,
			seededKey:     unversionedCacheKey(legacyRawString),
			seededPayload: []byte(*legacyRawString.Text),
		},
		{
			name: "unversioned-encoded-object",
			why: "The other SDKs stored the EncodedObject under the unversioned key. " +
				"TypeScript SDK 1.45.17 and earlier decoded it as an unhydrated blob reference.",
			blob:          legacyRawObject,
			seededKey:     unversionedCacheKey(legacyRawObject),
			seededPayload: encodedObjectBytes(legacyRawObject),
		},
		{
			name:          "v2-string-invalid-utf8",
			why:           "A string entry must be valid UTF-8.",
			blob:          invalidUTF8,
			seededKey:     cacheKey(invalidUTF8),
			seededPayload: []byte{0xff, 0xfe, 0x41},
		},
		{
			name:          "v2-object-not-protobuf",
			why:           "An object entry must decode as an EncodedObject; these bytes are a truncated varint.",
			blob:          notProtobuf,
			seededKey:     cacheKey(notProtobuf),
			seededPayload: []byte{0xff, 0xff, 0xff, 0xff, 0xff},
		},
		{
			name:      "v2-object-unsupported-encoding",
			why:       "An object entry must use json, raw, or a reserved dex/ envelope encoding.",
			blob:      unsupportedEncoding,
			seededKey: cacheKey(unsupportedEncoding),
			seededPayload: encodedObjectBytes(objectBlob(
				orderFlowID, "zd1|run-1|16-2", "xml", []byte(`<order id="42"/>`),
			)),
		},
		{
			name:          "v2-object-whole-value",
			why:           "The whole Value of an object blob decodes as an EncodedObject with an empty encoding.",
			blob:          wholeValue,
			seededKey:     cacheKey(wholeValue),
			seededPayload: wholeValueBytes(wholeValue),
		},
	}
}

func newCacheEntry(name string, value blobValue) (cacheEntry, error) {
	key := cacheKey(value)
	payload := cachePayload(value)
	path, file := cacheFile(key, payload)
	return cacheEntry{
		Name:            name,
		blobValue:       value,
		CacheKey:        key,
		CachePayloadHex: hex.EncodeToString(payload),
		FilePath:        path,
		FileHex:         hex.EncodeToString(file),
	}, nil
}

func newForeignEntry(foreign foreignEntryValue) (foreignEntry, error) {
	return foreignEntry{
		Name:             foreign.name,
		Why:              foreign.why,
		blobValue:        foreign.blob,
		SeededKey:        foreign.seededKey,
		SeededPayloadHex: hex.EncodeToString(foreign.seededPayload),
		CacheKey:         cacheKey(foreign.blob),
		CachePayloadHex:  hex.EncodeToString(cachePayload(foreign.blob)),
	}, nil
}

func stringBlob(flowID string, blobID string, text string) blobValue {
	return blobValue{FlowID: flowID, BlobID: blobID, BlobKind: blobKindString, Text: &text}
}

func objectBlob(flowID string, blobID string, encoding string, payload []byte) blobValue {
	payloadHex := hex.EncodeToString(payload)
	return blobValue{
		FlowID:           flowID,
		BlobID:           blobID,
		BlobKind:         blobKindObject,
		Encoding:         &encoding,
		ObjectPayloadHex: &payloadHex,
	}
}

func cacheKey(value blobValue) string {
	return fmt.Sprintf("%s%d:%s%s", cacheKeyFormatPrefix, len(value.FlowID), value.FlowID, value.BlobID)
}

func unversionedCacheKey(value blobValue) string {
	return fmt.Sprintf("%d:%s%s", len(value.FlowID), value.FlowID, value.BlobID)
}

// cachePayload is the v2 payload: the UTF-8 text of a string blob, or the EncodedObject of an object blob.
func cachePayload(value blobValue) []byte {
	if value.BlobKind == blobKindString {
		return []byte(*value.Text)
	}
	return encodedObjectBytes(value)
}

func encodedObjectBytes(value blobValue) []byte {
	payload, err := hex.DecodeString(*value.ObjectPayloadHex)
	if err != nil {
		panic(err)
	}
	var encoded []byte
	if *value.Encoding != "" {
		encoded = appendLengthDelimited(encoded, encodedObjectEncTag, []byte(*value.Encoding))
	}
	if len(payload) != 0 {
		encoded = appendLengthDelimited(encoded, encodedObjectBodyTag, payload)
	}
	return encoded
}

// wholeValueBytes is the dex.Value message that TypeScript SDK 1.45.17 and earlier cached.
func wholeValueBytes(value blobValue) []byte {
	if value.BlobKind == blobKindString {
		return appendLengthDelimited(nil, valueStringValueTag, []byte(*value.Text))
	}
	return appendLengthDelimited(nil, valueObjValueTag, encodedObjectBytes(value))
}

func appendLengthDelimited(encoded []byte, tag byte, field []byte) []byte {
	encoded = append(encoded, tag)
	encoded = binary.AppendUvarint(encoded, uint64(len(field)))
	return append(encoded, field...)
}

// cacheFile returns the DXBC version 1 file that the Go and Rust blob caches write for one entry.
func cacheFile(key string, payload []byte) (string, []byte) {
	digest := sha256.Sum256([]byte(key))
	encoded := hex.EncodeToString(digest[:])
	path := "blobs/" + encoded[0:2] + "/" + encoded[2:4] + "/" + encoded + ".blob"

	checksum := crc32.New(crc32.MakeTable(crc32.Castagnoli))
	checksum.Write([]byte(key))
	checksum.Write(payload)
	header := make([]byte, fixedHeaderSize)
	copy(header[0:4], fileMagic)
	header[4] = fileVersion
	binary.LittleEndian.PutUint32(header[8:12], uint32(len(key)))
	binary.LittleEndian.PutUint64(header[12:20], uint64(len(payload)))
	binary.LittleEndian.PutUint32(header[20:24], checksum.Sum32())

	file := append(header, key...)
	return path, append(file, payload...)
}

func repeatToLength(text string, length int) string {
	return strings.Repeat(text, length/len(text)+1)[:length]
}
