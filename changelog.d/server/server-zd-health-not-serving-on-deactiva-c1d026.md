---
section: Fixed
---
- A connection to a stepped-down gRPC instance now reads gRPC health **NOT_SERVING** after the same process takes the lease back, through both **Check** and **Watch**. [Reference](/reference/server/high-availability#step-down-single-replica).
- A readiness **Watch** on a standby connection now stays **NOT_SERVING** after a takeover; open a new connection to see the active process. **dex.HotStandby** is unchanged. [Reference](/reference/server/high-availability#hot-standby-health).
