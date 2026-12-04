---
name: dex-connector-contributor
description: For creating or changing official Dex connectors in superdurable/dex-connectors-library. Not for applications that only consume released connectors.
---

# Dex Connector Contributor

Route SDK work and applications that only consume released connectors to the
[Dex App Builder skill](../dex-app-builder/SKILL.md).

When a user reads the reply, run the
[Dex Skills version check](../dex-app-builder/references/core/plugin-version-check.md)
once per session, unless the session context already says
`Dex Skills lifecycle version check` with `status=current`; it never blocks the
task. Skip it in a non-interactive or scripted run.

## Resolve the checkout

Never infer the repository from the directory or folder name. Verify by Git
remote that it is `superdurable/dex-connectors-library` or a GitHub fork
whose parent is it.

By default `origin` is the user's verified fork and `upstream` the official
repository. Never guess the user's GitHub identity. Get explicit
authorization before creating a fork, changing a remote, pushing, or opening
a pull request, unless the user requested that exact action. Use an official
maintainer branch only with verified push access and the user's explicit
choice.

## Hand off to repository authority

In the checkout:

1. Read its `AGENTS.md` and any host-native repository instructions
   completely, then the `docs/` files and module README they select.
2. When the change touches Dex application semantics, read the
   [Dex App Builder skill](../dex-app-builder/SKILL.md) completely and follow its
   SDK-only route: the Core and Go references, the Python or TypeScript
   reference for a package in that language, and the
   [read-after-write](../dex-app-builder/references/core/client.md#read-after-write)
   rules for writes followed by reads.
3. The checkout's current rules, commands, examples, acceptance criteria,
   and pull-request template are the only connector-authoring authority,
   including the rule that Go is the required reference implementation and
   optional Python and TypeScript packages, which may implement a subset,
   replay its conformance scenarios.
