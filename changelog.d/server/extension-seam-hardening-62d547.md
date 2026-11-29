---
section: Fixed
---
- A node whose lease renewal fails stops trusting its lease at once instead of at the lease deadline. Commands it applies after that are not acknowledged and do not reach the node's in-memory state; the node stops, and the next serving node recovers them from the log.
