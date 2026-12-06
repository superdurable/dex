---
section: Fixed
---
- A termination signal during startup now exits within the 15-second shutdown budget after the lease release, even when startup background work stalls. [Reference](/reference/server/kubernetes#graceful-shutdown).
- The startup cleanup of hard-delete uploads that a crash left behind now stops on the signal; a later start retries it. [Reference](/reference/server/kubernetes#graceful-shutdown).
- Startup background work that has not stopped 2 seconds after the signal is abandoned, and the process exits 1 with **shutdown did not finish**. [Reference](/reference/server/kubernetes#graceful-shutdown).
