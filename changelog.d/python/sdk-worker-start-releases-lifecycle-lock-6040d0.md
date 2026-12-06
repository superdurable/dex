---
section: Fixed
---
- **Worker.stop** and **Worker.close** during startup no longer wait for **GetServerInfo** or Attribute index synchronization to finish or time out. They end those requests, and **Worker.start** raises **RuntimeError** "Worker stopped during startup". [Reference](/reference/python/workers).
- A second **Worker.stop** or **Worker.close** waits for the first one and raises if it failed; a later call retries the cleanup. A failed **Worker.start** releases its resources and keeps its original error, and a startup request that failed before a stop keeps its own error.
- A **Worker.stop** that arrives before the pull loop starts keeps it from opening task streams and no longer waits up to 10 seconds.
