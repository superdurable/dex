---
bump: patch
---
- Concurrent read-modify-write requests through RPCs must apply accepted updates serially unless the business explicitly permits later writes to supersede earlier concurrent updates. Short locking RPCs can return the decision directly.
- For bursts that exceed the lock wait or queue capacity, one Step can apply updates from a Channel. A Flow that must finish accepted updates closes with ForceCompleteIfChannelsEmpty or stops admission and drains first.
