---
section: Fixed
---
- After a step down that ends in a take-back by the same process, a client connection to the stepped-down period no longer reads gRPC health **SERVING** for about 250 ms while its public calls answer that the process stepped down. Readiness checks on that connection answer **NOT_SERVING** until it closes. [Reference](/reference/server/high-availability#step-down-single-replica).
