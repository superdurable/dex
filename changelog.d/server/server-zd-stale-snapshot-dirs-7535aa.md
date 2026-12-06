---
section: Fixed
---
- Snapshot checkpoints go into the reserved **dexzd-snapshot-checkpoints** directory in **localStorage.directory**, and each start deletes the UUIDv7-named ones a crash left there. Remove legacy **dexzd-snapshot-** leftovers by hand; see [Local store volume](/reference/server/kubernetes#local-store-volume).
- **dexzd_local_storage_bytes** skips the snapshot checkpoints directory, so it counts hard-linked store files once. See [Metrics and alerts](/reference/server/metrics#catalog-recovery).
