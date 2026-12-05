---
section: Changed
---
- Dex Web pages load Flow definitions per Flow type. **Work Queue**, its agent mode, **Designs**, and the **Fields** panel of the Flows page read `GET /api/flow-definition-types` and then `GET /api/flow-definitions/by-type` for each Flow type, at most six at a time, instead of `GET /api/v2/catalog` or `GET /api/flow-definitions`. A Flow type keeps its loaded definitions while the list names the same non-empty storage revision for it; a Flow type without one is read again, conditionally, on each navigation. A Flow type that fails to load shows its own error, and the other Flow types stay usable. When every Flow type fails, or the list names none because a source failed, the page shows an error with **Try again**.
- Dex Web no longer lists Connector connections on every page load to decide whether to show **Connectors**; the page it serves says whether Connector setup runs.
- `GET /api/flow-definition-types` carries `directory`, the definition directory, and `rejectedFiles`, the directory files Dex Web rejected before it could read a Flow type. Both are omitted when empty.
