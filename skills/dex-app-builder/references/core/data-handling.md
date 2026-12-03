# Data handling

## Dex-first state ownership

Usually start with Dex as the durable system of record for every fact the Flow model can own.

| Data | Home |
| --- | --- |
| A cohesive process snapshot | typed Attributes |
| Dynamically keyed or independently loaded records | AttributeMap with stable instances, bounded chunks, or fixed partitions |
| Supported lookup paths | Indexed Attributes and Dex search |
| Direct reads of stored values | Client Attribute read |
| Application mutations, and reads that need Flow code | typed RPCs |
| Queued intent | Channels |
| Large values | the built-in blob path |

- Data shared by several processes does not by itself need a database. Usually give shared facts one stable domain or entity Flow owner with typed operations, rather than turning a process Flow into a global database or copying one authoritative fact into several process Flows.
- Do not add a database, cache, ORM, outbox, or shadow read model only because data must persist or may need more queries later. First try partitioning, chunking, exact loads, indexed Attributes, typed RPCs, and Attribute Store sync.
- Add an external store when Dex's model does not fit the access pattern, such as complex or ad-hoc secondary indexes, full-text or vector search, sustained high-contention writes to one hot record that cannot accept Attribute-lock serialization, relational joins or transactions across independently owned records, or large analytical scans.
- When Dex can stay authoritative and only the query shape is missing, prefer an [Attribute Store projection](attribute.md#attribute-store-sync) over application dual writes. It adds a PostgreSQL database, so use it only for a confirmed query gap.
- When an external store must own a fact, define that boundary explicitly. Keep the Flow's Attributes to process state, durable references, and recovery facts.
- A large value within the per-value and active-state [limits](../../SKILL.md#default-limits) needs no separate store; the blob path holds it.

## The built-in large-value path

Dex stores a large Attribute value as a blob, and the SDK fetches it through a local BlobCache before application code sees it. The Client Attribute read uses the same path. Hard-delete values arrive inline and are never cached.

- The BlobCache is disposable acceleration; correctness never depends on cached entries. Directory, sharing, sizing, and shutdown are in the language's Workers reference, such as [Go](https://docs.superdurable.io/reference/go/workers).
- Never parse, construct, persist, or forward blob references. When a value crosses to another Flow through a start, SubFlow, or RPC, Dex copies or inlines it.
- Do not build application-level blob references, download logic, deduplication, or cache eviction unless requirements exceed this path. For API or MCP agents that need no code sandbox, this path is usually enough.
- The inline threshold and value size limits are Server settings ([Server configuration reference](https://docs.superdurable.io/reference/server/configuration#limits)).

## Null values

Null is an ordinary application value in inputs, Channel messages, and RPC values, except:

- An Attribute write with null deletes the Attribute.
- Flow completion with null output stores no output. Return an explicit result object when "completed with null" must differ from "completed without output".

## Sensitive data and payload encryption

Payload encryption encrypts values in your Workers and Clients, with your codec and keys, before they reach Dex Server, which never holds the keys.

- Enable payload encryption when the application handles data that Dex Server, its storage, or its operators must not read.
- Give every Worker and Client of the application the same codec, keys, and Attribute definitions, including plaintext declarations, on SDKs that support payload encryption.
- Make every reader able to decrypt before any writer writes ciphertext; a Worker that cannot decrypt a Step value fails that attempt. Rotate keys in the same order.
- With a codec, the SDK encrypts eligible payloads, such as Step, Channel, Stream, and RPC values. Indexed and explicitly plaintext Attributes, and values stored before the codec was enabled, stay plaintext.
- Names and IDs are never encrypted: Flow IDs and types, Step types, RPC names, Attribute keys, AttributeMap keys, index keys, Channel and Stream names, message IDs, Stream sources, request IDs, task queues, and the key ID. Never put secrets into them. Put personal data into them only when plaintext on the Server is acceptable; otherwise derive IDs and keys from opaque business identifiers.
- Keep an Attribute plaintext when Dex must compare, index, or project its decoded value: Attribute-match waits, Action conditions, search, and Attribute Store columns. Indexed writes are plaintext automatically; declare every other such Attribute plaintext. Store sensitive values in separate, encrypted Attributes.
- With a codec, the Client rejects an Attribute-match wait on an encrypted Attribute before sending it. Always declare Attributes that Action conditions use plaintext; an SDK may detect an encrypted one only after the Flow has started.

Per-SDK setup, options, key file, envelope limits, rollout and key rotation, binary Attribute Store columns, and the full encrypted and plaintext lists: [Payload encryption reference](https://docs.superdurable.io/reference/server/payload-encryption).

## Shape data for cache reuse

Dex prefers the Worker that last served a Flow, so its BlobCache is often warm. This is only a performance hint; correctness state never lives only in Worker memory or its cache.

Cache entries are keyed by an immutable blob reference, and every update of a large Attribute creates a new one. One ever-growing array, such as a single `messages` Attribute, rewrites the whole array and creates a cold blob on every append. Prefer immutable or rarely changed values:

- store messages, tool results, or document parts in an AttributeMap;
- group small records into immutable bounded chunks;
- keep only the active window or a summary in a small mutable Attribute;
- edit old chunks only when the product really edits history.

Use the [sequentially chunked](patterns/flow-shapes-and-state.md#sequentially-chunked-attributemap) or [hash-partitioned](patterns/flow-shapes-and-state.md#hash-partitioned-attributemap) layouts.

## External queries

When data needs relational queries, independent pagination, cross-Flow access, analytics, or a different retention lifecycle, first consider [Attribute Store sync](attribute.md#attribute-store-sync). It targets PostgreSQL only. For Elasticsearch or a vector database, choose one:

- sync a SQL projection, then index it downstream with CDC or another indexer;
- run an explicit durable projection Step when chunking, embedding, deletion, or version checks are required.

Sync does not generate embeddings or transform documents. Do not add a projection only to avoid re-reading unchanged large Attributes; the BlobCache already covers that.
