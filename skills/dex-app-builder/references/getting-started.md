# Getting started with Dex

For a user who wants to learn or set up Dex and has no concrete process yet.
Keep it short. Do not start product discovery until the user picks a next
step.

## 1. Explain the core model

Explain Dex in three to five sentences from the
[Dex mental model](../SKILL.md#mental-model), without restating its table:

- a Flow is one durable run of a business process, with a stable Flow ID;
- a Flow is a graph of Steps, and each Step has WaitFor and Execute;
- Attributes hold the Flow's durable state;
- RPCs are the typed way to read and change a running Flow from outside;
- Dex Web shows and manages the Runs.

## 2. Install dexcli

Run `dexcli version`. If `dexcli` is missing, ask before you install software
on the user's machine. `dexcli` runs on macOS and Linux.

- With Homebrew: `brew install superdurable/tap/dexcli`.
- Without Homebrew: download the system's archive from the latest `cli-v`
  release of `superdurable/dex` on GitHub, and put its `dexcli` and
  `dex-server-zd` in one directory on `PATH`.

Run `dexcli version` again to confirm.

## 3. Start Dex locally

Start `dexcli dev --open=false` in the background and keep it running for the
session. It runs Dex Server and Dex Web locally. Give the user the Dex Web URL
it prints. Flags are in the
[CLI reference](https://docs.superdurable.io/reference/cli/#start-locally).

## 4. Ask for the next step

Ask one question: start from an example, or describe their own process.

- **An example.** Pick the language by
  [workspace bootstrap](workspace-bootstrap.md#choose-the-language) and use its
  quick start:
  [Go](https://github.com/superdurable/dex/tree/main/examples/go/quick-start),
  [Python](https://github.com/superdurable/dex/tree/main/examples/python/quick-start),
  [TypeScript](https://github.com/superdurable/dex/tree/main/examples/typescript/quick-start),
  [Java](https://github.com/superdurable/dex/tree/main/examples/java/quick-start), or
  [Rust](https://github.com/superdurable/dex/tree/main/examples/rust/quick-start).
  Run its Worker against the local stack and show the Run in Dex Web.
- **Their own process.** Continue with the App Builder workflow from
  Stage 0.
