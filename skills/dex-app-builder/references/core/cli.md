# CLI (dexcli) and local development

dexcli output is JSON first, for scripts and agents.

## Commands

| Command | Use |
| --- | --- |
| `dexcli dev` | Start a local Dex: server-zd and Dex Web. |
| `dexcli flow` | Inspect, search, watch, and operate Flows: `inspect`, `search`, `summary`, `state`, `history`, and operator actions. |
| `dexcli api` | Call any public API method. |
| `dexcli web` | Serve Dex Web against an existing Server, for example over an SSH tunnel. |
| `dexcli visualize` | Draw the Flow Definition Graph from Flow source. |
| `dexcli flow-definition` | Publish Flow Definition Graphs to the Server, where Dex Web reads them. See [web.md](web.md#flow-definition-graphs). |
| `dexcli version check` | Check protocol compatibility with a Server before deploying a Worker. |
| `dexcli admin` | Describe or step down the active Server process. |

Flags, connection, TLS, and authentication settings are in the [CLI reference](https://docs.superdurable.io/reference/cli/).

## Local development with dexcli dev

```bash
brew install superdurable/tap/dexcli
dexcli dev
```

- Pass the Server address that `dexcli dev` prints to the application, and use the printed Dex Web address; the ports can differ from the defaults.
- State persists in a data directory across restarts unless you choose another directory.
- A Server configuration override file can change local settings such as retention, Streams, or search. An Attribute Store configuration file enables Attribute Store sync locally.
- Strict local durability flushes every write to disk and is slow on some hosts. A short-lived test server that needs no host-crash safety can select process-crash-safe durability. See the [CLI reference](https://docs.superdurable.io/reference/cli/#start-locally).
- The Stream Store is enabled by default in `dexcli dev`.

### Pair the SDK and the CLI

- Add the Dex SDK at the exact newest stable release that pairs with `dexcli` and the target Server; the [Developer reference](https://docs.superdurable.io/reference/) has the compatibility matrix. Never put a branch, pseudo-version, commit, local path, `go.work`, or local `replace` in the production graph.
- FDG rendering uses the `dexcli` on `PATH`, and must name Flow and Step types as the Worker's SDK does. Fix a mismatch by pairing the two, never with type-name overrides.
- When upgrading the global CLI would break other projects, put a project-local `dexcli` first on `PATH`.

### Run the application locally

- Render every Flow into one persistent directory with `dexcli visualize SOURCE --out DIRECTORY/<flow-name>`, and start one long-lived `dexcli dev` with stable ports, persistent state, `--flow-rendering-dir DIRECTORY`, and any local Connector override.
- Re-render after each Flow change. Restart `dexcli dev` only when Dex Web does not pick up the change.
- With released Connectors, configure each connection in Dex Web **Connectors** and start the application with the command Dex Web shows.
- Start Runs through the real entry point: the application API, a Connector Trigger, Dex Web **Start Flow**, or `dexcli flow start`.
- Run automated tests on their own stacks, with free ports and temporary state.

Use only the directives and options that the [Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization) lists for the installed CLI and the language. On the product route, or whenever Dex Web renders the Flow, each local Step carries one `dex:group` and one `dex:explanation` directive; a missing or malformed directive is a blocking analyzer error.

## Inspect a Flow

Use bounded commands, and `--no-hydrate` to skip large or sensitive payloads:

```bash
dexcli flow summary <flow-id> --no-hydrate
dexcli flow state <flow-id> --no-hydrate
dexcli flow history <flow-id> --no-hydrate
dexcli flow inspect <flow-id> --all-history
dexcli flow search --query 'FlowType = "OrderFlow" AND ExecutionStatus = "Running"'
```

- CLI success fields such as `updated` or `skipped` acknowledge acceptance only.
- Mutating commands (stop, time travel, skip a Timer, invoke, publish) need user authorization. Follow [operator recovery](diagnosis-and-recovery.md#operator-recovery).
