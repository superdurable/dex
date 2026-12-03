# Application: Worker and Client

A Dex application has two Dex components: the **Worker**, which hosts the registered Flow, Step, and RPC implementations, and the **Client**, which starts and interacts with Flows ([client.md](client.md)). A process can run a Worker, a Client, or both.

## Topology

- Every Worker pulls: it opens outbound task streams to the Server and needs no inbound port.
- The Worker and the Client each need only the Server address. There is no Worker address to configure, and Flow configuration cannot change Worker routing.

## Wiring

- Each Worker pool's registry registers every Flow type that pool serves, with every Step, RPC, Attribute, Channel, and Stream in its persistence schema; the Client's registry includes every Flow type it calls.
- Construct the Worker and the Client from the same registry, payload codec and keys, and blob cache configuration. See [payload encryption](data-handling.md#sensitive-data-and-payload-encryption).
- Start the Worker and wait for its registration before serving requests that call RPCs or wait on results; an RPC fails when no Worker takes it.
- Before exit: stop admitting requests, stop the Worker and wait for it to drain, then close the Client and the blob cache ([Graceful shutdown](#graceful-shutdown)).
- The Worker registers indexed Attributes at start; a registration the Server rejects stops it from starting.
- Give the Worker its Flows' Flow Definition Graphs; it publishes them at start for Dex Web ([web.md](web.md#flow-definition-graphs)).

## First vertical slice

Build the smallest end-to-end path first; usually add Attributes, Channels, RPCs, Streams, or Connectors after it runs.

1. One typed start input and one start Step that returns a terminal decision with typed output.
2. The Flow's Step list and persistence schema, registered in the registry.
3. One Worker and one Client from the same registry and payload configuration, with the Server address. Start the Worker and wait for registration.
4. The start identity, duplicate-start behavior, and typed error outcomes. See [error-handling.md](error-handling.md).
5. Start the Flow from an HTTP handler, CLI command, or service method, with constructor-injected dependencies.
6. When the project has tests or the user asks for them, a real-Server integration test that starts the Flow and waits for its result.

## Dispatch

- Each Worker serves one task queue (the default one when it names none).
- Let the SDK generate the app Worker ID. An explicit one must be unique per process and change after every restart.
- A Step whose Step type no connected Worker registers waits in the task queue with its attempt number, snapshot, and locks, without blocking other Step types. Without a Flow timeout it can wait forever.
- An RPC never joins the Step task queue. It fails with UNAVAILABLE when no Worker takes it within the dispatch wait, or with FAILED_PRECONDITION when no connected Worker registers its name.

## Capacity

Defaults, caps, and metric names are in the [Server Workers reference](https://docs.superdurable.io/reference/server/workers#choose-slot-count).

- A Worker's slot count caps its concurrent tasks. A Step that finds every slot busy waits in the task queue.
- When Steps hold slots for minutes, leave slots for RPCs, so they still run while Steps fill the Worker.
- In containers and schedulers, set the slot count and the floor explicitly; the CPU count can show the whole host.
- I/O-bound handlers (model calls, HTTP, databases) need many slots, within the downstream rate limits. CPU-bound Python sync handlers share a thread pool and need more processes.
- Size slots for the expected load, not for the Server's cap.
- Scale Workers on the oldest age of queued Steps. A rising age with low Server CPU means too few slots or Workers.
- The Server is CPU-bound: move to a larger node when its CPU saturates; past one node, split clusters by Flow type or tenant.
- Set load balancer and proxy idle timeouts above the Server's stream ping interval, with margin, and preserve bidirectional HTTP/2 streaming.

## Worker registration and readiness

- Start the Worker on its own goroutine, thread, or task when its start call blocks, then call the SDK's bounded registration wait before serving traffic.
- The wait succeeds once the Worker's streams have registered. It proves registration, not free capacity.
- Cancellation or timeout ends only the wait, not the Worker. Startup failures wake waiters.
- Use the readiness snapshot for later probes; transient disconnects do not flip it. Combine it with application lifecycle health, because a stopping Worker can still report ready.
- A permanent stream rejection (UNAUTHENTICATED, PERMISSION_DENIED, INVALID_ARGUMENT, UNIMPLEMENTED, or RESOURCE_EXHAUSTED) before readiness fails the wait with the SDK's pull registration error. The Worker keeps retrying unless an opt-in setting makes it stop when no stream is registered.
- Keep handling a blocking run failure after startup.

## Graceful shutdown

- On Stop, the Worker takes no new task. A running handler finishes and sends its result; a task that arrives after shutdown begins returns to the queue without using a retry.
- A handler still running at the drain deadline is canceled, and its attempt fails as possibly run, using a retry. Keep handlers responsive to cancellation, and let shutdown finish before the process exits.
- For a rolling deployment, start the new Workers and wait for their registration before stopping the old ones.

## Credentials and transport

- With Server authentication on, every Client and Worker call and task stream carries a bearer credential. Clients and Workers have separate credential options.
- Use a rotating file credential or a current-token provider. A rotated token takes effect on the next call or stream reconnect.
- An API key credential exchanges a long-lived API key for short-lived tokens at an HTTPS token endpoint (HTTP only on loopback), for a named server ID. The SDK caches and refreshes the token and retries an UNAUTHENTICATED call once. Keep the API key in secret management.
- The Server API is plaintext gRPC. Terminate TLS in a gateway or load balancer that forwards gRPC over HTTP/2. Set any SDK FlowService TLS option on the Client and the Worker separately; TLS never falls back to plaintext.

Option names are under Workers in the SDK's [Developer reference](https://docs.superdurable.io/reference/); see also the [Server authentication reference](https://docs.superdurable.io/reference/server/authentication).

## Protocol compatibility

- Worker start and the first Client call pick the highest protocol version both sides support. An SDK that needs a newer protocol fails there with a clear error: upgrade the Server first, then the SDKs.
- Running Workers do not renegotiate. A Server release that raises its minimum protocol requires stopping old Workers first.
- Run `dexcli version check` against the target Server before you deploy a Worker.
- Protocol compatibility says nothing about open Flows; see [Versioning Flow code](#versioning-flow-code).

Upgrade order and rollback: [Server upgrades reference](https://docs.superdurable.io/reference/server/upgrades).

## Versioning Flow code

Dex does not replay handler code ([Workers](../../SKILL.md#workers-attempts-and-time-bounds)), so open Flows meet the new code: changed business rules, missing Step implementations, renamed RPCs, or incompatible data.

Treat these names as data: Flow types, Step types, RPC names, Attribute, AttributeMap, Channel, ChannelMap, and Stream names, map instance keys, chunk sizes, partition counts, hash algorithms, and value schemas.

### Lock business behavior at Flow start

- When a rule change must not affect open Flows, persist a business version at start, in an Attribute or the start input, and branch on it, not on the Worker build. An absent version keeps its legacy meaning. Deploy Workers that understand a new version value before new starts use it.
- Or start new runs on another task queue or Flow type and keep the old Worker pool for the old runs. A run's task queue is fixed at start.

### Evolve data and contracts additively

- Add a new Step type and route only new runs to it; add optional Attributes, Channels, Streams, or RPCs.
- Readers tolerate fields older runs omit and ignore unknown fields. Existing values keep their meaning.
- For an incompatible payload or output, use a new Step type or RPC name.
- Settle persisted layouts before the first release. Changing them later means reading both forms while old Flows or stored values exist.

### Keep old definitions until old Flows finish

- Keep old Step and RPC handlers while open Flow runs can reach them, through retries and any approved time travel.
- Before removing a definition, search for Flows that can still reach it, including recoverable terminal Flows, such as `dexcli flow search --query 'FlowType = "OldFlowType"'`.
- During a rolling deployment, old Workers still run every name they register, so keep changed logic compatible.

### Steps that already wait

A Step that already waits keeps the Conditions its finished `WaitFor` returned; the Worker that takes it runs the deployed `Execute`. New `WaitFor` code applies only to Step executions that start after the deploy, or whose `WaitFor` a time travel runs again.

| Change for Steps that already wait | Do this |
| --- | --- |
| End a Timer earlier, such as a shorter deadline | New Steps get the new duration. Skip each old Timer with the Client `SkipTimer` once its new deadline passes. |
| Change what the Step waits for | Publish, from Flow code or an existing typed RPC, to a Channel the original Wait already includes. |
| Apply the new `WaitFor` code itself | With user authorization, time travel each affected run to the waiting Step execution's `WaitFor`, as below. |
| None of these fits | Only then cancel and restart the Step, with user authorization. |

To shorten deadlines, run a periodic job or an operator action:

1. Page through `SearchFlows` by Flow type and execution status. Add `ActiveStepTypes` when the Flow config enables active-Step search.
2. For each run, read the business start time and the exact Step execution number from business state with the Client: a registered Attribute, an AttributeMap instance with a known key, or a business record.
3. Call `SkipTimer` on each old Timer past its new deadline, selected by the Condition ID or index of the old `WaitFor`.

- The search `StartTime` is the run's start time, not the business start time.
- When the old relative duration is known, the new deadline is the old fire time from `dexcli flow state` minus the difference between the old and new durations.
- When an old run has no reliable record, a person must verify it before anyone skips its Timer.
- A skipped Timer counts as fired; `Execute` runs once the whole Wait is satisfied, so the deadline branch needs no new code, Step type, RPC, or generated Server API call.

To apply new `WaitFor` code to Steps that already wait, an operator or deploy job uses [time travel](../../SKILL.md#time-travel), a privileged mutation:

1. Wait until every Worker that serves the Flow's task queue runs the new build.
2. Find candidate runs, such as with the [`ActiveStepTypes` search field](https://docs.superdurable.io/reference/server/search#query-fields). It is only a candidate list: a Flow config can turn active-Step search off, a match does not say whether the Step waits or runs a method, and search can lag.
3. Before each time travel, resolve the current Run ID and run attempt, and confirm from the open Step executions that the exact Step execution, such as `<StepType>-<n>`, still waits. Use the exact execution ID; a Step-type selector can choose an earlier execution.
4. Skip a run whose progress after that Step execution was created goes beyond the approved scope.
5. Time travel the run to that Step execution, before its `WaitFor`, then confirm the new Wait. See [error-handling.md](error-handling.md#operator-recovery).

- The point is when that Step execution was created, so it must still be inside the run's history window.
- Time travel restores the whole run. Work after the point can run again, including parallel Steps and their external calls, and changed code can change the later path and Step execution numbering. Use it only when repeating that work is safe.
- Choose explicitly whether later input applies again (write reapply); the default differs between Dex Web, dexcli, and the Client ([CLI](https://docs.superdurable.io/reference/cli#time-travel-and-clone-fork), [Dex Web](https://docs.superdurable.io/reference/web/dex-web#time-travel-dialog)). Dex applies eligible input before `WaitFor` runs; check that the new Wait still listens to any Channel whose messages must count.
- A Timer present at the point keeps its fire time, so a past one fires at once. A restored method call's retry total duration restarts, recorded request IDs stay, and a child follows the SubFlow reset policy ([subflow.md](subflow.md#identity-and-reuse)).
- The re-run `WaitFor` declares its Timers again, so take a business deadline from a stored value ([Timers](../../SKILL.md#timers)). A Flow timeout still pending at the point restarts with its full duration.

### Incompatible changes

Choose one explicit strategy: let old Flow runs finish on an old Worker pool, keep versioned handlers in one registry, migrate at a safe application boundary, or stop or recover selected executions with user authorization.

Upgrade the SDK and change the Flow model as separate decisions. Test one run started before the deployment and one after.

## Worker API availability

When a Step or RPC fails because the Worker API is unavailable:

1. Record the Flow ID, Run ID, Flow type, Worker version, and Server address.
2. Check Worker logs, then the network path: discovery, TLS, authentication, and load balancer.
3. Confirm the deployed Worker registers the Flow, Step, and RPC names the open Flow uses.
4. In Dex Web, the Step's attempt, Worker error, gRPC status, and stack trace separate an unavailable Worker from an application failure.
5. Let an active retry continue if its budget is valid. Do not restart or time travel a Flow only to test connectivity.
6. For a terminal Flow, verify the fix with a new run first; time travel from a safe Step boundary only if that is the intended recovery.

## Self-check

- Do the Worker and the Client share one registry and payload configuration?
- Does the Worker wait for registration before serving, and stop gracefully before exit?
- In containers, are the slot count and floor set explicitly?
- Are credentials and TLS configured on both the Client and the Worker?
- Is business behavior locked at Flow start, with old definitions kept until old Flows finish?
