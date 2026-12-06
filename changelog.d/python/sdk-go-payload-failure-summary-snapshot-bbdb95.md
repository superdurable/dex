---
section: Fixed
---
- With Worker error-text encryption on, plaintext Worker error detail for value loading failures is fixed SDK text only: one text for a **LoadBlobs** omission, which Dex still recognizes, and one for a blob over the gRPC size limit. It names no blob ID or Flow ID and no gRPC message. The Worker log and Client errors keep those details.
- A **BlobHydrationError** or **BlobMessageTooLargeError** from a handler or from a callback such as **Credential.token()**, and other blob validation errors, are encrypted like other handler errors.
