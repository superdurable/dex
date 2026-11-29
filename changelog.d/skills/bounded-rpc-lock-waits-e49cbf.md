---
bump: patch
---
- Concurrent read-modify-write normally uses a short locking RPC. The lock guidance explains bounded waits, queue capacity, and RPC priority over waiting Steps.
- For bursts that exceed the lock wait or queue capacity, one Step can apply updates from a Channel. A Flow that must finish accepted updates closes with ForceCompleteIfChannelsEmpty or stops admission and drains first.
