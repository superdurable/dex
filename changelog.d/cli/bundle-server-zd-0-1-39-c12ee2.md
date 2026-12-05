---
section: Changed
---
- **dexcli dev** and **dexcli web** bundle **Dex Web** 1.45.22. See the [Dex Web change log](https://docs.superdurable.io/reference/web/changelog/#v1-45-22).
- The release archives bundle **dex-server-zd** 0.1.39 instead of 0.1.37. It lists Flow definition revisions, so Dex Web reads only changed definitions. See the [server change log](https://docs.superdurable.io/reference/server/changelog/#v0-1-39).
- The bundled server includes the 0.1.38 changes: it enforces **limits.maxConcurrentStepsPerFlow** and **limits.maxChannelMessages** (now 1000) for new Flow runs, and locked RPCs wait for held keys. See the [0.1.38 change log](https://docs.superdurable.io/reference/server/changelog/#v0-1-38).
