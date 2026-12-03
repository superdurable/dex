# Server (server-zd)

server-zd is the Dex Server. It stores every Flow's state and hands Steps and RPCs to Workers. Its only runtime dependency is object storage, such as Amazon S3 or an S3-compatible store.

## Guarantees

- Every write is committed to object storage before it is acknowledged. The local store is a cache rebuilt from object storage.
- One active process serves a cluster, holding a lease in object storage. Standby processes take over when it stops or loses its lease.
- Workers and Clients connect to the Server's API port. The Server never calls in.
- The Server stores one Flow Definition Graph per Flow type, published by Workers or dexcli, for Dex Web. It never changes how Flows run. [Replacement rules](https://docs.superdurable.io/reference/server/runtime-client#flow-definitions).
- History reads return only a recent retained window per run. Time travel works only inside that window, or to the beginning.
- Limits on value size, message size, per-run storage, Flow ID length, queued messages per Channel, and concurrent waits reject a request at once with RESOURCE_EXHAUSTED or INVALID_ARGUMENT. Some are recorded per run at start. See [Default limits](../../SKILL.md#default-limits) and the [Server configuration reference](https://docs.superdurable.io/reference/server/configuration#limits).

## Shutdown and failover

- On a graceful stop or planned step down, the active process stops handing out Step tasks, keeps its lease while running attempts finish up to a drain timeout, then releases the lease.
- Steps not yet handed to a Worker do not fail; the next active process dispatches them.
- Client calls still open at a step down end with UNAVAILABLE and an unknown outcome.
- Retry reads and replay-safe operations, such as a StartFlow with the same Flow ID, Request ID, and options, with backoff. Retry other mutations only as in [error-handling.md](error-handling.md#ambiguous-mutations).
- On Kubernetes, set the termination grace period well above the drain timeout. See the [Kubernetes reference](https://docs.superdurable.io/reference/server/kubernetes#graceful-shutdown).

## Streams

The Stream Store keeps Stream messages in the active process's memory by default, so a restart, standby takeover, or step down empties it. An operator can disable it.

## Search backends

SearchFlows reads a search projection. The operator chooses the backend before production traffic:

| Backend | Needs | Note |
| --- | --- | --- |
| builtin | nothing | Scans local search documents within a per-query budget. Queries with ORDER BY scan more. |
| PostgreSQL | a PostgreSQL database | Caps index slots per type and the length of indexed Keyword values. |
| ParadeDB | PostgreSQL with the search extension | No fixed slot cap. |

- An external backend that lags its projection returns UNAVAILABLE instead of stale results; retry with backoff.
- Plan application indexes with the generic slot pool in [attribute.md](attribute.md#indexed-attributes-and-search), sized for the backend.
- Slot registrations are permanent on a Server.

Details: [Server search reference](https://docs.superdurable.io/reference/server/search).

## Run it

| Mode | Command | Use |
| --- | --- | --- |
| Local development | `dexcli dev` | server-zd with embedded object storage, plus Dex Web |
| Production | `dex-server-zd serve --config FILE` | binaries and a container image; a StatefulSet on Kubernetes |
| One node on local disk | `dex-server-zd local` | embedded object store in its data directory, no standby |

- Dex Web is a separate process. It does not authenticate users; put it behind a trusted boundary. See [web.md](web.md).
- Before a Worker connects to a non-local Server, run `dexcli version check --server ADDRESS`. It fails when the SDK and Server protocols do not overlap.
- For a Server upgrade, read the server-zd release notes and the [Server upgrade reference](https://docs.superdurable.io/reference/server/upgrades).
- Public API authentication is off by default. When enabled, every Client, Worker, Web, and CLI call carries a bearer credential. See [application.md](application.md#credentials-and-transport).
- The API is plaintext gRPC. Terminate TLS in front of it.

Configuration, high availability, object storage, authentication, Worker dispatch, metrics, and upgrades: [Server reference](https://docs.superdurable.io/reference/server/).
