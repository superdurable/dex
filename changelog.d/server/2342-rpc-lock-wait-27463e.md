---
section: Changed
---
- Locked RPCs wait for half the RPC timeout by default. RPCs take priority over Steps on shared keys, with FIFO order within each queue. Set the RPC lock wait to zero to keep immediate conflicts.
- A lock wait ends shortly before the caller's deadline with a lock conflict, before any Worker runs the RPC. A waiting RPC that every caller has abandoned leaves the lock queue. A lock wait longer than the RPC handler timeout fails with `INVALID_ARGUMENT`.
