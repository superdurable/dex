---
section: Fixed
---
- **Worker::stop** during startup cancels an in-flight **GetServerInfo** or Attribute index synchronization. **Worker::start** then returns at once with a **CANCELLED** Service error. A stop before start returns the same error. [Reference](/reference/rust/workers).
