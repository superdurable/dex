---
section: Fixed
---
- Snapshot checkpoints go into **localStorage.directory** plus **.snapshot-tmp**, and a start deletes the ones a crash left there, so they no longer fill the volume. Older **dexzd-snapshot-** directories stay; see [Local store volume](/reference/server/kubernetes#local-store-volume) to remove them.
