---
section: Fixed
---
- With Worker error-text encryption on, plaintext Worker detail for value loading failures is fixed SDK text: one text for a **LoadBlobs** omission, which Dex still recognizes, and one for a blob over the gRPC size limit. Blob IDs, Flow IDs, and gRPC messages stay in the Worker log and Client errors.
- A **BlobHydrationError** or **BlobMessageTooLargeError** from a handler or from a callback such as **Credential.token()**, and other blob validation errors, are encrypted like other handler errors.
