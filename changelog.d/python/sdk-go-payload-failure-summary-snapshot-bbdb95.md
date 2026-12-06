---
section: Fixed
---
- With Worker error-text encryption on, a Worker keeps blob loading error text in plaintext only for errors that the SDK itself raised while it loaded values. A **BlobHydrationError** or **BlobMessageTooLargeError** from a handler or a callback such as **Credential.token()** is encrypted.
- For a **BlobMessageTooLargeError** that the SDK raised, the plaintext Worker detail names the blob ID, Flow ID, and gRPC status code and omits the gRPC message text.
