# Dex Web for operations and management

Load this when the user wants Dex Web, the optional operator UI, to operate
and manage the application, alone or next to their own UI. It holds the rules
an application follows so Dex Web can manage it. The
[Dex Web reference](https://docs.superdurable.io/reference/web/dex-web) has
the flags, defaults, image details, page behavior, release status, and `/api`
contracts. [FDG authoring](fdg-authoring.md) has the directive syntax and the
language rule.

## How Dex Web runs

- `dexcli dev` starts server-zd and an embedded Dex Web locally.
- A deployment runs the standalone `dex-web` binary or the pinned release tag
  of the `superdurable/dex-web` image as its own process next to the Dex
  Server. Neither starts the other.
- Dex Web reads Flow Definition Graph (FDG) JSON files from a definition
  directory, not application source.
- Every setting is a flag or an environment variable; there is no YAML file.
- With Server authentication on, Dex Web needs its own FlowService
  credential. It does not authenticate Web users.
- Dex Web neither authenticates users nor enforces authorization. Run it
  behind a trusted boundary that authenticates users, maps roles to
  permissions, and limits which permissions it sends. Never expose Dex Web or
  the FlowService API to the public Internet.

## How Dex Web derives the management UI

Model one business record as one Run.

| Dex Web surface | Comes from |
| --- | --- |
| List and search columns | indexed Attributes |
| Extra read-only list fields | `GetDexSummary` |
| Run detail fields and UI slots | `GetDexDisplay` |
| Simple field edits | editable scalar fields in `GetDexDisplay` |
| Buttons and forms | Action RPCs: label, typed input, condition, one permission |
| Work Queue | Action permission history |
| Start Flow form | the input type of the Flow's start Step |
| Timeline and Flow canvas | Step groups and explanations, waits, history |

Dex Web loads only a bounded window of recent history. Show a long-running
process's progress in Display fields, not through the execution graph.

When the user uses Dex Web, design these contracts for the management needs
it covers, and keep those needs out of the user's own UI unless asked.

## Actions, permissions, and Work Queue

An Action is a typed RPC with Action metadata and exactly one permission,
a lowercase domain key such as `refund.manage`. See
[FDG authoring](fdg-authoring.md#actions-and-input).

- Each Action is a button and a typed form, shown while its condition holds.
- Start with one `admin` role for trusted operators. Add a role only when a
  separately authenticated group needs a different view or set of
  operations, never one per actor, stage, Action, or permission. A requester
  or external system is an actor, not a role.
- Keep Action permissions granular even when `admin` holds them all.
- After each committed write of an Action condition source, Dex adds newly
  matching permissions to the Run's permission history. It only grows:
  later state changes and removed or renamed permissions do not clear it.
  Do not add locks only to maintain it.
- A changed Action definition applies at the next condition-source write or
  in a new Flow. Treat it as a stable contract for open Flows.
- Work Queue matches a Run whose history contains any requested permission:
  an Action is or was available. Opening the Run rechecks eligibility.
- Permission history and **Working as** are discovery, not authorization.
  **Working as** filters work by one permission; it authenticates no one and
  grants nothing. Dex Web's permission check reads the list from the request.
  The trusted application boundary decides who may invoke an RPC.

## Start Flow

- Dex Web offers **Start Flow** when the definition has a supported typed
  start schema. The operator enters a Flow ID and the typed input. Model the
  input as [FDG authoring](fdg-authoring.md#start-input) says.
- Dex Web derives whether to skip `WaitFor` from the validated graph. Never
  add a dummy `WaitFor` to an execute-only Step to work around start
  admission. Check the graph, source, Server, and Worker registration.
- Each start gets a new request ID and the default ID reuse policy, so a
  second submission of the same Flow ID is rejected; that is not a recovery
  path. After an uncertain start, read the Flow ID with `dexcli flow summary`
  before you submit again. A different Flow ID is a different business
  operation.
- Start Flow sends the FDG's Flow and Step type names, which must match the
  Worker's registrations. Fix a mismatch by pairing `dexcli` with the SDK,
  not with type-name overrides.
- Connector Trigger applications still accept through the real Trigger.

## Local Connector setup

Dex Web configures Connector connections only in loopback `dexcli dev`, under
**Connectors**. A deployed Dex Web has no Connector setup, OAuth, or
credential storage. See [Connector
architecture](connector-architecture.md#local-development-configuration).

## QR capture

A user-sourced string Action input may add `capture:qr-code`, the only
capture value, to its `dex:input`. Dex Web adds a scanner next to the text
input; manual entry, paste, and keyboard scanners keep working. Camera access
needs HTTPS or localhost, and an embedding host must allow the camera in its
Permissions Policy. Scanning grants no permission, satisfies no condition,
validates no business value, and does not bypass the RPC.

## Diagnose a Run in Dex Web

- Read the Step's routing and pending reason before you change Worker
  configuration.
- A Step waiting for a Worker needs a Worker that registers that Step type. A
  Step waiting for locks is blocked by another lock holder.
- After an authorized time travel, the Run ID stays and a new run attempt
  starts. Record both in evidence.
- The [Dex Web debugging guide](https://docs.superdurable.io/reference/web/debugging)
  has the read-only workflow and evidence commands.

## Source layout and validation

Keep each Flow's definitions, Action handlers, views, and directives in one
source file, as [FDG authoring](fdg-authoring.md#file-and-registration-boundaries)
says. Validate every Flow file with the
[FDG check](fdg-authoring.md#focused-verification), keep local renderings in
the stack's definition directory, and package them for a deployed Dex Web as
[FDG authoring](fdg-authoring.md#package-flow-definitions) describes.
