# Contributing

## Repository layout

| Path | Contents |
|------|----------|
| [server-zd/](server-zd/) | Rust Dex Server |
| [server-zd/integ/](server-zd/integ/) | Standalone Go integration suite for server-zd |
| [protos/](protos/) | Protobuf IDL ([`dex.proto`](protos/dex.proto); renames in [`docs/design/idl-renames.md`](docs/design/idl-renames.md)) |
| [docs/](docs/) | Product docs site ([docs.superdurable.io](https://docs.superdurable.io)); design notes in [`design/`](docs/design/); start at [README.md](docs/README.md) |
| [cli/](cli/) | `dexcli` local development environment |
| [web/](web/) | Dex Web console |
| [sdk-go/](sdk-go/) | Go SDK |
| [blob-cache-go/](blob-cache-go/) | Shared Go disk blob cache |
| [examples/go/](examples/go/) | Go examples |
| [sdk-java/](sdk-java/) | Java SDK |
| [examples/java/](examples/java/) | Java examples |
| [sdk-python/](sdk-python/) | Python SDK |
| [examples/python/](examples/python/) | Python examples |
| [sdk-rust/](sdk-rust/) | Shared Rust SDK Core |
| [examples/rust/](examples/rust/) | Rust examples |
| [sdk-typescript/](sdk-typescript/) | TypeScript SDK |
| [examples/typescript/](examples/typescript/) | TypeScript examples |
| [examples/playground/](examples/playground/) | Shared examples playground |
| [s3local/](s3local/) | S3-compatible object store on local disk for development and tests |

Go builds use the module's `go.mod`. The Rust server builds from `server-zd/`.

## Prerequisites

- Go 1.26+
- JDK 17+ and Gradle wrapper (for `sdk-java` / `examples/java`; test JDKs
  are Gradle toolchains downloaded automatically)
- Python 3.9+ and uv (for `sdk-python` / `examples/python`)
- Rust 1.97.1 (pinned by `RUSTUP_TOOLCHAIN` in the server-zd workflows) for the server; Docker for CI service dependencies

Install git hooks once per clone with `make githooks`. They strip Cursor
co-author trailers, reject any other AI agent attribution, and reject inline
backticks in product-doc prose. Do not pass `--no-verify`. Check Gate CI also
rejects agent attribution in pull request commits, titles, and descriptions.

## Go modules

Build each module from its own directory or use `go -C` from the repository root.

```bash
go -C sdk-go build ./...
go -C examples/go build ./cmd/...
```

The examples use the SDK version selected by their `go.mod`. To try local SDK
changes in the examples or resolve both modules together in your IDE, create a
local workspace from the repository root with `go work init ./sdk-go ./examples/go`.
Run commands in other modules with `GOWORK=off` while the local workspace exists.

### Server ZD

```bash
make -C server-zd test
make -C server-zd/integ compile
make -C server-zd/integ zdIntegTests
```

See [server-zd/README.md](server-zd/README.md) and
[server-zd/integ/README.md](server-zd/integ/README.md) for prerequisites.

### Go SDK

```bash
make -C sdk-go ci-tests
make -C sdk-go e2eTests  # starts an isolated dexcli dev environment
```

### Blob Cache Go

```bash
make -C blob-cache-go tests
```

### s3local

```bash
make -C s3local test  # unit tests and the conformance suite against an in-process s3local
make -C s3local run ARGS="--data-directory /tmp/s3local-data"
```

`S3LOCAL_CONFORMANCE_TARGET=aws make -C s3local test` runs the same conformance suite against real S3
with the default AWS credential chain.

### Dex CLI and Web

```bash
make -C cli build
make -C cli test
make -C cli integration-test
```

The CLI integration suite uses server-zd. Web contributors can run
`cli/dexcli dev --web-port 8902` and `npm run dev` in `web/` for hot reload.

## IDL (`protos/`)

Protobuf source lives in [`protos/dex.proto`](protos/dex.proto). Rename catalog: [`docs/design/idl-renames.md`](docs/design/idl-renames.md).

Regenerate all checked-in SDK stubs:

```bash
make generated-code
make generated-code-check
```

### Conflicts in derived files

Never hand-merge a derived file: a `Cargo.lock`, generated code, the docs
Flow definition JSON, or the newest server-zd format_compat testdata and its
pin. When a rebase or merge stops on one, resolve the other conflicts, then run:

```bash
make regenerate-derived                  # take the upstream copy, rerun the affected generators, stage
make regenerate-derived ARGS=--dry-run   # print the plan only
make regenerate-derived ARGS=--all       # run every generator
```

The upstream is the rebase onto commit, MERGE_HEAD in a merge, or HEAD in a
cherry-pick or revert; outside these it is origin/main. Override it with
`ARGS=--upstream=<ref>`. Older format_compat versions are frozen, so the
command refuses changes to them. When origin is unreachable, it cannot confirm
that server-zd 1.0 is unreleased, so format_compat regeneration needs
`ARGS=--assume-before-1-0`. The dexzd-simulation
regression pins cannot be regenerated; follow "Pinned trajectories" in
[`server-zd/crates/dexzd-simulation/README.md`](server-zd/crates/dexzd-simulation/README.md).

## Java

```bash
cd sdk-java && ./gradlew build
cd ../examples/java && ./gradlew build
```

## Python

```bash
cd sdk-python && uv sync --locked && uv run --frozen pytest
cd ../examples/python && uv sync --locked
```

## License headers

Managed source files use the classifications recorded in
[`script/licenseheaders/legacy-manifest.json`](script/licenseheaders/legacy-manifest.json):

- `legacy-only` preserves the original license while its normalized body still
  matches the cutoff snapshot.
- `mixed` preserves the original header and adds the Super Durable modification
  notice.
- `new` uses `LicenseRef-Sustainable-Use-1.0`.

`docs/` is not relicensed. Go examples retain MIT; Java and Python examples
retain Apache-2.0. See [LICENSING.md](docs/legal/LICENSING.md) for the repository policy.

From the repo root:

```bash
make copyright         # add missing headers
make copyright-check   # verify classifications, body hashes, and headers
```

Skip generated trees (`**/gen/**`, `*.pb.go`, `*_pb.go`, `*.gen.*`). Prefer
`make copyright` over hand-copying when adding files. It upgrades a modified
`legacy-only` file to `mixed` without replacing its legacy notice.

The standalone Go tool lives in
[`script/licenseheaders/copyright/`](script/licenseheaders/copyright/).
Run `make copyright-test` to test its classification and rendering behavior.
CI runs `make copyright-check` via [`.github/workflows/copyright-ci.yml`](.github/workflows/copyright-ci.yml).

Files absent from the cutoff manifest use the new header. File-level renames
and copies with at least 20% similarity retain source lineage; non-new copies
use the mixed header. Preserve applicable notices when copying smaller excerpts.

## Contributor License Agreement

Every contribution must be covered by an
[individual or corporate CLA](.github/CLA.md). Bot accounts are exempt.
On your first pull request, CLA Assistant comments with a link to sign the
individual CLA with your GitHub account. The required `license/cla` check fails
until you sign; comment `recheck` if it does not update. For a corporate CLA,
email the executed agreement to licensing@superdurable.io; its authorized
contributors are then allowlisted in CLA Assistant.

## Skills mirror

Contribute skills in [`skills/`](skills/) in this repository. Its CI runs the
skills validators. A skills change adds a fragment under
[`changelog.d/skills/`](changelog.d/README.md). A skills release-prep pull
request assembles the fragments and changes `skills/VERSION`. Its merge to Dex
main syncs that directory to the read-only
[`superdurable/dex-skills`](https://github.com/superdurable/dex-skills) mirror,
and the mirror publishes the release. Run **Mirror Dex skills** by hand to sync
other changes sooner; it refuses while `changelog.d/skills/` holds a fragment. See [`skills/CONTRIBUTING.md`](skills/CONTRIBUTING.md#version-and-release). If the sync fails its
drift check, compare the mirror HEAD tree with the last synced Dex commit's
`skills/` tree (from the mirror commit's `Dex-Commit` trailer). Restore the
mirror to that tree, then rerun the sync; do not overwrite unexplained edits.

## CI

Root workflows under [`.github/workflows/`](.github/workflows/) run path-filtered jobs for server-zd and each SDK/examples tree, plus the copyright check. Prefer fixing those over re-adding nested `*/.github/workflows` duplicates.

CI jobs use GitHub-hosted runners for pull requests, scheduled runs, releases, and manual runs. Linux jobs use `ubuntu-latest`; the Rust SDK test matrix also covers `macos-latest` and `windows-latest`. Pull requests run that macOS and Windows coverage only when they change `sdk-rust/`, and they run the Java SDK and Java examples on their oldest and newest JVMs only; scheduled and release runs cover every platform and JVM. Run `make ci-runner-check` before submitting workflow changes.

Pushes to `main` run no test suites, because the pull request already ran them; they still deploy the docs. Every three hours, **Main CI (all)** runs on `main` each suite whose pull request paths changed since the last successful scheduled run. A scheduled run on a commit that the last finished scheduled run already tested cancels itself. A manual run tests every suite. Back-to-back merges can conflict without a textual conflict, so this run is the check for `main`. When it fails, it opens or updates the issue "Main CI (all) fails on main". To run it now, dispatch **Main CI (all)** in GitHub Actions or run `gh workflow run main-ci-all.yml --ref main`. Each suite also accepts a manual run, such as `gh workflow run sdk-go-ci.yml --ref main`.

Release workflows run no test suites by default, and a published GitHub Release never runs them. To run them on the release commit first, set the `run_tests` input when you dispatch the release workflow; a failing suite then stops publishing. **Release changed components** with `run_tests` runs the suite of each selected component before it creates any release, so the publishers it calls skip their own copy.

Two checks are required: Check Gate CI and `license/cla`, which CLA Assistant reports. Check Gate CI waits for every workflow whose paths a pull request touches. Each of its path filters must list exactly the `on.pull_request.paths` of the workflow it waits for; `python3 .github/scripts/workflow_paths.py check-paths` checks this, and the gate runs it. The SDK suites list the `cli/internal` packages that `dexcli dev` builds one by one, so a new package there must be added to each SDK suite and its gate filter. A pull request with the `ci:fast-merge` label does not wait for the SDK, CLI, Web, and examples suites; they still run on the pull request and in the next **Main CI (all)** run, and a failure there must be fixed forward right away. Generated Code CI, Server ZD CI, Server Integration against server-zd, S3local CI, Rust Rules CI, Copyright, Skills CI, and Release Tooling CI still block. Use the label only for changes that cannot affect the existing engine's behavior, such as additive protocol fields or test runner support for another engine.

## Releases (monorepo tags)

Each component has its own version and tag prefix. Create a GitHub Release for that tag only — workflows filter on the prefix so one release does not publish another component.

Write the change log before the tag. Pull requests add fragments under [`changelog.d/`](changelog.d/README.md) instead of editing a change log. Before a release, run `python3 script/release/changelog_fragments.py prepare <components> --version <version> --date <YYYY-MM-DD>` on a fresh branch from `origin/main`, for example `prepare go,java,python,rust,typescript,web,cli --version 1.45.0`, `prepare server --version 0.1.26`, or `prepare agents --version 0.5.0`. It writes each change log's release entry and deletes the fragments. For server, the SDKs, cli, and agents it also rewrites `docs/static/compatibility/server-zd.json`, which the release-prep pull request commits; see [The compatibility file](changelog.d/README.md#the-compatibility-file). Pass `--allow-empty` for a component with no user-visible changes. Open the pull request with the `release-prep` label and merge it; Check Gate CI requires it to equal `prepare` on its base. The release snapshot then copies the entry from main. **Release changed components** runs `check-ready` for every selected component and fails its plan when a change log does not record the release. Before creating a `server-zd/v` Release, run `python3 script/release/changelog_fragments.py check-ready server <version>`. The server binary and image releases run the same check on the tagged commit and fail before building, uploading, pushing an image, or snapshotting anything. Then delete the release and its tag, merge the release-prep pull request, and tag again.

For coordinated releases, run **Release changed components** from the **main** branch and enter one semantic version. The workflow applies that version to every selected component. It compares each component with its own latest reachable release tag, preflights every selected target tag and its release notes, creates the GitHub Releases, and directly invokes each publisher. Each release's notes list only that component's own changes: [`script/release/component_release_notes.py`](script/release/component_release_notes.py) builds them from the version's items in the component's change log, starting with a **Breaking Changes** section that says `None.` only when the version has no Breaking items. Never use GitHub-generated release notes; they list every pull request in the repository. Create a manual Release, such as a `server-zd/v` Release, with the same script, as [Release notes](changelog.d/README.md#release-notes) shows. When any stable component Release is published, **Release notes from change logs** replaces a body that differs from the script's output. The run succeeds only after every selected registry, Docker, CLI asset, and Homebrew publication succeeds. Go SDK publication is complete when its module tag and GitHub Release exist.

The agents packages under `agents/` keep their own version line, independent of the shared release version. Enter it in the optional **agents_version** input to release them as `agents/v<agents_version>` when `agents/**` changed. Leave it empty to skip them; the plan then reports that they changed. The workflow dispatches the two agents publishers on the new `agents/v` tag instead of calling them, because PyPI and npm trusted publishing match the top-level workflow file. Its **Push agents Go module tags** job then pushes `agents/go/<module>/v<agents_version>` for each Go module under `agents/go/` onto the same commit in one atomic push, and a rerun of that job pushes only the missing tags; the plan fails when [`script/release/check_agents_go_modules.py`](script/release/check_agents_go_modules.py) finds a Go module that does not require the other agents Go modules at that version, or when one of those tags exists. An agents Release differs from the generated ones: it is titled `Dex agents X.Y.Z`, its notes are the `## X.Y.Z` section of [`agents/CHANGELOG.md`](agents/CHANGELOG.md) built by [`script/release/component_release_notes.py`](script/release/component_release_notes.py) with a compare link to the previous `agents/v` tag, and it never takes the repository's Latest badge. The plan fails when that section is missing. The optional **agents_python_skip_packages** input names CLI command distributions for the PyPI publisher to leave out, for new PyPI projects whose pending trusted publishers are not registered yet. The workflow dispatches the PyPI publisher once; release each remaining new PyPI project with its own dispatch, as [Releasing new PyPI projects](agents/README.md#releasing-new-pypi-projects) describes.

Coordinated releases do not create a cross-component compatibility manifest.
Each selected component publishes its native immutable artifacts. CLI publishes
`checksums.txt`, Dex Web publishes its versioned image, and SDK registries retain
their normal package checksums. Applications update explicit component versions
in ordinary pull requests and use compilation and integration tests as the
compatibility gate.

Components without relevant changes are skipped. A run with no relevant changes succeeds without creating tags. Documentation and workflow changes alone do not select a product release. A missing component baseline is treated as its first release.

The dependency-aware paths are:

| Component | Relevant paths |
|-----------|----------------|
| Go SDK | `sdk-go/**` |
| Rust SDK | `sdk-rust/**` |
| Java SDK | `sdk-java/**`, shared Rust manifests and Blob Cache core, and `dex-blob-cache-jni/**` |
| Python SDK | `sdk-python/**`, shared Rust manifests and Blob Cache core, and `dex-blob-cache-python/**` |
| TypeScript SDK | `sdk-typescript/**`, shared Rust manifests and Blob Cache core, and `dex-blob-cache-node/**` |
| Dex Web | `web/**`, `sdk-go/**`, `protos/**`, `.dockerignore`, Web release workflow |
| CLI | `cli/**`, `web/**`, `sdk-go/**`, `protos/**` |
| Agents packages | `agents/**` and the two agents publish workflows (released only when **agents_version** is set) |

| Component | Tag format | Example | What it publishes |
|-----------|------------|---------|-------------------|
| Dex Web / Docker | `web/vX.Y.Z` | `web/v0.1.0` | Docker Hub `superdurable/dex-web:v0.1.0` |
| Server ZD / Docker and binaries | `server-zd/vX.Y.Z` | `server-zd/v0.1.0` | Docker Hub `dex-server-zd:X.Y.Z` through [image release](.github/workflows/server-zd-image-release.yml), plus Linux amd64, Linux arm64, macOS amd64, and macOS arm64 archives and `checksums.txt` through [binary release](.github/workflows/server-zd-binary-release.yml) (version from the tag) |
| Python SDK | `sdk-python/vX.Y.Z` | `sdk-python/v0.1.0` | PyPI [`dex-python-sdk`](https://pypi.org/project/dex-python-sdk/) via [`.github/workflows/sdk-python-publish.yml`](.github/workflows/sdk-python-publish.yml) (version from the tag) |
| Java SDK | `sdk-java/vX.Y.Z` | `sdk-java/v0.0.3` | Maven Central `io.superdurable:dex-sdk` via [`.github/workflows/sdk-java-publish.yml`](.github/workflows/sdk-java-publish.yml) (version from the tag) |
| Go SDK | `sdk-go/vX.Y.Z` | `sdk-go/v1.2.3` | Go module tag for `github.com/superdurable/dex/sdk-go` |
| Blob Cache Go | `blob-cache-go/vX.Y.Z` | `blob-cache-go/v0.1.0` | Go module tag for `github.com/superdurable/dex/blob-cache-go` |
| TypeScript SDK | `sdk-typescript/vX.Y.Z` | `sdk-typescript/v0.1.0` | npm [`@superdurable/dex`](https://www.npmjs.com/package/@superdurable/dex) via [`.github/workflows/sdk-typescript-publish.yml`](.github/workflows/sdk-typescript-publish.yml) (version from the tag) |
| Rust SDK | `sdk-rust/vX.Y.Z` | `sdk-rust/v0.1.0` | crates.io `dex-sdk`, `dex-blob-cache`, and `dex-protocol` via [`.github/workflows/sdk-rust-publish.yml`](.github/workflows/sdk-rust-publish.yml) (version from the tag) |
| Dex CLI | `cli-vX.Y.Z` | `cli-v0.1.0` | macOS/Linux archives and Homebrew formula input |
| Agents packages | `agents/vX.Y.Z` | `agents/v0.1.0` | PyPI `dex-agents`, its five adapters, the CLI core `dex-agents-cli-core`, and six CLI commands via [`.github/workflows/agents-python-publish.yml`](.github/workflows/agents-python-publish.yml), and npm `@superdurable/dex-agents`, its five adapters, the CLI core `@superdurable/dex-agents-cli-core`, and six CLI commands via [`.github/workflows/agents-typescript-publish.yml`](.github/workflows/agents-typescript-publish.yml) (one version for all twenty-six PyPI and npm packages and the agents Go modules; see [`agents/README.md`](agents/README.md#releases)) |
| Agents Go modules | `agents/go/<module>/vX.Y.Z` | `agents/go/core/v0.6.16` | Go module tag for `github.com/superdurable/dex/agents/go/<module>`, one per module under `agents/go/`, pushed on the same commit as `agents/vX.Y.Z` at the same version, from 0.6.16 on; not counted in the twenty-six PyPI and npm packages |

Notes:

- Java, TypeScript, Python, and Rust derive publish versions from tags (CI stamps the package metadata for the build). Bump committed version files when you want the repo tip to match.
- Go modules use path-style tags (`sdk-go/v…`, `blob-cache-go/v…`, `agents/go/<module>/v…`) so `go get` resolves each subdirectory module.
- Python, Java, and Docker release workflows also support **workflow_dispatch** for manual runs. Python manual runs build without publishing unless `publish` is selected.
- TypeScript publishing requires a GitHub Release after its one-time npm bootstrap publish.
- The agents publish workflows run only on **workflow_dispatch**. Creating or publishing an `agents/v` Release never uploads packages. A dispatch stamps, builds, and smoke-tests without uploading unless `publish` is selected. A dispatch that uploads runs on `main` or on the release tag `agents/vX.Y.Z`, which must be on `main`. To release the agents packages, push the tag and the agents Go module tags on the same commit in one atomic push, dispatch both workflows on the `agents/v` tag, dispatch the PyPI workflow once per new PyPI project (PyPI allows one pending trusted publisher at a time), then create the Release by hand. See [`agents/README.md`](agents/README.md#release-steps). **Release changed components** can also release them, but it releases every changed component, so it cannot release the agents packages alone while other components have changed.
- Publish a manually created Dex CLI Release without marking it latest, with notes from its change log (`python3 script/release/component_release_notes.py cli X.Y.Z --output notes.md` and `gh release create cli-vX.Y.Z --notes-file notes.md --latest=false`). **Release Dex CLI** uploads the archives and `checksums.txt` minutes after the Release is published, and consumers that resolve the latest stable `cli-v` Release, such as a connector library's compatibility gate, fail until they exist. After that workflow succeeds, mark it latest with `gh release edit cli-vX.Y.Z --latest`.

### Committed `version` vs release tags (Python / TypeScript / Java / Rust)

For the Python, TypeScript, Java, and Rust SDKs, the **GitHub Release tag** is the source of
truth for what gets published (`sdk-python/vX.Y.Z` → PyPI, `sdk-typescript/vX.Y.Z` → npm,
`sdk-java/vX.Y.Z` → Maven Central, `sdk-rust/vX.Y.Z` → crates.io). CI applies that version
for the release build (Python, TypeScript, and Rust stamp package metadata on the runner;
Java passes `-PreleaseVersion`) and does **not** commit the change.

The committed fields still matter; they are not unused:

| Field | Role |
|-------|------|
| [`sdk-python/pyproject.toml`](sdk-python/pyproject.toml) `project.version` | Required package metadata. Used for local / editable installs (`pip` / `uv`), metadata queries, and aligning `uv.lock`. Also used when [`.github/workflows/sdk-python-publish.yml`](.github/workflows/sdk-python-publish.yml) runs on a **pull_request** (no tag): that dry-run builds wheels/sdists using the committed version. |
| [`sdk-typescript/package.json`](sdk-typescript/package.json) `version` | Required package metadata. Used for local installs, `npm pack`, and keeping `package-lock.json` in sync. The TypeScript publish workflow only runs on release tags, so the committed value is not what npm receives unless CI has just rewritten it for that job. |
| [`sdk-java/build.gradle`](sdk-java/build.gradle) default `releaseVersion` | Fallback when `-PreleaseVersion` is omitted (local / SNAPSHOT builds). Maven Central publish always supplies the version from the tag (or workflow_dispatch). |
| [`sdk-rust/Cargo.toml`](sdk-rust/Cargo.toml) `workspace.package.version` | Required Cargo metadata shared by workspace crates. Local builds use it; the publish workflow temporarily stamps it and internal registry dependency requirements from the release tag. |

What the committed value is **not**:

- Not the source of the next PyPI / npm / Maven Central / crates.io release (the tag /
  workflow_dispatch version is).
- Not automatically updated in git when you publish a tag.
- Not what examples pin when they depend on a registry version.

Practical workflow:

1. Publish with a tag (for example `sdk-python/v0.1.0`) — no need to bump the committed
   file first.
2. Follow up with a PR so tip versions match what you shipped:
   - Python: `pyproject.toml` (+ `uv.lock`) and docs install pins
   - TypeScript: `package.json` (+ `package-lock.json`)
   - Java: default `…-SNAPSHOT` in `build.gradle` / smoke-test coords, plus README pins
   - Rust: workspace package and internal dependency versions in `Cargo.toml`, plus `Cargo.lock`

`package.json` cannot carry comments; the TypeScript and Rust SDK README Releases
sections document the same tag-driven rule. `pyproject.toml` and `build.gradle` may
note that publish takes the version from the tag.

## Package-specific guides

- [server-zd/README.md](server-zd/README.md)
- [server-zd/integ/README.md](server-zd/integ/README.md)
- [sdk-go/CONTRIBUTION.md](sdk-go/CONTRIBUTION.md)
- [sdk-java/README.md](sdk-java/README.md)
- [sdk-python/README.md](sdk-python/README.md)
- [sdk-typescript/README.md](sdk-typescript/README.md)

## Rust rules

Run `make rust-rules-check` from the repository root. It discovers every Cargo
workspace and standalone package, checks structural and dependency conventions,
and runs the Python fixture suite. Each workspace must also pass
`cargo fmt --all --check`, `cargo clippy --all-targets -- -D warnings`, and
`cargo test`. CI runs these checks and the applicable real-server integration suites.

Register new workspaces and crates in `script/rust-crate-layers.json`. Crates may
depend only on crates at the same or a lower layer. The registry also declares
FFI and printing crates; their complete lint tables must match the workspace
except for the explicitly permitted unsafe and printing levels.

`script/rust-rules-baseline.json` records only existing R1/R2 structural debt.
Keys combine the rule and repository-relative path. R1 values are line-count
ceilings. R2 values contain separate `files` and `submodules` ceilings, each
at least the normal limit of 10; the baseline cannot hide a new violation
in another dimension. Never add entries or increase ceilings.
The checker compares the baseline with origin/main when that baseline exists.
CI fetches full history for this comparison. Remove an entry when its file or
directory meets the limit; fixed entries left in the baseline fail. Lower a
ceiling when reducing existing debt. New violations must be fixed immediately.

Use `#[expect(lint, reason = "...")]` for a necessary lint suppression, with a
concrete reason explaining the invariant. Do not use `#[allow]` or weaken a
crate's lint table. Keep each expectation close to the relevant declaration or
expression. Remove it when the underlying lint is no longer emitted; Rust
reports unfulfilled expectations.

```rust
#[expect(unsafe_code, reason = "Java owns this allocation until the native close call.")]
let cache = unsafe { Box::from_raw(handle) };
```

Production code uses `expect("why failure is impossible")` for invariants and
typed errors for untrusted input. Tests may use unwrap. Generated code belongs
to its generator; lint expectations for generated declarations belong at the
include boundary, without editing generated output.
