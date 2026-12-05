---
section: Added
---
- Dex Web caches uploaded Flow definitions on disk and reads only new or changed ones from the Dex Server. Configure it with **--flow-definition-cache-dir** and **--flow-definition-cache-max-bytes** (default 64 MiB; 0 turns it off). [Reference](/reference/web/dex-web#flow-definition-cache).
- Embedded hosts turn the cache on with **embedded.Config.FlowDefinitionCacheMaxBytes** and a per-target **embedded.Target.FlowDefinitionCacheIdentity**. [Reference](/reference/web/embed-dex-web#flow-definition-cache).
- **GET /api/flow-definition-types** entries and **GET /api/flow-definitions/by-type** responses add **revision**, the storage revision of the uploaded definition. [Reference](/reference/web/dex-web#flow-definition-cache).
- **GET /api/flow-definitions/by-type** accepts an optional **revision** query parameter; when a listing made for the request shows that revision, its cached copy is served without reading the definition. Its ETag now also covers **revision**. [Reference](/reference/web/dex-web#flow-definition-cache).
