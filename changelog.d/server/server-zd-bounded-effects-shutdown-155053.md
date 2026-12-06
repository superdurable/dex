---
section: Fixed
---
- A termination signal during startup now exits within the 15-second shutdown budget even when startup background work stalls, such as deleting a hard-delete upload that a crash left behind while object storage does not answer. That cleanup stops when the signal arrives, which shortens the wait for it, and a later start retries it from the records its local store still holds. Background work that has not stopped after 2 seconds is abandoned, and the process exits 1 with **shutdown did not finish**. The node lease is still released first. [Reference](/reference/server/kubernetes#graceful-shutdown).
