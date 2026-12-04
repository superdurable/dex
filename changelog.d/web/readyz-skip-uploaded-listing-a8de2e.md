---
section: Changed
---
- **/readyz** checks only the Dex Server. It no longer reads the definition directory or uploaded definitions. **definitionRevision** and **definitionCount** always return an empty string and 0, and no **ETag** header is set. [Reference](/reference/web/dex-web).
