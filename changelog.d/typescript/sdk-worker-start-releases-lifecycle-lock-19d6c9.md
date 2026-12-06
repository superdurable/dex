---
section: Fixed
---
- **Worker.close** during startup cancels an in-flight **getServerInfo** or Attribute index synchronization. The pending **Worker.start** rejects at once with "Worker stopped during startup" instead of waiting for the request and reporting its gRPC error. [Reference](/reference/typescript/workers).
