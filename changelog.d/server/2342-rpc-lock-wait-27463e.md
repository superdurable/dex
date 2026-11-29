---
section: Changed
---
- Locked RPCs wait for half the RPC timeout by default. RPCs take priority over Steps on shared keys, with FIFO order within each queue. Set the RPC lock wait to zero to keep immediate conflicts.
