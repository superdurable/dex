---
section: Fixed
---
- An RPC waiting for a free Worker is no longer handed to one within 100 ms of its caller's deadline or after every caller left. It fails with **DEADLINE_EXCEEDED** or leaves matching. See [Workers and the task queue](/reference/server/workers#routing-and-availability).
