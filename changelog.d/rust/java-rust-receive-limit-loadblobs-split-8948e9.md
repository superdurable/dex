---
section: Fixed
---
- Receive gRPC messages up to 32 MiB by default in Clients and Workers, with an optional **grpc_max_message_bytes** limit. Split oversized blob loads and identify any single blob that exceeds the limit.
