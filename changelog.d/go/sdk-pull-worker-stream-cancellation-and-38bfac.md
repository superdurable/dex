---
section: Fixed
---
- Pull Workers reset and reconnect after local gRPC message size failures. Only a Server registration rejection with **RESOURCE_EXHAUSTED** can fail readiness.
