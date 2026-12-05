---
section: Changed
---
- Pages load faster with fewer requests. **Work Queue**, its agent mode, **Designs**, and **Fields** read only the Flow types they show, six at a time, and keep each definition until the list names a newer revision. [Reference](/reference/web/dex-web#flow-definition-cache).
- Navigation no longer reloads definitions. A redirect such as **/v1/work-queue** reads the Flow type list once. Concurrent list requests share one **ListFlowDefinitions** call, and a successful list answers them for one second.
- When a Flow type gets a new definition, the page stays on screen and keeps what you typed. Only searches and Actions of that Flow type wait for it. After **FLOW_DEFINITION_CHANGED**, Dex Web reads again only the Flow types involved.
- A Flow type that fails to load shows its own error, and the others stay usable. A failed or partial Flow type list keeps the last known Flow types, with a notice and **Try again**.
- With definitions in an object store such as Aliyun OSS, the full speedup needs server-zd 0.1.39 and Dex Web 1.45.22 together. With an older server-zd, Dex Web reads definitions as before.
- For embedded hosts, the disk cache is off by default. Turn it on with **embedded.Config.FlowDefinitionCacheMaxBytes** and each target's **FlowDefinitionCacheIdentity**. Without them, definitions are cached only in the browser.
- Dex Web parses a **--flow-rendering-dir** file again only when it changes, and no longer lists Connector connections on each page load. **GET /api/flow-definition-types** adds **directory** and **rejectedFiles**.
