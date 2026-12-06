---
section: Fixed
---
- Canceling an **AsyncWorker.stop** or **AsyncWorker.close** call no longer interrupts shutdown. All calls share one shutdown, a later call waits for it, and the Worker reports closed only after its pull streams, channel, and credential refresh are released.
