---
section: Fixed
---
- A termination signal during startup now exits within the 15-second shutdown budget even when startup background work stalls, such as a hard-delete upload cleanup waiting on object storage. That work gets up to 2 seconds, as in a normal shutdown, and the next start finishes it. The node lease is still released first. [Reference](/reference/server/kubernetes#graceful-shutdown).
