# Build, verify, and hand off

Report source readiness and real business acceptance separately. A source
gate never proves business execution, and a missing test service is never a
pass. Report only observed deployment commands, URLs, identities, and
results.

## Implementation loop

- Use the project's own commands; do not invent missing targets.
- In a fresh checkout, restore locked dependencies first, such as `npm ci`
  for a frontend. A missing generator executable needs restoration, not
  repeated builds or an upgrade.
- Change the API contract source, then regenerate; never hand-edit generated
  code. Keep generated build output ignored and uncommitted. Generate API
  packages before resolving their imports, such as with `go mod tidy`.
- Replace starter or sample Flows, Steps, RPCs, and registrations with the
  first business feature. Keep unrelated business Flows and tests of an
  existing application.
- Keep manifests, lockfiles, toolchain, `dexcli` pairing, and generators
  unless the user asked for the change.
- Run focused checks after each edit batch. When the host commit tool runs
  the full source gate, do not repeat it right before handoff.

## Source gate

Keep one project command that:

1. regenerates the application API code, when there is an API;
2. renders every Flow source file that `dexcli` analyzes to FDG 2.0 and fails
   unless each is `valid: true` (see
   [FDG authoring](fdg-authoring.md#focused-verification));
3. runs the project's format, lint, type check, and build commands;
4. builds the production backend and frontend.

After an API change, build the frontend too; a backend build does not prove
its generated imports exist. A Managed Dex App keeps its required API
contract and checks.

## Tests: real dependencies or none

Add test suites, mocks, fixtures, or test dependencies only when the user
asks or the project already has tests. Fakes may test the application's own
branch logic. Claims about Dex durability, retries, or provider behavior need
the real Server and provider; otherwise record them as unverified, and a
requested test of them stays incomplete. Connector-library verification keeps
its own rules.

Checked source can be handed off without a private Connector key or a test
stack: record real execution as pending. Fix every source-gate failure
before handoff.

## Local verification with dexcli dev

Show Dex Web early. Start the stack as soon as a Flow source first renders
with `dexcli visualize --json`, even with warnings, and keep it running for
the rest of the task.

1. Render every Flow into one persistent definition directory
   (`--out DIRECTORY/<flow-name>`). Start one long-lived `dexcli dev` in the
   background on stable ports with persistent state. Pass that directory with
   `--flow-rendering-dir`, and any local Connector override a Connector
   change needs. Give the user the Dex Web URL right away, and again at
   handoff.
2. Run the Worker against the addresses `dexcli dev` printed, as soon as it
   compiles; it binds the next free port when a default is taken.
3. Re-render after each Flow change and confirm each Flow type shows its
   graph in Dex Web. Restart the stack only when Dex Web does not pick up
   the change.
4. With released Connectors, configure each connection in Dex Web
   **Connectors** and start the application with the command Dex Web shows.
5. Start Runs through the real entry point: the application API, a Connector
   Trigger, Dex Web **Start Flow**, or `dexcli flow start`.
6. Exercise each API operation, wait, Timer, retry, and terminal outcome.
   With Dex Web, also exercise **Working as** discovery, each Action, and
   each editable field.
7. Diagnose with Dex Web and read-only `dexcli flow` commands. Record the
   observed Flow IDs, Run IDs, and the run attempt after any time travel.

Run automated tests on their own stacks, with free ports and temporary
state, so they never disturb the user's stack.

## Optional correctness checks

Before handoff, offer the user two optional checks, without pressing them:

- Static lock check: `dexcli visualize` warns about missing or unresolved
  required locks and Attribute writes that may lose updates. See
  [Declared lock requirements](https://docs.superdurable.io/reference/web/flow-visualization#declared-lock-requirements).
- Lost-result test run: `dexcli dev` can drop finished Step and RPC results,
  so a Step reruns as after a Worker crash and an RPC caller sees a failure.
  Rerun the journeys and requested tests against it, and check that each
  Flow reaches the same result, each external effect happens once, and a
  rerun Step sees correct state. See
  [Worker result loss injection](https://docs.superdurable.io/reference/server/configuration#dev-worker-result-loss).

## Durable verification

This list guides requested runtime acceptance; it does not ask for test
scaffolding. Use the local stack and real Worker whenever behavior crosses a
Client, Worker, wait, RPC, Channel, Timer, Stream, retry, provider, or
process boundary. Poll with deadlines, never fixed sleeps. Report Flow IDs
and status on failure, and never skip a failing check. Follow the
[testing](core/testing.md) and read-after-write rules.

Cover what applies:

- start and typed terminal output;
- duplicate start and request behavior, with reconciliation reads only in
  error branches;
- durable waits and Worker replacement;
- Worker startup registration, readiness, drain on stop, and idempotency
  under at-least-once delivery;
- with Server authentication: each component's credentials, rejected missing
  credentials, and Web port protection;
- Action eligibility, a valid Action, a duplicate or late Action, and
  rejection after the Flow ends;
- role-to-permission mapping, unauthorized Action rejection, and
  multi-permission work discovery;
- concurrent Action-source writes, and permission history after state
  changes and completion;
- retry and exhausted-retry recovery;
- provider idempotency and unknown-outcome reconciliation;
- Summary and Display reads before, during, and after completion;
- entity reads after the Flow closes;
- Connector Trigger routing to Flows and RPCs, with correlation;
- Connector Steps: the happy path and each wired branch, with the Connector
  mock package's default answers;
- RPC-to-Connector-Step routing;
- the application against any local Connector override, plus that package's
  own tests;
- each API operation and retained webhook through the real Worker; for each
  webhook the application receives itself, an invalid signature writes
  nothing and a repeated provider event ID takes effect once;
- for external storage: its authority boundary, lag, retry, outage, and
  reconciliation; for an Attribute Store row-key template, the Flow ID to
  key mapping and a non-matching ID.

## Package Flow definitions

Dex Web reads FDG JSON, not source. Produce it with one project command that
runs `dexcli visualize SOURCE --json --out DIRECTORY/<flow-name>` on every
Flow source file and fails unless each is `valid: true`. Never ship a partial
graph. Regenerate after every Flow change and `dexcli` upgrade.

Ship the validated files with the Worker build; the Worker publishes them to
the Server at startup, or a deployment script publishes them with `dexcli`.
A Dex Web definition directory file overrides the Server's definition for
its Flow type. After deploying, confirm that Designs lists every Flow type
with its graph. See the
[Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization#definition-sources)
and the SDK's Workers reference, such as
[Go](https://docs.superdurable.io/reference/go/workers#flow-definitions).

## Deployment, only when requested

- Run the Dex Server (server-zd), and Dex Web as [Dex Web](dex-web-v2.md)
  describes when the user chose it.
- Dex Web does not authenticate users; put it behind a trusted boundary.
- Run `dexcli version check --server ADDRESS` before deploying a Worker.
- Deployed Connector configuration comes from the project configuration
  loader, as
  [Connector architecture](connector-architecture.md#deployed-configuration-and-credential-boundary)
  describes.
- For a Server upgrade, read the server-zd release notes and the
  [Server upgrade reference](https://docs.superdurable.io/reference/server/upgrades).
  The [Server reference](https://docs.superdurable.io/reference/server/)
  covers configuration, high availability, authentication, and dispatch.

## Handoff checklist

Ensure:

- dependencies, toolchain, lockfiles, `dexcli` pairing, and commands match
  the recorded stack or a recorded user-approved deviation;
- every top-level Flow is justified by its owner, retention, independent
  waits or Timers, and lifecycle, and every SubFlow by
  [its need](core/subflow.md#when-to-use-a-subflow);
- temporary validation, failure, and expiry state cannot pollute a
  long-lived authoritative owner;
- the recorded discovery decisions hold: roles start from `admin` with
  granular Action permissions, the UI answer, the Dex Web management mapping,
  and each external system's Connector answer, capability matrix, and reuse,
  contribution, or internal-library decision;
- an API contract, when present, reproduces its generated code, and the
  backend implements the generated interfaces; only an application with no
  UI and no caller, other than a Managed Dex App, ships just its Worker;
- each webhook the application receives verifies the provider proof,
  deduplicates by provider event ID, and correlates to its Flow;
- the user's own UI uses only the generated client, its production bundle
  reproduces, and polish followed a passing real journey;
- secrets are absent from files, logs, generated values, and archives;
- each Connector Step and Trigger binding follows
  [Connector architecture](connector-architecture.md); an application with
  released Connectors starts from Dex Web's local configuration and survives
  a Dex Web restart, or the gap is a stated blocker;
- every Flow renders `valid: true` through one project command, with type
  names that match the Worker;
- tests, when present, preferably skip business Timers through the Client
  and keep real durations;
- every dependency and Connector is an exact release, with no local path,
  `go.work`, local `replace`, branch, pseudo-version, or commit in the
  production graph;
- for a deployment, credentials stay out of code and Flow state, replacement
  Workers register before old ones stop, and readiness combines registration
  with lifecycle health;
- the repository has a clean, reviewable commit.

Finish with:

- the confirmed business, UI, permission-boundary, and Connector decisions;
- implemented and verified behavior, with the local Dex Web URL;
- Connector release or contribution status;
- exact test evidence, including observed Flow IDs;
- the FDG check result;
- any unmet [code check](core/self-check.md#code-check) item;
- remaining limitations, unimplemented integrations, and release blockers;
- for a deployment, the observed Server, definition, configuration, and
  end-to-end identities.
