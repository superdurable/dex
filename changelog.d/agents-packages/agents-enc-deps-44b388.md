---
section: Changed
---

- The Go and TypeScript agents packages require Dex SDK 1.45.17 for payload encryption support. The Python and TypeScript CLIs now select dexcli 1.48.1 or later from `PATH` and download 1.48.1 when needed.
- Go `agentstest.ServeAgentWorkerWithOptions` accepts `dex.WorkerOptions` for test Workers.
