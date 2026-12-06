---
section: Fixed
---
- **Worker.close** during startup cancels an in-flight **getServerInfo** or Attribute index synchronization request. The pending **Worker.start** rejects at once with "Worker stopped during startup" instead of waiting up to **attributeIndexSyncTimeoutMs** and reporting the gRPC error. [Reference](/reference/typescript/workers).
