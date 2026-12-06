---
section: Fixed
---
- RocksDB now applies **values.blobDbMinValueBytes** as the threshold for local blob files. Existing overrides take effect after upgrade, and the default remains 64 KiB. [Performance tuning](pathname:///reference/server/configuration/#performance-tuning).
