---
section: Fixed
---
- The local store records the cluster whose log it applies. A start never reuses a store of another cluster: it sets the store aside and restores the newest snapshot, or replays the log. The copy is named `<directory>.other-cluster-<uuidv7>`, and set-aside cleanup never deletes it. A snapshot that belongs to another cluster fails the start.
- A store from an earlier release records no cluster. A start reuses it, and records the cluster in it, only when the store applied nothing yet or published the node's newest snapshot. Otherwise the start sets the store aside and rebuilds it, so the first start after the upgrade may restore a snapshot or replay the log once.
- A snapshot upload fails before it uploads anything when the local store records another cluster than the node's.
