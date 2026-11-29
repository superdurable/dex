---
bump: patch
---
- Concurrent read-modify-write requests through RPCs must serialize changes to the same value or shared invariant unless the business explicitly accepts lost concurrent updates. Independent values can use different locks.
- A Channel with one applying Step can absorb bursts that exceed bounded waits and safe retries. Drain accepted messages before closing.
