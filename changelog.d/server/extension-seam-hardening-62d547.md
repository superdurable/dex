---
section: Fixed
---
- A node whose lease renewal fails, whose lease is otherwise lost, or whose log is fenced stops trusting its lease at once instead of at the lease deadline. Commands it applies after that are not acknowledged and do not reach the node's in-memory state; the node stops, and the next serving node recovers them from the log.
- The lease is checked before each delivery of an applied command, not once per batch, so a loss in the middle of a batch withholds the rest of it.
- A later lease acquisition in the same process never makes an earlier node's lease valid again.
- Shutdown stays within its time budget when a component that receives applied commands blocks. Commands applied before the shutdown still get their outcomes when they are delivered within that budget.
