---
section: Fixed
---
- **Worker.stop** and **Worker.close** return only after the task stream channel is closed. If that close fails, they raise, and a later **stop** or **close** closes the channel again.
- A permanent stream rejection stays the error of **Worker.start** when the task stream channel fails to close. Previously **start** raised the close error.
