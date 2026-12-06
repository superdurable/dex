---
section: Fixed
---
- A hot standby whose **cluster.partitionCount** or **nodeId** contradicts the cluster now exits with status 1 and logs both values, as a cold start does. Transient errors still retry. [Reference](/reference/server/high-availability#hot-standby-takeover).
