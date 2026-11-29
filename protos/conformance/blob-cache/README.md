# Blob cache entries

[`entries.json`](entries.json) holds the blob cache entries that every SDK
writes and reads. The Go, Python, Java, TypeScript, and Rust SDKs keep a local
blob cache of large values. A process may reuse a cache directory that an SDK
in another language wrote, for example after a Worker is ported to another
language. These cases make sure such a process reads either the exact value
or a miss, never a different value.

## The format

The SDK stores one entry per Flow and blob reference:

- **Key**: `v2:<UTF-8 byte length of flowId in decimal>:<flowId><blobId>`.
  For example, Flow `order-42` and blob `zd1|run-1|14-0` give
  `v2:8:order-42zd1|run-1|14-0`.
- **Payload**: for a string blob (`internal_blob_id_for_string_value`), the
  UTF-8 bytes of `string_value`. For an object blob
  (`internal_blob_id_for_obj_value`), the serialized `EncodedObject` of
  `obj_value`.
- **File**: the cache stores the key and payload in one DXBC version 1 file,
  as [`multi-language-rust-sdk-core.md`](../../../docs/design/multi-language-rust-sdk-core.md#blob-cache-contract)
  describes.

A reader treats a payload that does not decode, or does not check, as a miss.
It deletes the entry, logs a warning, and loads the value from Dex. A string
payload must be valid UTF-8. An object payload must decode as an
`EncodedObject` with the encoding `json` or `raw`. Go, Python, and TypeScript
also accept any reserved `dex/` encoding and leave its checks to decryption.
Java and Rust do not support payload encryption, so for them such an entry is
a miss, and they delete it.

Keys without the `v2:` prefix are the earlier, unversioned format. TypeScript
SDK 1.45.16 and earlier stored the whole `Value` message there, while the other
SDKs stored the payload above. A reader cannot tell the two apart for a string:
the whole `Value` of a string of 1 to 127 bytes is that string with a two-byte
prefix, and it is valid UTF-8. So no SDK reads an unversioned key. An upgraded
process loads each value from Dex once and stores it under the `v2:` key. The
old entries stay until the cache evicts them.

## The contract

Every SDK test suite loads `entries.json` and checks:

- **Write**: hydrating each entry's blob reference, with LoadBlobs returning
  its value, leaves an empty cache directory holding exactly `filePath` with
  `fileHex`, and `cacheKey` holding `cachePayloadHex`.
- **Read**: a cache opened on a directory that holds every entry's `filePath`
  with `fileHex` hydrates each blob reference to its exact value without a
  LoadBlobs call.
- **Foreign entries**: with `seededKey` holding `seededPayloadHex`, hydrating
  the blob reference calls LoadBlobs once and returns the value from Dex.
  Afterwards `cacheKey` holds `cachePayloadHex`, so a bad `v2:` entry was
  deleted and replaced.

Since every SDK writes the same files and reads the same files, each SDK reads
what every other SDK writes.

## File format

- `blobKind` is `string` or `object`. A string blob has `text`. An object blob
  has `encoding` and `objectPayloadHex`, the bytes of `EncodedObject.payload`.
- `filePath` is relative to the cache directory and uses `/`.
- Byte fields end in `Hex` and use lowercase hex.

## Regenerate

The generator is [`generate_entries.go`](generate_entries.go). It uses only
the Go standard library and encodes protobuf and DXBC by hand.

```bash
cd protos/conformance/blob-cache
GOWORK=off go run .          # rewrite entries.json
GOWORK=off go run . -check   # fail if entries.json differs from the generator output
GOWORK=off go test ./...     # freshness and coverage checks
```

Generated Code CI runs these tests for every change under `protos/`.

`entries.json` is a frozen contract, not a derived file. Do not change an
existing case. Add new cases instead.
