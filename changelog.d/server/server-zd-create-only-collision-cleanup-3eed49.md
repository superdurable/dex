---
section: Fixed
---
- A hard-delete Attribute upload that fails part way deletes only the objects it confirmed it wrote. An object that already existed at a key it tried to create stays, and the failed upload leaves no pending record for that key. When a write fails with an error, its object may exist, so its pending record stays; recovery checks it against committed state when it rebuilds the partition.
- The object storage startup self-check and the Aliyun OSS and Tencent COS create-only bucket checks delete their probe object only after their own first write created it, so they no longer delete a probe object of another process at the same key.
