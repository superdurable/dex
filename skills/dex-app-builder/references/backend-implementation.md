# Stage 2: design the Flow and the API contract, then implement the backend

Load only the core and language references the approved design needs; do not
restate them in the application.

## Design before code

For a non-trivial Flow, write a short model in the application's design
documentation before you edit it:

- the Flow identity, typed input, and output;
- Steps and transitions, with each Step's commit boundary;
- Attributes, AttributeMaps, Channels, RPCs, Timers, and Streams;
- selective loads and locks;
- recovery, including uncertain effects, and StepOptions where the defaults
  do not fit;
- Connector boundaries.

When Dex Web renders the Flow, read [FDG authoring](fdg-authoring.md) before you edit it.

## Dex-first storage

| Need | Use |
| --- | --- |
| Cohesive Flow-owned current state | typed Attributes |
| Independently accessed records, keyed entities, growing collections | AttributeMaps with exact instance loads, bounded chunks, or partitions |
| Supported list and lookup paths | indexed Attributes and Dex search |
| Application mutations | typed RPCs |
| Queued intent from outside | Channels |
| Large durable values | Attributes; Dex offloads large values to blob storage |
| The same domain facts for several processes | one domain or entity Flow that owns them and exposes typed operations |

A short-lived secret a Flow must carry, such as an API key supplied at
start, goes in a hard-delete Attribute (`dex.HardDeleteOnNull()` in Go),
deleted after its last use. Never index it, sync it, use it in an Action
condition, or show it in Summary, Display, or anything else Dex Web shows.
Return it only to callers authorized to hold it. When the value is gone, the
Step requests a fresh one.

## Runs that can be measured and improved

When the business wants to measure runs (which succeeded, for whom, at what
cost, and what a different decision would have done), consider:

- **Outcomes visible in the Run.** Record each business outcome the contract
  names, such as approved, paid, or resolved, as a Step the Run enters, an
  Action, or an Attribute value. Record an outcome in another system when
  the application learns it, through a Trigger, an Action, or a Step.
- **Scalar Attributes for segment facts.** A fact the business compares runs
  by, such as plan or region, is a scalar Attribute set once when known, not
  only a field inside JSON or a display string. Index it only when a list
  needs it.
- **Decisions as plain functions.** Routing, scoring, thresholds, and Timer
  durations come from plain functions of recorded facts and configuration.
  The Step records the function's inputs, so past runs can be replayed under
  a changed rule.
- **Model calls as their own Steps**, so the result and token usage stay in
  the Run's history and a later retry does not repeat the call. When the user
  chose the `llm` Connector, use an `llm` Connector Step; see
  [text generation](connector-architecture.md#text-generation). Otherwise
  `Execute` calls the model and records a safe result, the token usage, and
  what recovery needs.
- **Fields keep their meaning across releases.** New data gets a new
  Attribute; never change what an existing one means.

Keep personal data in these Attributes to what the process needs.

## Human operations

- Model each human operation as a typed Action with exactly one permission
  (`dex.ActionRequiresPermission` in Go), where the Flow visualization
  reference lists Actions for the language. Use lowercase domain keys such as
  `refund.manage`.
- The Action condition controls presentation only. Every Action RPC rechecks
  current business state before it changes durable state or publishes, and
  takes business locks when that check and the effect must commit atomically.
- After each committed write of an Action condition source, Dex adds newly
  matching permissions to the Flow run's permission history. The history only
  grows: later state changes and removed or renamed permissions do not clear
  it. Do not add locks only to maintain it.
- A changed Action definition applies on the next condition-source write or
  in a new Flow; treat it as a stable contract for open Flows.
- Permission history is discovery data. It never proves current eligibility
  or caller authorization; the trusted application boundary decides who may
  invoke the RPC.
- An RPC that requests provider work validates and commits application
  state, then returns a movement to the Step that does that work, such as a
  Connector Step. It never calls the provider.

When the user chose Dex Web, [Dex Web](dex-web-v2.md#actions-permissions-and-work-queue)
has how its Work Queue uses this history.

## Effects and waits

- On the product route, external effects run only in `Execute`. `WaitFor`
  may make a read-only, idempotent call, such as reading a deadline for a
  Timer; its only Dex writes are Step execution local values.
- Route a deterministic, non-retryable condition from `Execute` to the
  failure Step with an ordinary decision. Use force-fail (`dex.ForceFail` in
  Go) only when the whole Flow must end at once. Return errors only for
  provider errors the application treats as retryable.

## Workers

Follow the language's Worker lifecycle rules. Every Worker is a pull Worker.

- Set the Server address on both the Worker and the Client; there is no
  Worker address.
- Start the Worker without blocking the process's other work, gate startup
  on a bounded wait for pull registration, and keep handling start errors.
  In Go, run `Worker.Start` on a goroutine and wait with
  `WaitPullRegistered(ctx)`.
- Readiness combines the Worker's pull registration state with the
  application's own health. Readiness stays latched while stopping, so mark
  shutdown separately.
- Start replacement Workers and wait for their registration before you stop
  old ones. When a release adds a Step type or RPC name, start the new
  Workers first, and keep old logic compatible for names old Workers still
  register.
- With Server authentication on, set a credential on both the Client and the
  Worker.

The language's Workers reference, such as the
[Go Worker reference](https://docs.superdurable.io/reference/go/workers),
has the options, defaults, and capacity rules.

## Connectors

For each external system the user chose a released Connector for, follow
[Connector architecture](connector-architecture.md) before you write its
integration code.

## Application API contract

The application's own UI and other callers reach the Flows through the
application's HTTP API. Design it in the same pass as the Flow and any
Connector boundaries. Map each operation to a Flow start, a typed RPC, a
query, or confirmed ingress. Define authentication and permission
enforcement, idempotency, asynchronous status, validation, response and error
shapes, retry, and terminal outcomes.

- The contract describes the business boundary. It never exposes Dex Steps,
  Channels, Attributes, connection credentials, or other execution internals.
- Write it as an OpenAPI document, or in the project's existing contract
  format.
- Generate the backend's server interfaces from it before you implement
  handlers, and a TypeScript client when the application has a frontend. The
  backend implements the generated interfaces.
- Never hand-write parallel transport types or hand-edit generated code.
  Follow the project's convention for committing or regenerating it.

Add only the operations the user's UI or a confirmed caller needs. With no UI
of its own and no caller, the application ships the Worker alone. With the
user's own UI, follow [UI workflow](ui-workflow.md); do not resume dynamic
frontend work while the Flow, Connector, and application boundary are being
implemented.

## Local Dex stack

Show Dex Web early. As soon as a Flow source first renders with
`dexcli visualize --json`, even with warnings:

1. Render every Flow file into one persistent definition directory:
   `dexcli visualize path/to/flow-source --json --out DIRECTORY/<flow-name>`.
2. Start one long-lived `dexcli dev` in the background, on stable ports with
   persistent state. Pass that directory with `--flow-rendering-dir`, and any
   local Connector override a Connector change needs.
3. Give the user the Dex Web URL right away.
4. Start the application Worker against that stack as soon as it compiles.

Keep that stack running for the rest of the task. Re-render the graphs after
each Flow change; restart the stack only when Dex Web does not pick up the
change. `dexcli dev` binds the next free port when a default is taken and
prints the addresses it chose; point the Worker and later CLI commands at
them. Run automated tests on their own stacks, with free ports and temporary
state, so they never disturb the user's stack.
