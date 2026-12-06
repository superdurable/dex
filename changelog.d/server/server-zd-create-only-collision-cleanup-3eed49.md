---
section: Fixed
---
- A hard-delete Attribute upload that fails part way deletes only the objects it confirmed it wrote. An existing object at a key taken by a create-only write stays.
- A hard-delete upload write that fails with an error keeps its pending record, because its object may exist. Recovery checks the record against committed state when it rebuilds the partition.
- The object storage startup self-check and the Aliyun OSS and Tencent COS create-only bucket checks delete their probe object only after their own first write created it, so they no longer delete a probe object of another process at the same key.
