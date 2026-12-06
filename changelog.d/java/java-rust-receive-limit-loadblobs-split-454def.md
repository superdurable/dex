---
section: Fixed
---
- Receive gRPC messages up to 32 MiB by default in Clients and Workers, with an optional **grpcMaxMessageBytes** limit. Split oversized blob loads and identify any single blob that exceeds the limit.
