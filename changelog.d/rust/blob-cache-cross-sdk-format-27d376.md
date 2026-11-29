---
section: Fixed
---
- Blob cache keys now start with **v2:**. The SDK no longer reads entries that TypeScript SDK 1.45.17 or earlier wrote, which gave a 101 to 127 byte string two extra characters. After the upgrade, it loads each value from Dex once (#2210). [Blob cache](/components/application#blob-cache)
- A blob cache entry that does not decode is now deleted with a warning, so the value loaded from Dex replaces it. Before, the entry stayed, and every hydration loaded the value again.
