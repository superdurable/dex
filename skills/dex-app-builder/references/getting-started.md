# Getting started with Dex

For a user who wants to learn or set up Dex and has no concrete process yet.

## Explain the core model

Explain Dex in three to five sentences from the
[Dex mental model](../SKILL.md#mental-model), without restating its table.

## Install dexcli

Run `dexcli version`. `dexcli` runs on macOS and Linux. If it is missing:

- With Homebrew: `brew install superdurable/tap/dexcli`.
- Without Homebrew: download the system's archive from the latest `cli-v`
  release of `superdurable/dex` on GitHub, and put its `dexcli` and
  `dex-server-zd` in one directory on `PATH`.

## Start Dex locally

Start `dexcli dev --open=false` in the background and keep it running for the
session. It runs Dex Server and Dex Web locally. Give the user the Dex Web URL
it prints. Flags are in the
[CLI reference](https://docs.superdurable.io/reference/cli/#start-locally).

## Next step

The user starts from an example or describes their own process.

- **An example.** Pick the language by
  [product route](product-route.md#language) and use its
  quick start:
  [Go](https://github.com/superdurable/dex/tree/main/examples/go/quick-start),
  [Python](https://github.com/superdurable/dex/tree/main/examples/python/quick-start),
  [TypeScript](https://github.com/superdurable/dex/tree/main/examples/typescript/quick-start),
  [Java](https://github.com/superdurable/dex/tree/main/examples/java/quick-start), or
  [Rust](https://github.com/superdurable/dex/tree/main/examples/rust/quick-start).
  Run its Worker against the local stack and show the Run in Dex Web.
- **Their own process.** Use the [product route](product-route.md).
