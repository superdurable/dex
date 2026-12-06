---
section: Fixed
---
- Snapshot checkpoints go into the store's reserved **dexzd-snapshot-checkpoints** directory. Each start deletes its direct entries with canonical lowercase UUIDv7 names. Remove legacy **dexzd-snapshot-** leftovers by hand; see [Local store volume](/reference/server/kubernetes#local-store-volume).
- **dexzd_local_storage_bytes** skips the snapshot checkpoints directory, so it counts hard-linked store files once. See [Metrics and alerts](/reference/server/metrics#catalog-recovery).
