---
section: Fixed
---
- **AsyncWorker.stop** refuses new tasks before it first waits. Concurrent **stop** and **close** calls share one shutdown that caller cancellation does not interrupt, and the Worker reports stopped or closed only after its pull streams and gRPC channels close.
- A failed **AsyncWorker** shutdown step is retried by the next **stop** or **close**. The credential refresh runner then refuses new token requests; a **Credential.token** call already running may still return on its thread.
