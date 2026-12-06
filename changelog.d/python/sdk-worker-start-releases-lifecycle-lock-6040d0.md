---
section: Fixed
---
- **Worker.stop** and **Worker.close** during startup no longer wait for **GetServerInfo** or Attribute index synchronization to finish or time out. They end those requests, and **Worker.start** raises **RuntimeError** "Worker stopped during startup". [Reference](/reference/python/workers).
- A second **Worker.stop** or **Worker.close** during shutdown waits for the first one; if that cleanup fails, a later **stop** or **close** retries it. A failed or interrupted **Worker.start** releases its connection and threads and keeps its original error.
- A **Worker.stop** that arrives before the pull loop starts keeps it from opening task streams and no longer waits up to 10 seconds.
