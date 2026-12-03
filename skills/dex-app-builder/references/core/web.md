# Web (Dex Web)

Dex Web is the operator UI for Dex. It runs as its own process and uses the same Server API as Workers and Clients.

## What it shows

| Area | Use |
| --- | --- |
| Search and Summary | Find Flows and show their state. |
| Run page | A run's active Steps, Attributes, and Channels, and a Timeline of its events with their inputs, outputs, and failures. |
| Flow canvas | The Flow's Flow Definition Graph. |
| Start Flow | Start a Flow on your Workers. Dex Web does not check Worker registration first. |
| Actions | Call RPCs on a selected run. |
| Connectors | Configure official Connectors in local development only. See [local development configuration](../connector-architecture.md#local-development-configuration). |

## Flow Definition Graphs

`dexcli visualize` produces a Flow Definition Graph from Flow source. The canvas, Designs, run Design view, Actions, the Agent session view, and Work Queue all read it.

- Dex Web reads each Flow type's graph from the Dex Server. A Worker publishes the graphs it is given when it starts; `dexcli` publishes them from a script.
- The Server keeps one graph per Flow type. The graph never changes how Flows run.
- A directory of graph files is optional and wins over the Server's graph for the same Flow type.
- When Dex Web reads the graph, regenerate it after every Flow change and ship it with the Worker build that runs that Flow.
- Dex Web validates each graph on its own. An invalid graph shows its error; the other Flow types keep working.

Worker settings are in each SDK's Workers reference: [Go](https://docs.superdurable.io/reference/go/workers#flow-definitions), [Python](https://docs.superdurable.io/reference/python/workers#flow-definitions), [Java](https://docs.superdurable.io/reference/java/workers#upload-flow-definitions), [TypeScript](https://docs.superdurable.io/reference/typescript/workers#flow-definitions), and [Rust](https://docs.superdurable.io/reference/rust/workers#upload-flow-definitions). Definition sources and limits are in the [Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization#definition-sources).

## Diagnose with Dex Web

- **Pending reason.** A pending WaitFor or Execute attempt shows why it waits: for locks, for a Worker, or for a Worker that supports this Step type. See [diagnosis-and-recovery.md](diagnosis-and-recovery.md#diagnosis).
- **Routing.** A Step shows which Worker served it.
- **Run attempts.** Time travel keeps the run ID and creates a new run attempt. Dex Web shows and switches attempts.
- **History window.** The run page loads the newest window of events and pages back for older ones. The canvas and overview read only the newest window, so their per-Step counts are lower bounds. Page back, or use `dexcli flow history`, before you conclude that an older Step never ran.
- The [Dex Web debugging guide](https://docs.superdurable.io/reference/web/debugging) has the read-only workflow and its commands.

## Run it

| Form | Use |
| --- | --- |
| `dexcli dev` | Local development, with a local server-zd |
| `dex-web` binary or image | Production, against an existing Server |
| `dexcli web` | Against an existing Server, for example over an SSH tunnel |

- Dex Web has no end-user authentication. Anyone who reaches its port acts with its Server credential. Put it behind TLS and an authenticating reverse proxy. Never expose it to the public Internet.
- With Server authentication on, give Dex Web a bearer-token file for its own Server calls. That credential does not authenticate users.
- Use its readiness endpoint for traffic gating and its health endpoint for liveness, so a Server outage does not restart Web.

Settings, access control, and each page are in the [Web reference](https://docs.superdurable.io/reference/web/dex-web).
