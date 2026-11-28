---
section: Fixed
---
- The local store records the cluster whose log it applies. A start never reuses a store of another cluster: it sets the store aside and restores the newest snapshot, or replays the log. A store from an earlier release records its cluster on the next start. A snapshot that belongs to another cluster fails the start.
