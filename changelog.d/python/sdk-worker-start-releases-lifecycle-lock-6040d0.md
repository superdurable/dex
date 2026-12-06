---
section: Fixed
---
- **Worker.stop** and **Worker.close** during startup no longer wait for **GetServerInfo** or Attribute index synchronization to finish or time out. They end those requests, and **Worker.start** raises **RuntimeError** "Worker stopped during startup". [Reference](/reference/python/workers).
