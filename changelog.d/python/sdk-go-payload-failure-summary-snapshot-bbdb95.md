---
section: Fixed
---
- With Worker error-text encryption on, plaintext Worker detail for value loading failures is fixed SDK text: one text for a **LoadBlobs** omission, which Dex still recognizes, and one for a blob over the gRPC size limit. Blob IDs, Flow IDs, and gRPC messages stay in the Worker log and Client errors.
- A **BlobHydrationError** or **BlobMessageTooLargeError** that a handler or a callback such as **Credential.token()** builds itself, and other blob validation errors, are encrypted like other handler errors.
- Plaintext Worker payload failure detail uses the SDK's fixed category text, even if an application changes a **PayloadErrorCategory** member.
