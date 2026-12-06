---
section: Fixed
---
- Run history keeps event IDs above 2^53 exact. Dex Web asks the Web API for decimal-text IDs with the new **historyEventIdFormat=string** query parameter, and sends the exact ID back in paging, Time Travel, and Clone fork. Responses without it still use JSON numbers.
- Dex Web now fails a history load with a clear error, instead of dropping events, when an older Dex Web server sends an event ID above 2^53 as a JSON number.
