# Product route

Read this before Stage 0. Then continue with
[SKILL.md](../SKILL.md#mental-model) from Mental model on.

## Delivery

Build the smallest coherent Dex product that satisfies the request. A clear
build request authorizes its stated UI and routine engineering choices; do
not turn discovery, design, wireframes, or source checks into approval gates.
Ask only for missing business facts, access, or consequential choices. The
request is done only when every requested deliverable exists; never hand
back part of it only described. Pause only the part that depends on a
missing business fact, access, a required approval, an open consequential
decision, or an API you cannot verify in the installed package. Name what is
missing and finish the rest.

## The workflow

The product route builds the backend: the Flows, their Dex state, the
Workers, and the application API that the UI or callers use. Read only the
sections the next decision needs. Record decisions in the application's own
documentation and do not reread a reference once its facts are recorded.

| Stage | Goal | Reference | Read when |
| --- | --- | --- | --- |
| 0. Workspace | Classify the repository, choose or keep the language, install tools | [Workspace bootstrap](workspace-bootstrap.md) | The repository is empty, or the language or tools are not set |
| 1. Discovery | Actors, roles, permissions, lifecycle, Flow boundaries, storage, external systems; ask once about UI and Connectors | [Product discovery](product-discovery.md) | A business fact or choice that changes the design is missing |
| 2. Backend | Flow design, Dex-first state, Workers, the application API contract when a UI or caller needs one | [Backend implementation](backend-implementation.md) | Always |
| 2a. FDG | Start input, Step groups, explanations, Summary, Display, Actions, diagnostics | [FDG authoring](fdg-authoring.md) | Dex Web renders the Flow |
| 3. Verify and hand off | Source gate, local `dexcli dev` stack, real journeys, packaging, handoff | [Verification and handoff](verification-handoff.md) | You deliver a running application; for code only, read its [Source gate](verification-handoff.md#source-gate) |
| 3'. Managed Dex App | Repository rules, checks, import, and Live for Dex Cloud | [Managed Dex App](managed-dex-app.md) | The application targets Dex Cloud |

The UI and Connectors are optional; discovery asks once about each. Load
these only for the options the user chose:

| The user wants | Reference |
| --- | --- |
| Their own UI, which most products need | [UI workflow](ui-workflow.md) |
| Dex Web for operations and management, alone or with their own UI | [Dex Web](dex-web-v2.md) |
| A released Connector for an external system | [Connector architecture](connector-architecture.md) |

Before Stage 0, ask whether the application runs locally only or is
imported into Dex Cloud as a Managed Dex App. A Managed Dex App starts from
the example repository instead of Stage 0's bootstrap and hands off with its
checks and import steps instead of `dexcli dev`. Import and publishing stay
the user's steps.

Never report compilation as provider or end-to-end success.

## Product constraints

These product choices add to the Dex facts, Must rules, and patterns in
[SKILL.md](../SKILL.md#facts).

- **One backend language, chosen in Stage 0**: an existing application's
  language, else the one the user names, else TypeScript. Go, Python,
  TypeScript, Java, and Rust are equal choices. Add a Worker in a second
  language only for a Flow whose required library exists only there.
- **Strict FDG 2.0.** Use only the `dex:` directives and options that the
  [Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization)
  lists for the application's language, and skip a capability it does not
  list. Never invent syntax or ask the user to switch languages for it. Give
  each local Step its `dex:group` and `dex:explanation` directives.
- **The UI is the user's choice.** Most products need their own UI; Dex Web
  can serve operations and management, alone or next to it. Never default to
  Dex Web alone, and never ask for a Dex Web gap before building the user's
  UI. When the user also uses Dex Web, leave its Runs, Work Queue, Actions,
  edits, history, and diagnostics to it unless the user asks for them in
  their own UI. Locally, `dexcli dev` always serves Dex Web.
- **Dex is the default store.** Keep new process state in Attributes and
  AttributeMaps. Use another store only when another system already owns the
  fact, or Dex's model does not fit an access pattern or scale need; name one
  owner per fact. No speculative database, projection, or cache.
