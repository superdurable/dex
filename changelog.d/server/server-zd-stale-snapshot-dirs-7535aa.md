---
section: Fixed
---
- A start deletes snapshot checkpoint directories that a crash left next to **localStorage.directory**, so they no longer fill the volume. Older **dexzd-snapshot-** directories go once they are 24 hours old. See [Local store volume](/reference/server/kubernetes#local-store-volume).
