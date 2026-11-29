---
section: Fixed
---
- Blob cache keys now start with **v2:**. The SDK no longer reads entries that TypeScript SDK 1.45.16 or earlier wrote, which gave a 101 to 127 byte string two extra characters. After the upgrade, it loads each value from Dex once (#2210). [Blob cache](/components/application#blob-cache)
