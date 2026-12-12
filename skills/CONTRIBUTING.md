# Contributing

The source of truth is [superdurable/dex `skills/`](https://github.com/superdurable/dex/tree/main/skills).
Contribute there; the `superdurable/dex-skills` mirror accepts no pull requests.
Dex runs the validators in [Skills CI](https://github.com/superdurable/dex/blob/main/.github/workflows/skills-ci.yml).

This repository publishes one plugin with three root-level skills:

- `dex-app-builder` owns every Dex rule once: the business-first product
  workflow with its stricter backend constraints, the SDK-only route, and the
  Core and language references.
- `dex-connector-contributor` is the thin bootstrap for official
  connector-library work. It resolves the checkout and then follows that
  repository's rules, while linking to `dex-app-builder` Core/Go when needed.
- `dex-sdk` is a transition skill for explicit invocation only. It tells the
  agent to load `dex-app-builder` and holds no rules. A later release removes
  it.

Keep every retained reference reachable from its skill entrypoint. Connector
Contributor intentionally has no supporting references because the target
repository owns that guidance. Do not add a `plugins/` wrapper, a backend
companion skill, or duplicated Core/Go handbooks.

## Skill content

The Skills are the coding-agent version of Dex's stable docs layer. They state
the concepts and patterns of the docs Concepts, Components, and Design pattern
pages, plus the design-relevant facts that the docs keep in the Developer
reference, written as mental models, decision tables, rules, anti-patterns, code
skeletons, and checklists. Each rule must be complete without its links.

Skills state design-relevant Dex facts inline, including stable behavior
tables and defaults. Ask one question of each fact: without it, would an agent
design wrongly? If yes, state it in the Skills. A stated default gives its
value, what happens when a design exceeds it, and the recommended action, and
links the Developer reference page that holds the current value. Per-language
API names, signatures, parameter details, version differences, and
configuration that does not change a design belong in SDK doc comments or the
versioned docs Developer reference. Skills contain no Dex version numbers and
no release-tag pins. They link only to the Developer reference and to
`examples/`, never to the Concepts, Components, or Design pattern pages.

Change the Skills only when a stable programming rule, a Primitive concept or
relation, a Component, a design pattern, or a design-relevant fact changes. Update the matching docs
pages in the same pull request, or state in the pull request why they need no
change. A skills change does not wait for a Dex release. A Dex release that
changes a design-relevant fact, such as a behavior table, a default, or a
limit stated in the Skills, updates the Skills; other releases do not.

The Skills hold design-relevant facts, design patterns, and very few hard
rules. Edge-case semantics that change a design, such as the order of waiters
and locks or cancellation and close corner cases, may be stated inline. UI and
feature details, and edge cases that do not change a design, belong in the
Developer reference. Link to that reference instead of restating them.

## Keep skills and docs in step

`doc-map.yaml` maps each skills file to the docs pages that hold the same
stable knowledge. Each `mappings` entry names one skills file, relative to
this directory, and the English docs pages under `docs/content/concepts/`,
`docs/content/components/`, or `docs/content/design-patterns/` that it
mirrors. The `unmapped` list
classifies files that have no counterpart. Every Markdown file in the three
skills and every page in those three docs folders must be mapped or unmapped, so
a new file needs an explicit decision. An empty map fails.
Check Gate CI fails a pull request that changes a mapped file on one side but
none of its counterparts. When the other side really needs no change, add this
line to the pull request description. Editing the description re-runs Check
Gate CI, which fetches the current description each time it runs:

```text
doc-map: no change needed: <reason>
```

Keep the map current when you add, move, or delete a mapped file. The check
also pairs changes through the base branch's mappings, so removing an entry
does not skip its check in the same pull request.

## Links and boundaries

`script/check-package.py` enforces the content rules that a reviewer would
otherwise miss:

- Local links and heading anchors resolve inside the three skill
  directories, and every file is reachable from its `SKILL.md`.
- External links go only to the docs Developer reference
  (`https://docs.superdurable.io/reference/...`, latest version only) and to
  `examples/` on the `main` branch of `superdurable/dex`. No link pins a
  release tag or commit.
- Link examples that show a mechanism, such as primitives, patterns,
  configuration, and tests. Do not link product examples under
  `examples/*/products/`, which carry business logic.
- A few narrow exceptions cover destinations the Developer reference cannot
  replace. Each one is listed with its reason in
  `ALLOWED_EXTERNAL_URL_EXCEPTIONS` in `script/check-package.py`: the
  Connector catalog file, the Connector library root, its examples and
  READMEs on `main`, the `superdurable/dex-skills` repository named in the
  update notice, and its latest-release API used by the version check. Add an
  exception only when no Developer reference page or example can serve.
- Skill content names no product built on Dex, no retired workflow rollover
  controls, and no Temporal or Cadence backend term or mechanism, such as
  Signals, Queries, and Updates or workflow history.
- Skill content has no Dex version numbers, release tags, or dependency pins,
  including Developer reference notes such as "Since 1.35".
  Standards and toolchain versions, such as FDG 2.0 or Node 22, are allowed.

It does not check exact file lists or sentences.

## Public product boundary

Dex Skills is public Dex material and contains no information about any
product built on Dex (no product names, template contracts or platform
concepts). Guidance covers only the Dex SDKs, `dexcli` including `dexcli dev`,
Dex Server, Dex Web, the FDG analyzer, and the official connectors. Keep
platform-specific guidance for a product built on Dex in that product's own
repository.

## Validate a change

Run from this directory:

```bash
python3 script/check-package.py
python3 script/check-doc-map.py
python3 -m unittest discover -s test -p 'test_*.py'
node --test test/version-check.test.mjs
python3 /path/to/skill-creator/scripts/quick_validate.py dex-app-builder
python3 /path/to/skill-creator/scripts/quick_validate.py dex-connector-contributor
```

`quick_validate.py` rejects the `disable-model-invocation` key, which the
transition skill `dex-sdk` needs so Claude Code, Antigravity, and Cursor load
it only on explicit invocation. `check-package.py` validates `dex-sdk` instead.

`check-doc-map.py` needs the Dex checkout because it reads `docs/content/`.
Without arguments it validates the map. Skills CI runs only the checks that
depend on the commit. Check Gate CI runs `check-doc-map.py` with `--base-ref`
and `--pr-body-file` to enforce the doc-map pairing, and the Dex
`script/release/changelog_fragments.py check-pr` to enforce the release
files. Both use the pull request description it fetches from GitHub when it
runs, so a stale Skills CI run cannot approve a description. A manual dispatch
of Check Gate CI runs only the non-PR checks and validates no pull request
description. To run the description checks locally, pass a base such as
`--base-ref origin/main` and a file with the description.

Also validate the Codex, Claude Code, Antigravity, and Cursor manifests with
their current client tooling, such as `agy plugin validate .` for Antigravity,
and smoke-test that one plugin install exposes exactly the three expected
skills. For Antigravity, `agy plugin list --json` after a local
`agy plugin install .` must list the three skills and the `dex-version-check`
hook. Confirm Connector Contributor resolves the sibling
`dex-app-builder` Go handbook without copied references, that an explicit
`dex-sdk` invocation loads `dex-app-builder`, and that Connector
Contributor routes implementation and acceptance to the target repository's
current instructions.

## Version and release

Source skills link to Dex examples on `main`. When Dex syncs the skills mirror,
it pins those links to the synced Dex commit so readers see examples from the
same snapshot as their installed skills.

A stable content change adds a change-log fragment in the Dex repository: a
rule, a Primitive concept or relation, a Component, a design pattern, a
design-relevant fact (a behavior table, a default, or a limit stated in the
skills), skill routing, or packaging. Create it from the Dex checkout:

```bash
python3 script/release/changelog_fragments.py new skills --bump patch
```

Every skills upgrade needs the owner's confirmation first. The owner is
`longquanzheng` on GitHub. Confirm before you add a fragment, and confirm its
bump level. Confirm before each run of **Prepare skills release** and before
each merge of a skills release-prep pull request.

Write the change-log bullets in the new `changelog.d/skills/` file. Keep them
short. Its `bump` sets the release level:

- `patch` for corrections to an existing rule or concept.
- `minor` for new product workflows, languages, patterns, or other
  backward-compatible capabilities.
- `major` for incompatible plugin or skill identity changes.

A typo, link, or wording-only change needs no fragment. The mirror publishes
the whole `skills/` tree, so Check Gate CI requires a fragment for any change
under `skills/` other than the release files and `CHANGELOG-0.x.md`, unless
the pull request description contains this line:

```text
skills-release: no bump needed: <reason>
```

Never edit `VERSION`, `dex-app-builder/VERSION`, the plugin and marketplace
manifests, or `CHANGELOG.md` by hand. Check Gate CI rejects such an edit
outside a release-prep pull request, unless the description contains a line
`changelog: correction: <reason>`. The 0.x release notes are archived in
`CHANGELOG-0.x.md`.

To release, the owner runs **Prepare skills release** in the Dex GitHub
Actions, or runs this on a fresh branch from Dex `main`. The workflow fails
for anyone else who dispatches it:

```bash
python3 script/release/changelog_fragments.py prepare skills --date <YYYY-MM-DD>
```

It bumps `VERSION` by the largest fragment bump and writes that version into
`dex-app-builder/VERSION` and every manifest that supports one. It adds the
`CHANGELOG.md` entry and deletes the fragments. The workflow pushes a new
`release-prep/skills-v<version>-<run ID>-<attempt>` branch on every run. Open its pull
request with the `release-prep` label. Check Gate CI repeats the assembly on the base and
requires the same files.

When that pull request lands on Dex `main`, the `VERSION` change syncs the
package to the mirror. The mirror's Release workflow validates it and creates
`v<version>` from the matching changelog section. If the tag already exists,
the workflow skips release creation. Other skills changes reach the mirror
with the next release, or with a manual run of **Mirror Dex skills**. That run
refuses while `changelog.d/skills/` holds a fragment, because the fragment's
change would ship under the current version. Prepare a release first.
