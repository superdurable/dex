---
section: Fixed
---
- An RPC that waits for a free Worker no longer reaches a Worker after its caller's deadline or after every caller has left. Its wait ends with **DEADLINE_EXCEEDED** shortly before the caller's deadline. Before, the RPC could reach a Worker after its caller had given up, so a retry with a new request ID could run it twice. This covers RPCs with and without locks. See [Workers and the task queue](/reference/server/workers#routing-and-availability).
