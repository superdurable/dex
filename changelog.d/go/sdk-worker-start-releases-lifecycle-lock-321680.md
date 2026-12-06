---
section: Fixed
---
- **Worker.Stop** during startup no longer waits for **GetServerInfo** or Attribute index synchronization to finish or time out. It cancels them, and **Worker.Start** returns an error that matches **context.Canceled**. [Reference](/reference/go/workers).
