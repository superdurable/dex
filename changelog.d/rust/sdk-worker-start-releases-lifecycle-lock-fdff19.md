---
section: Fixed
---
- **Worker::stop** during startup cancels an in-flight **GetServerInfo** or Attribute index synchronization. **Worker::start** then returns at once with a **CANCELLED** Service error. A stop before the first start still lets start return **Ok(())**. [Reference](/reference/rust/workers).
- A rejected second **Worker::start** no longer settles **Worker::wait_pull_registered** with its "started once" error.
