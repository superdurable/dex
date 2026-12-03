# Product route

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

## Topics

| Topic | Reference | Read when |
| --- | --- | --- |
| Workspace: classify the repository, choose or keep the language, install tools | [Workspace bootstrap](workspace-bootstrap.md) | The repository is empty, or the language or tools are not set |
| Discovery: actors, roles, permissions, lifecycle, Flow boundaries, storage, external systems; ask once about UI and Connectors | [Product discovery](product-discovery.md) | A business fact or choice that changes the design is missing |
| Backend: Flow design, Dex-first state, Workers, the application API contract | [Backend implementation](backend-implementation.md) | Always |
| FDG: start input, Step groups, explanations, Summary, Display, Actions | [FDG authoring](fdg-authoring.md) | Dex Web renders the Flow |
| Verify and hand off: source gate, local `dexcli dev` stack, real journeys, packaging | [Verification and handoff](verification-handoff.md) | You deliver a running application; for code only, read its [Source gate](verification-handoff.md#source-gate) |
| Managed Dex App: repository rules, checks, import, and Live for Dex Cloud | [Managed Dex App](managed-dex-app.md) | The application targets Dex Cloud |

The UI and Connectors are optional; discovery asks once about each. Most
products need their own UI; never default to Dex Web alone. Load these only
for the options the user chose:

| The user wants | Reference |
| --- | --- |
| Their own UI, which most products need | [UI workflow](ui-workflow.md) |
| Dex Web for operations and management, alone or with their own UI | [Dex Web](dex-web-v2.md) |
| A released Connector for an external system | [Connector architecture](connector-architecture.md) |

Before the workspace setup, ask whether the application runs locally only or is
imported into Dex Cloud as a Managed Dex App. A Managed Dex App starts from
the example repository instead of the workspace bootstrap and hands off with its
checks and import steps instead of `dexcli dev`. Import and publishing stay
the user's steps.

Never report compilation as provider or end-to-end success.
