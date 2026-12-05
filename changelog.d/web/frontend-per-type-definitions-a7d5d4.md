---
section: Changed
---
- **Work Queue**, its agent mode, **Designs**, and the **Fields** panel read **GET /api/flow-definition-types**, then **GET /api/flow-definitions/by-type** per Flow type, at most six at a time. See [Flow definition cache](/reference/web/dex-web#flow-definition-cache).
- A Flow type keeps its loaded definitions while the list names the same non-empty storage revision for it. A Flow type without one is read again, conditionally, on each navigation.
- A Flow type that fails to load shows its own error, and the other Flow types stay usable. When every Flow type fails, the page shows an error with **Try again**.
- Dex Web no longer lists Connector connections on every page load to decide whether to show **Connectors**; the page it serves says whether Connector setup runs.
- **GET /api/flow-definition-types** carries **directory** and **rejectedFiles**, the directory files Dex Web rejected before it could read a Flow type. Both are omitted when empty.
