---
section: Fixed
---
- Snapshot checkpoints go into **dexzd-snapshot-checkpoints** inside **localStorage.directory**, and each start deletes the ones a crash left there. Older **dexzd-snapshot-** directories stay; see [Local store volume](/reference/server/kubernetes#local-store-volume) to remove them.
- **dexzd_local_storage_bytes** skips snapshot checkpoints, which hard-link the store's files. See [Metrics and alerts](/reference/server/metrics#catalog-recovery).
