---
section: Changed
---
- Locked RPCs wait for half the RPC timeout by default. RPCs take priority over Steps on shared keys, with FIFO order within each queue. Set the RPC lock wait to zero to keep immediate conflicts.
- A locked RPC that waited for a held key runs only while a caller waits and before its deadline; otherwise it returns a lock conflict. A lock wait longer than the handler timeout fails with **INVALID_ARGUMENT**. [RPC lock conflicts](/reference/server/runtime-data#rpc-lock-conflicts).
