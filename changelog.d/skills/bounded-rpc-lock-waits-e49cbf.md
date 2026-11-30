---
bump: patch
---
- Concurrent read-modify-write requests through RPCs must serialize changes to the same value or shared invariant, by default in a short locking RPC. A caller refused after its lock wait or by a full queue retries or gets a "try again" answer. Independent values can use different locks.
- When callers can neither retry nor take a refusal, or the change cannot stay short, RPCs publish to a Channel that one Step applies, and the Flow closes with ForceCompleteIfChannelsEmpty.
