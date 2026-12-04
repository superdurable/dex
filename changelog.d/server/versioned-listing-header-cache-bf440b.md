---
section: Fixed
---
- On Aliyun OSS with **objectStore.versionDiscovery: list**, the default, **ListFlowDefinitions** reuses what an earlier listing read for each Flow definition that has not changed since, so repeating a listing costs only the storage listing requests and no request per Flow type.
