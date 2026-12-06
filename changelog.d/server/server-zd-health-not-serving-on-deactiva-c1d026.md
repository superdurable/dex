---
section: Fixed
---
- After a step down that ends in a take-back by the same process, a client connection to the stepped-down period no longer reads gRPC health **SERVING** for about 250 ms while its public calls answer that the process stepped down. Readiness **Check** calls on that connection answer **NOT_SERVING** until it closes, and readiness **Watch** streams on it report **NOT_SERVING** and never **SERVING** again. Readiness **Watch** streams on a standby connection no longer report a serving period's **SERVING** either. [Reference](/reference/server/high-availability#step-down-single-replica).
