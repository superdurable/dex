---
section: Fixed
---
- An RPC waiting for a free Worker is no longer enqueued on a Worker's stream within 100 ms of its caller's deadline or after every caller left. It fails with **DEADLINE_EXCEEDED** or leaves matching. See [Workers and the task queue](/reference/server/workers#routing-and-availability).
- A transactional or locking RPC repeated with the same request ID after every earlier caller left waits for that call. It gets that reply or error when a Worker may have run the handler, and runs again otherwise. See [RPC request IDs](/reference/server/data-primitive-semantics#rpc-request-ids).
- A Worker dispatch failure of an RPC keeps its status code, and its error detail now says either that no Worker ran the handler or that the outcome is unknown. See [RPC lock conflicts](/reference/server/data-primitive-semantics#rpc-lock-conflicts).
