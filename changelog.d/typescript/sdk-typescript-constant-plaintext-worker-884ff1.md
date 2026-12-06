---
section: Fixed
---
- Worker failures for value loading and payload encryption send only fixed SDK text in clear: no blob IDs, Flow IDs, gRPC messages, key IDs, or stack traces. The Worker log has them. **BlobMessageTooLargeError** and **PayloadEncryptionError** on the Client are unchanged.
