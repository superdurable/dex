# Change-log fragments

A pull request never edits a version file or the head of a change log. It adds
one fragment file here instead. A release-prep pull request assembles the
fragments into the release entry and deletes them. Each fragment has a unique
name, so concurrent pull requests do not conflict.

## Targets

| Directory | Release files |
| --- | --- |
| `skills/` | `skills/CHANGELOG.md`, `skills/VERSION`, `skills/dex-app-builder/VERSION`, and the plugin and marketplace manifests |
| `go/`, `java/`, `python/`, `rust/`, `typescript/`, `web/`, `cli/`, `server/`, `agents/` | `docs/reference/<target>/changelog.mdx` |
| `agents-packages/` | `agents/CHANGELOG.md` |

A release component names the targets it releases. Each is its target, except
`agents`, which releases both `agents/` and `agents-packages/`.

## Add a fragment

```bash
python3 script/release/changelog_fragments.py new skills --bump patch
```

The command prints the new path, such as
`changelog.d/skills/join-helper-3fa9c1.md`. Write the change-log bullets
below its front matter:

```markdown
---
bump: patch
---
- Correct the ID reuse table in `dex-sdk` `flow.md`: ...
```

- `bump` is `patch`, `minor`, or `major`. See `skills/CONTRIBUTING.md`.
- The body is one or more `- ` bullets. Indent continuation lines. Do not add
  headings; the release adds them.
- A name is `<slug>-<6 lowercase hex digits>.md`.

A component change takes a section instead of a bump:

```bash
python3 script/release/changelog_fragments.py new go --section Fixed
```

```markdown
---
section: Fixed
---
- The **Join** documentation no longer ... [API reference](pathname:///api/go/latest/dex/#type-join).
```

- `section` is `Breaking`, `Added`, `Changed`, `Deprecated`, or `Fixed`.
  `agents-packages` may also name a topic, such as `Dex MCP conventions`.
- Fragments for the docs change logs follow the docs prose rules: **bold**
  for identifiers, no inline backticks, and no braces or `<`.
- Each bullet in a new fragment can contain up to 300 characters, or 500 in
  Breaking. The limit counts Markdown characters, including link targets,
  and treats a wrapped line break as one space. Start with what changed and
  link to a reference page for details.
- A change that ships in several components adds one fragment per target.

Check a fragment with `python3 script/release/changelog_fragments.py lint`.

## Release

The release cutter prepares each release in its own pull request from a fresh
`origin/main` branch:

```bash
python3 script/release/changelog_fragments.py prepare skills --date <YYYY-MM-DD>
```

The **Prepare skills release** workflow does the same and pushes a new
`release-prep/skills-v<version>-<run ID>-<attempt>` branch on every run.

Open the pull request with the `release-prep` label. Check Gate CI reads the
version and date from the new entry, runs the same assembly on the base, and
requires identical files. When a fragment lands on main first, the check fails
and prints the command to prepare again.

Components take the release version and may share one pull request:

```bash
python3 script/release/changelog_fragments.py prepare go,java,python,rust,typescript,web,cli --version 1.45.0 --date <YYYY-MM-DD>
```

- Each SDK, cli, web, and agents docs release gets its own dated section under
  its minor and a row in the minor's index table. The release-prep pull request
  writes both, newest first. The row links to the section and the GitHub
  release, and counts the items in each change category.
- Each server-zd `0.1.N` gets an entry with its Released line. Each agents
  package release gets its own `agents/CHANGELOG.md` entry.
- Preparing the newest version again after a fragment lands adds the new
  items to that version and updates its index row where applicable.
- `--allow-empty` releases a component with no fragments as
  "No user-visible changes."
- A newest entry from before fragments, marked "Not released yet" or
  "Unreleased", becomes the release entry, with its items kept.
- Older release sections stay unchanged.

Merge the release-prep pull request before the tag.
`python3 script/release/changelog_fragments.py check-ready <component> <version>`
fails, and prints the prepare command, while the change log does not record
the release. **Release changed components** runs it for every selected
component before it creates any tag. The server binary and image releases
run it on the tagged commit and fail before they build, upload, or push
anything.

Dispatch **Release changed components** with a separate version input for
each component to release: `go_version`, `java_version`, `python_version`,
`rust_version`, `typescript_version`, `web_version`, `cli_version`, or
`agents_version`. Leave an input empty to skip that component, even if its
files changed. At least one version is required. The plan rejects a selected
component with no changes since its latest tag unless `allow_unchanged` is
set. It reports that override in the run summary. Selected components may
use different versions in one dispatch.

### A failed Java SDK publish

A failed Java SDK publish does not use up its version. The next release
reuses it. For example, Sonatype Central may reject the publish because the
monthly publishing limit is reached.

- **Release changed components** creates the `sdk-java/v<version>` tag and
  its GitHub Release only after **Publish Java SDK** succeeds, in the
  **Create Java SDK release** job. Other components get their tags before
  they publish, as before.
- So a failed Java publish leaves no tag. Only the Java change log on main
  records the version. To release again, prepare the same version on a fresh
  `origin/main` branch:

  ```bash
  python3 script/release/changelog_fragments.py prepare java --version <version> --date <YYYY-MM-DD>
  ```

  `prepare` asks origin for the exact tag. When origin has no
  `sdk-java/v<version>` tag and the newest Java section records the version,
  `prepare` merges the new fragments into that section and moves its date and
  index row to the new date. The heading and its docs anchor stay. Check Gate
  CI applies the same rule. When origin cannot answer, `prepare` fails. Other
  components and tagged versions never move a date. When no fragment landed
  since, add `--allow-empty` to move only the date, or keep the old date and
  skip the release-prep pull request.
- Then dispatch **Release changed components** with the same `java_version`.
  The plan accepts it because the tag does not exist.
- Before it uploads anything, **Publish Java SDK** fails when origin's
  `sdk-java/v<version>` tag names another commit, or when Maven Central
  already has the version. A rerun of an old run therefore cannot publish
  over a version that a newer run released. Once you dispatch a new run for
  the version, do not rerun the failed one.
- When the publish succeeds but **Create Java SDK release** fails, use
  **Re-run failed jobs**. It reruns only that job, which tags the run's
  commit. **Re-run all jobs** would fail instead, because Maven Central
  already has the version.
- Sometimes the publish job fails, but the version later appears in the
  [Maven Central directory](https://repo1.maven.org/maven2/io/superdurable/dex-sdk/),
  for example after a timeout once Sonatype had accepted the upload. The
  version is then used up, and no new run can publish it. Create its tag and
  release by hand at the failed run's commit, which the run page shows:

  ```bash
  python3 script/release/component_release_notes.py java <version> --output /tmp/java-release-notes.md
  gh release create sdk-java/v<version> --target <run commit SHA> --title sdk-java/v<version> --notes-file /tmp/java-release-notes.md
  ```

### The embedded Dex Web Go module

Each stable `web/vX.Y.Z` release also publishes the Go module
`github.com/superdurable/dex/web/embedded` as the tag `web/embedded/vX.Y.Z`.
The **Publish embedded Dex Web Go module** workflow builds it from the release
tag's commit:

- **Release changed components** calls it after it creates the releases.
  Releases created with `GITHUB_TOKEN` start no release-event runs, so the
  module publishes once.
- A stable `web/v*` Release published by hand starts it through the
  `released` event. A prerelease starts it when it is marked stable.
- Runs for the same version wait for each other.
- When `web/embedded/vX.Y.Z` already exists, it publishes nothing and
  succeeds. Dispatch it by hand to retry a failed run.

The module requires a released sdk-go. When web uses sdk-go code that no
`sdk-go/v*` tag contains, the workflow fails with "release sdk-go first".
Release sdk-go before such a web release, or in the same **Release changed
components** run. After such a failure, release sdk-go, then dispatch the
module workflow with the web version.

### Release notes

Each component's GitHub Release body is one line, `Change log: <URL>`.
`script/release/component_release_notes.py` checks that
`docs/reference/<component>/changelog.mdx` records the version and links to
its anchor, including for agents. For example, the body for
`server-zd/v0.1.38` is
`Change log: https://docs.superdurable.io/reference/server/changelog#v0-1-38`.

**Release changed components** writes every release this way. Write a manual
release the same way, after its release-prep pull request is merged:

```bash
python3 script/release/component_release_notes.py server 0.1.33 --output notes.md
gh release create server-zd/v0.1.33 --verify-tag --title server-zd/v0.1.33 --notes-file notes.md
```

The component is `go`, `java`, `python`, `rust`, `typescript`, `web`, `cli`,
`server`, or `agents`. Never pass `--generate-notes`. When any stable
component Release is published, the **Release notes from change logs**
workflow runs `script/release/update_release_notes.py` and sets the body to
the one-line link if needed. A failure there never blocks a publisher.

### The compatibility file

`docs/static/compatibility/server-zd.json` lists, for each supported
server-zd release, the oldest and the newest compatible release of each SDK,
dexcli, the Dex Agents packages, the Agents CLI core, and each Agents CLI
command package. The docs site serves it at
https://docs.superdurable.io/compatibility/server-zd.json, and the
Compatibility matrix and each server reference's compatibility section render
from it.

- Readers depend on the file, so it stays forward compatible. Add a field or a
  map key without raising `schemaVersion`. Raise it only for a change that
  breaks readers, such as removing, renaming, or retyping a field. The
  published schema allows unknown fields, and readers ignore them. `check`
  still rejects any field the generator does not write.
- `agentsCliCommands` keys each command package by its full published name,
  such as `@superdurable/dex-agents-claude-sdk-cli` or
  `dex-agents-claude-sdk-cli`. The generator finds the command packages in
  each agents release tag. Each listed version exists on its registry, and
  the SDK that the package itself pins works with the server. A program that
  pins a command package reads its range there, not from `agentsCli`, because
  a command package can start at a later release than the core. The schema
  does not require the field, so files written before it still validate.

- `prepare` of server, go, python, typescript, java, rust, cli, or agents
  rewrites the file from the prepared change logs, the release tags, and
  `script/release/server_zd_compatibility_rules.json`. Commit it in the
  release-prep pull request. Check Gate accepts it there. Its generatedAt
  becomes the release date only when an answer changes. `prepare` reads the
  pins of older agents releases from their tags, so fetch the tags first:
  `git fetch --tags origin`.
- The docs site publishes the file from main, so between the release-prep
  merge and the tag it can name the release being cut. Tag right after the
  merge. If a release is abandoned, revert its change-log entry, run
  `python3 script/release/server_zd_compatibility.py update`, and open the
  pull request with a `changelog: correction: <reason>` line in its
  description.
- The rules file is the only hand-maintained input: the oldest supported
  server-zd release (`oldestSupportedServerZd`), the protocol range of each
  server-zd and client release line, any minimum server-zd a client line
  needs, releases missing from one registry, and the first release of a
  command package that a registry got later than its agents release
  (`agentsCliCommandsFirstPublished`). When a pull request changes
  a protocol constant, add a rule line whose since is the next release of
  that component. To stop listing old servers, raise
  `oldestSupportedServerZd`. Then run
  `python3 script/release/server_zd_compatibility.py update` in that pull
  request.
- Release Tooling CI runs
  `python3 script/release/server_zd_compatibility.py check`, which works
  offline. It fails when the file differs from the generator, when a rule line
  disagrees with a release tag or the working tree, or when a server-zd tag
  from the oldest supported release on is missing from the server change log.
- **Release changed components** runs
  `python3 script/release/server_zd_compatibility.py verify-registries` after
  it publishes. It checks that every listed version exists on its registry,
  retrying while a registry catches up. It also checks that each registry
  lacks the release before every `agentsCliCommandsFirstPublished` entry.
  Run it by hand after a server-zd release. When a publish leaves out a
  command package, such as with `skip_packages`, add an `unpublished` entry
  whose component is the package's published name, and run `update`.

## Check Gate rules

- Outside a release-prep pull request, any change to a release file fails
  unless the description contains a line `changelog: correction: <reason>`.
- Changing or deleting a fragment that is already on main needs the same line.
- Any change under `skills/`, other than the release files and
  `skills/CHANGELOG-0.x.md`, needs a skills fragment, or the description line
  `skills-release: no bump needed: <reason>`. The mirror publishes that whole
  tree.
- Pull requests opened before fragments existed, up to
  `LEGACY_CHANGELOG_PR_MAX` in `script/release/changelog_fragments.py`, may
  still bump skills the old way. Such a bump must raise `skills/VERSION` above
  the base and add the matching new `skills/CHANGELOG.md` entry. In a component change log they may edit only the
  newest entry that is still unreleased, or open one above the released
  entries, and only while that target has no fragments.
- Reference snapshot pull requests carry the line
  `changelog: correction: reference snapshot`.
- A fragment lists only its own component's changes. A pull request that adds
  a fragment under `changelog.d/<target>/` must also change a file under that
  target's paths, other than change logs:

  | Target | Paths |
  | --- | --- |
  | `go` | `sdk-go/` |
  | `java` | `sdk-java/`, the shared Blob Cache crate and `sdk-rust` manifests, `sdk-rust/crates/dex-blob-cache-jni/`, its publish workflow |
  | `python` | `sdk-python/`, the shared Blob Cache crate and `sdk-rust` manifests, `sdk-rust/crates/dex-blob-cache-python/`, its publish workflow |
  | `rust` | `sdk-rust/`, its publish workflow |
  | `typescript` | `sdk-typescript/`, the shared Blob Cache crate and `sdk-rust` manifests, `sdk-rust/crates/dex-blob-cache-node/`, its publish workflow |
  | `web` | `web/`, `packages/flow-definition-renderer/`, its two release workflows |
  | `cli` | `cli/`, its release workflow |
  | `server` | `server-zd/`, its binary and image release workflows |
  | `agents` | `agents/`, `docs/reference/agents/`, the two agents publish workflows |
  | `agents-packages` | `agents/`, the two agents publish workflows |
  | `skills` | `skills/` |

  `FRAGMENT_SOURCE_PATHS` in `script/release/changelog_fragments.py` lists
  them exactly.

  A component that embeds another, such as dexcli with Dex Web and server-zd,
  names the new embedded version and links its change log; the embedded
  component's fragment lists the changes. Otherwise the description needs a
  line `changelog: cross-component: <reason>`, or
  `changelog: correction: <reason>` for an entry an earlier pull request
  missed.
