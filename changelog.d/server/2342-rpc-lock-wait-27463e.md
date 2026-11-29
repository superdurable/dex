---
section: Changed
---
- Locked RPCs wait for half the RPC timeout by default. RPCs take priority over Steps on shared keys, with FIFO order within each queue. Set the RPC lock wait to zero to keep immediate conflicts.
- A locked RPC reaches its Worker only while a caller still waits and before the caller's deadline; otherwise it returns a lock conflict and no Worker runs it. A waiting RPC that every caller has abandoned leaves the lock queue. A lock wait longer than the RPC handler timeout fails with `INVALID_ARGUMENT`.
