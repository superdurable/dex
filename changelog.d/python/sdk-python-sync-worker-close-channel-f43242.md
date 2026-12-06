---
section: Fixed
---
- **Worker.stop** and **Worker.close** return only after the task stream channel is closed. A failed first close is retried once in the same call; if the retry succeeds, the call returns and **Worker.start** raises the first close error.
- If that retry also fails, or the channel is not closed within 30 seconds, **stop** and **close** raise. A later call finishes or retries the same close.
- A permanent stream rejection stays the error of **Worker.start** when the task stream channel fails to close. Previously **start** raised the close error.
