---
name: dex-connector-contributor
description: Bootstrap for creating or modifying official Superdurable Dex connectors, operations, Triggers, and configuration UI units in superdurable/dex-connectors-library. Use for standalone connector-library work and when dex-app-builder routes a confirmed connector gap here. Not for applications that only consume released connectors.
---

# Dex Connector Contributor

Enter a verified official Connector library checkout, load its rules, and let
that repository own the contribution workflow. Route SDK work and
applications that only consume released connectors to the
[Dex App Builder skill](../dex-app-builder/SKILL.md).

Once per session, run the
[Dex Skills version check](../dex-app-builder/references/core/plugin-version-check.md);
it never blocks the task.

## Resolve the checkout

Never infer the repository from the directory or folder name. Verify by Git
remote that it is `superdurable/dex-connectors-library` or a GitHub fork
whose parent is it. Prefer a clean existing checkout no other task uses;
otherwise create an isolated checkout without changing an in-use clone.

By default `origin` is the user's verified fork and `upstream` the official
repository. Never guess the user's GitHub identity. Get explicit
authorization before creating a fork, changing a remote, pushing, or opening
a pull request, unless the user requested that exact action. Use an official
maintainer branch only with verified push access and the user's explicit
choice.

Before implementing, report the checkout path and the remote identity that
verified it.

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

If the checkout or its instructions cannot be verified, stop before
implementation and report the blocker.
