---
section: Added
---
- **ListFlowDefinitions** returns **revisions**, the revision of each listed Flow type's stored definition, and **GetFlowDefinitions** returns the **revision** it read. Clients can cache definitions and read only changed ones. [Reference](/reference/server/runtime-client#flow-definitions).
- **ListFlowDefinitions** pages are now also limited by response size, so a page can hold fewer Flow types than **page_size**. [Reference](/reference/server/runtime-client#flow-definitions).
