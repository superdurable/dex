---
section: Fixed
---
- A hot standby whose **cluster.partitionCount** or **nodeId** contradicts the cluster now exits with status 1 and logs both values, as a cold start does. It no longer retries the takeover forever. Object storage and other transient errors still retry with backoff. [Reference](/reference/server/high-availability#hot-standby-takeover).
