---
section: Fixed
---
- A Worker keeps blob loading error text in plaintext only when the SDK raised the error while it loaded the task's values. A **BlobMessageTooLargeError** or blob loading error that a handler raises is now encrypted like other handler errors.
