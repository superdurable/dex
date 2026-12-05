---
section: Changed
---
- Dex Web pages load Flow definitions per Flow type and reuse them while their revision is unchanged. **Work Queue**, its agent mode, and the **Fields** panel of the Flows page read **GET /api/flow-definition-types** and then **GET /api/flow-definitions/by-type** for each Flow type, at most six at a time, instead of **GET /api/v2/catalog**. A Flow type that fails to load shows its own error, and the other Flow types stay usable.
- Dex Web no longer lists Connector connections on every page load to decide whether to show **Connectors**; the page it serves says whether Connector setup runs.
