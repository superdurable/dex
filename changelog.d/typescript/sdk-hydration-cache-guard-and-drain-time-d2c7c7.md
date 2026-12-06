---
section: Fixed
---
- Pull Workers honor **stopDrainTimeoutMs** values above Node.js's 2,147,483,647 ms timer limit by scheduling the wait in segments. [Worker capacity and shutdown](/reference/typescript/workers#capacity-and-shutdown).
