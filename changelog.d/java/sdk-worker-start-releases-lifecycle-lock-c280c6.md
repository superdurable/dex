---
section: Fixed
---
- **Worker.stop** and **Worker.close** during startup no longer wait for **getServerInfo** or Attribute index synchronization to finish or time out. They cancel those requests, and **Worker.start** throws **CancellationException**. [Reference](/reference/java/workers).
