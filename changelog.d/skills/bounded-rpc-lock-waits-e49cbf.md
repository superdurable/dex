---
bump: patch
---
- Concurrent read-modify-write requests through RPCs must serialize changes to the same value or shared invariant, by default in a short locking RPC. A caller refused after its lock wait or by a full queue retries or gets a "try again" answer. Independent values can use different locks.
- A Channel with one applying Step absorbs bursts when callers cannot take a refusal and lock waits cannot admit them in time. Drain accepted messages before closing.
