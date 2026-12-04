---
section: Fixed
---
- On Aliyun OSS and Tencent COS, **ListFlowDefinitions** reads the stored Flow definitions of a page up to 16 at a time instead of one after another, so a page of about 30 Flow types returns in a few storage round trips instead of dozens.
