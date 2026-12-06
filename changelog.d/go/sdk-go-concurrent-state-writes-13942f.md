---
section: Fixed
---
- Goroutines of one handler can now write Attributes, publish to Channels, set locals, record events, and fork Joins through one **Context** concurrently; they no longer race, lose writes, or crash the Worker. Concurrent calls commit in an unspecified relative order. [Reference](/reference/go/step).
