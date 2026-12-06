---
section: Fixed
---
- Worker failures for value loading and payload encryption, also inside **retryAfter**, send only fixed SDK text in clear: no blob IDs, gRPC messages, key IDs, or stacks. The Worker log has blob IDs and SDK-validated key IDs. Client errors are unchanged.
