# Stage 0: workspace, language, and local tooling

Inspect the repository before you select a language, create manifests, or
install dependencies. A repository with no application source or build
manifests is effectively empty; a README, license, or editor configuration
does not count. Never assume a fixed skill filesystem path, and never add a
skill submodule or floating skill branch to the application repository.

## Choose the language

Pick the backend language in this order:

1. An existing application keeps its language and toolchain.
2. Otherwise, use the language or team stack the user names.
3. Otherwise, use TypeScript. Say once, in the first implementation update,
   that another language is fine.

## Existing application

Keep the application's structure, language, manifests, lockfiles, Dex SDK
and `dexcli` versions, generators, and declared build, generation, and run
commands. Change a dependency only when the user asks or a recorded
compatibility rule requires it, and explain the verification consequence
first.

## Effectively empty repository

1. Install `dexcli`, for example `brew install superdurable/tap/dexcli`, and
   run `dexcli version`.
2. Create the project with the language's package manager. Add the Dex SDK
   at the exact newest stable release that pairs with the installed `dexcli`
   and the target Server; the
   [Developer reference](https://docs.superdurable.io/reference/) has the
   package name and compatibility matrix. Never copy versions from another
   project or use a branch, pseudo-version, or commit.
3. Follow the [SDK reference routing](../SKILL.md#load-references) for the
   Registry, Worker, Client, and first vertical slice.
4. Put each Flow in its own domain-named source file. Add one Registry for
   all Flows and one Worker entry point. Add an application HTTP server when
   a UI, caller, or integration ingress needs the application API, and a
   separate frontend directory when the user wants their own UI.
5. Record the project's commands for FDG rendering, code generation, checks,
   builds, tests, and local runs in its README or build file.

In the first implementation update, name the language, Dex SDK release, and
`dexcli` release. If a release cannot be resolved or verified, report the
blocker; never fall back to an unreleased dependency.

## Pair the SDK and the CLI

FDG rendering uses the `dexcli` on `PATH`, and its analyzer must name Flow
and Step types as the Worker's SDK registers them. Pair `dexcli` with the
project's SDK release; when graph and Worker names differ, fix the pairing,
never add type-name overrides. When upgrading the global CLI would break
other projects, put a project-local `dexcli` first on `PATH`.

Before a Worker connects to a non-local Server, run
`dexcli version check --server ADDRESS`; it fails when the SDK and Server
protocols do not overlap.

## Worker and access topology

Workers only open outbound connections, so set the Server address on the
Worker and the Client; there is no Worker address. The Worker lifecycle
rules are in [application.md](core/application.md).

With Server authentication on, configure a credential separately on the
Client, the Worker, `dexcli`, and Dex Web. Dex Web's credential does not
authenticate Web users, so protect the Web port separately. The
[Server authentication reference](https://docs.superdurable.io/reference/server/authentication)
lists the credential kinds.
