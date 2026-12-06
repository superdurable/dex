---
section: Fixed
---
- Run history keeps event IDs above 2^53 exact. The Web API sends **eventId**, **nextInternalEventId**, and pruned range bounds as decimal text, and Time Travel, Clone fork, and history paging send the exact ID back. Requests that send these IDs as numbers still work.
