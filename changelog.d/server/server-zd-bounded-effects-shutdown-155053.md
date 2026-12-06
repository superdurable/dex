---
section: Fixed
---
- A termination signal during startup now bounds how long the CLI waits for startup effect tasks. [Reference](/reference/server/kubernetes#graceful-shutdown).
- The startup cleanup of orphan hard-delete uploads stops on cancellation. A later start retries it when its local store still records those uploads. [Reference](/reference/server/kubernetes#graceful-shutdown).
- After attempting to release the lease, the CLI waits up to 2 seconds for startup effect tasks. It exits 1 with **shutdown did not finish** if that wait expires. [Reference](/reference/server/kubernetes#graceful-shutdown).
