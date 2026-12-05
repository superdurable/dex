# Dex CLI

Use `dexcli flow channel-messages FLOW_ID --channel NAME` to list pending FIFO
messages with their server-assigned IDs and decoded values. Delete one with
`dexcli flow delete-channel-message FLOW_ID --channel NAME --message-id ID --yes`.
Raw `dexcli api call InvokeRPC` accepts the `isTransactional` field.
It also accepts `loadAttributeMapInstances`, `loadChannelNames`, and
`loadChannelMapInstances`. For map instances, `MapName/` loads every current
instance and `MapName/<encoded-instance>` loads one slash-free instance. The raw
API expects the protocol-encoded instance; SDK typed loads encode logical instances.

`dexcli` starts a complete local Dex development environment with one command.
It also gives humans and AI agents a JSON-first interface to every public Dex
FlowService API without requiring a browser.

## Install

```bash
brew install superdurable/tap/dexcli
```

The Homebrew formula installs the dependencies for the local development stack.
TypeScript source visualization additionally requires Node.js and the
`typescript` package in the application project.

Every `dexcli` release archive also contains `dex-server-zd`, the Rust zd
engine, next to `dexcli`. Homebrew installs both binaries, so
`dexcli dev` needs no separate download. The CLI pins the bundled
server-zd release in `cli/SERVER_ZD_RELEASE`.

When a released `dexcli` starts a local development environment, it checks the
published `cli-v*` GitHub Releases in the background. Every version entry point
also checks: `dexcli version`, `dexcli --version`, `dexcli -v`, and
`dexcli version check`. If newer versions are available, the terminal shows a
short colored upgrade reminder: the newest version, the upgrade command, and
how many releases you skipped, with "includes breaking changes" when one of
them lists a breaking change:

```bash
brew update && brew upgrade dexcli
```

The update reminder is written to stderr, so version output and the JSON
returned by `dexcli version check` remain script-safe. The `dev` check never
delays startup. Checks are skipped for development builds and when GitHub
cannot be reached.

Read the notes of the skipped releases on demand:

```bash
dexcli release-notes          # releases after the running version
dexcli release-notes v1.47.0  # releases after v1.47.0
```

It prints the newest release first, with its date. Each release shows its
entry from the [dexcli change log](https://docs.superdurable.io/reference/cli/changelog/),
read from the docs site's Markdown export once per run, followed by its
change-log link. Breaking changes come first in each release; sections that
say only "None." are left out. When the docs cannot be read or have no entry
for a release yet, that release shows its GitHub release notes instead, and
one note at the end says so. Colors are used only when stdout is a terminal.
A development build prints the newest release.

When `GITHUB_TOKEN` (or else `GH_TOKEN`) is set, the reminder and
`dexcli release-notes` send it to the GitHub API as a Bearer token, which
raises GitHub's rate limit. When GitHub rate-limits the request,
`dexcli release-notes` fails with "GitHub rate limit reached", the change-log
link, and a hint to set `GITHUB_TOKEN`.

## Start locally

```bash
dexcli dev
```

The local port conventions are:

| Component | Default endpoint | Purpose |
|---|---|---|
| server-zd | `127.0.0.1:8801` | FlowService and WorkerTaskService gRPC |
| Dex Web | `http://127.0.0.1:8802` | Dex Web HTTP UI and API |

`dexcli dev` starts `dex-server-zd` and embedded Dex Web. An application
starts its own SDK pull Worker.

server-zd is the only engine. `--engine zd` remains accepted as a no-op for
existing scripts. The CLI uses the first
`dex-server-zd` it finds in this order:

1. `--zd-binary /path/to/dex-server-zd`.
2. The `DEX_SERVER_ZD_BINARY` environment variable.
3. The directory of the running `dexcli` executable. When that path is a
   symlink, as with Homebrew, the CLI checks both the link directory and the
   resolved directory. Release archives place the bundled binary here.
4. `dex-server-zd` on PATH.

The CLI stores zd state in `$HOME/.dex/zd/<dex-port>` by default. Pass
`--zd-data-dir ./zd-state` to choose another directory. Pass
`--zd-config ./zd.yaml` to override `dex-server-zd` settings such as closed Flow
retention, Streams, or the search backend. The CLI passes the file to
`dex-server-zd dev --config`. It waits for the zd gRPC health services before
opening Dex Web. zd supports pull Workers only.
`--durability` selects how zd stores acknowledged writes. The default, `strict`,
flushes every write with fsync before replying, so a process kill, a host
crash, or power loss loses no acknowledged Flow. `process-crash-safe` writes
every acknowledged write to its files without fsync. Killing zd loses nothing,
but a host crash or power loss can lose recent writes. It is several times
faster than `strict` on macOS, so short-lived test servers often use it.
`relaxed` keeps writes in memory until a graceful stop. After a crash or kill in
relaxed mode, zd refuses to start until you delete the state directory. When
you pass `--durability`, the CLI passes it to `dex-server-zd dev --durability`,
and it overrides `dev.durabilityMode` in the `--zd-config` file. Without the
flag, zd uses `dev.durabilityMode` from that file, or `strict`.
A state directory that a zd release before v0.1.4 left after a crash or kill is
refused in every mode, because those releases defaulted to relaxed. Delete the
state directory to start empty.
zd creates a new state directory with 32 partitions. A state directory that
dexcli before 1.37.0 created has 1024 partitions, and zd refuses to start on it
with the default. To keep it, pass a `--zd-config` file that sets
`cluster.partitionCount: 1024`. Otherwise delete the state directory.
With `--attribute-store-config`, the CLI passes the
file to `dex-server-zd dev --attribute-store-config`, which reads only its
`attributeStore` section. zd supports only `type: postgres`, and each database
needs the [fencing table](https://docs.superdurable.io/reference/server/attribute-store-sync#attribute-store-fencing-table). Do not also set
`attributeStore` in the `--zd-config` file.
The Temporal engine was removed. `--engine temporal`, every
`--external-temporal-*` or `--temporal-*` flag, `--sqlite-db-filename`,
`--verbose-engine-log`, and `--blob-store-dir` fail with a migration error.
Remove these flags and use `--zd-data-dir` for local state and `--zd-config`
for server-zd settings. Existing Temporal SQLite files cannot be reused as
server-zd data directories; start with a new directory.

If a `dexcli dev` port is already in use, it binds the next free port and prints
the Dex addresses it selected. Running several `dexcli dev` processes on the
same machine therefore starts isolated stacks with distinct Dex ports and state
directories. Point later CLI commands
at a non-default stack with `--server` or `DEX_FLOW_SERVICE_ADDRESS`.

Dex Web opens after every component becomes ready. Pass `--open=false` to skip
that. Ctrl+C stops Dex Web, Dex Server, and all internal processes owned by
`dexcli`.

Local Connector setup stores named connections in
`$HOME/.dex/connectors/connections.json` by default. All local stacks share
that file. Isolate a stack with:

```bash
dexcli dev \
  --flow-rendering-dir ./build \
  --connector-config-dir ./local-dex-secrets
```

Dex resolves the directory to an absolute path and shows the resulting
`connections.json` path in Web. Restarting Dex Web reloads that file; it does
not clear existing connections. In-progress OAuth and UI sessions are
memory-only and must be restarted after a Web restart.

Connector authors can load an unreleased local Studio bundle while a Flow uses
`go.work` or a local module replacement:

```bash
dexcli dev \
  --flow-rendering-dir ./build \
  --connector-release-override slack=/tmp/slack-local-release
```

The override directory must contain `connector-release.json`, its
`connector-release.json.sha256` digest, and the UI artifact named by that
metadata. The flag is repeatable for different Connector IDs. Dex still checks
the metadata digest, official module identity, exact version, Studio host API
range, UI checksum, and archive paths. The explicit local bundle replaces
GitHub release resolution only for that Connector ID; it does not weaken the
default release path.

Stream messages use server-zd storage and retention settings. Pass
`--zd-config` to override them.

The terminal shows only the server's warnings and errors, plus any output that
is not a log line, such as a crash message. By default, dexcli writes every
line the server prints to `/tmp/dexcli/dev-<dex-port>.log`, falling back to
`$TMPDIR/dexcli` when `/tmp/dexcli` cannot be used (for example, another user
owns it). Each start truncates it, and the ready message prints its path on
the `Logs:` line. When the server
cannot start, exits before Dex is ready, or stops later, dexcli prints its last
20 output lines and the log path.

Show more server log levels in the terminal:

```bash
dexcli dev --server-log-level info
```

Keep the server log in a folder of your choice instead. server-zd then writes
its log records to `dex-server-zd.log` there and appends on each start; output
that is not a log record, such as a crash message, appears only in the
terminal:

```bash
dexcli dev --server-log-folder ./dex-logs
```

Configure local Attribute Store projection with the same YAML section accepted
by Dex Server:

```bash
dexcli dev --attribute-store-config ./attribute-store.yaml
```

```yaml
attributeStore:
  stores:
    entityStore:
      type: postgres
      dsn: postgres://user:password@localhost:5432/database
      tableName: public.user_profiles
```

Only `attributeStore` is read from this file. `dexcli` continues to own its local
API and Web listeners. The destination database and table
must exist and be reachable before startup.

## Application-facing flags

```text
--allowed-hosts string             comma-separated extra host names that Dex Web /api requests may use
--attribute-store-config string    Dex YAML file supplying Attribute Store settings
--bind-address string              local bind IP (default 127.0.0.1)
--codec-key-file string            payload key file; starts a local codec server for Dex Web and flow commands
--connector-config-dir string      local Connector config directory (default $HOME/.dex/connectors)
--connector-release-override value local Connector release as connector-id=artifact-directory (repeatable)
--connectors-mcp                   find or start the Dex Connectors MCP server and proxy it at /mcp (default true)
--connectors-mcp-binary string     local dex-connectors-mcp executable (default DEX_CONNECTORS_MCP_BINARY)
--connectors-mcp-connection value  connectorId/connectionName[=tool,...] the server offers (repeatable)
--connectors-mcp-version string    Connectors MCP server release X.Y.Z (default newest compatible)
--dex-port int                     Dex gRPC port (default 8801)
--engine string                    compatibility option; server-zd is the only engine (default zd)
--flow-definition-cache-dir string Dex Web disk cache of uploaded Flow definitions (default under the system temp directory)
--flow-definition-cache-max-bytes int  size cap of that cache in bytes; 0 turns it off (default 67108864)
--flow-rendering-dir string        directory containing Flow Definition Graph JSON files (optional)
--history-wait-timeout duration    maximum wait for new Flow history events (default 50s)
--open                             open Dex Web after readiness (default true)
--server-log-folder string         keep server logs in this folder as dex-server-zd.log (default /tmp/dexcli/dev-<dex-port>.log)
--server-log-level string          least severe server log level shown in the terminal (default warn)
--web-port int                     Dex Web port (default 8802)
--zd-binary string                 dex-server-zd executable (default DEX_SERVER_ZD_BINARY, then next to dexcli, then PATH)
--zd-config string                 dex-server-zd YAML file with configuration overrides
--zd-data-dir string               zd state directory (default $HOME/.dex/zd/<dex-port>)
```

## Encrypted payloads

Applications can encrypt Flow payloads on the client side, so the Dex server
stores only ciphertext. dexcli reads and writes those payloads with the same
key file as the application, or through a codec server.

Create a key file. It holds one random 32-byte key and has mode `0600`.
`keygen` refuses to replace an existing file unless you pass `-force`:

```bash
dexcli codec-server keygen -o key.json
```

Give the same file to your Workers and Clients. Then start the local stack
with it. dexcli never generates a key for you:

```bash
dexcli dev -codec-key-file key.json
```

`dexcli dev -codec-key-file` starts a codec server on an ephemeral
`127.0.0.1` port next to Dex Web:

- Dex Web reads its endpoint and token from `GET /api/codec-server`, so the
  browser decodes values without manual setup. With a non-loopback
  `--bind-address`, Dex Web does not get the codec server.
- `dexcli flow` commands against the loopback server of that `dexcli dev` use
  it automatically. `dexcli dev` writes its endpoint and token to
  `$HOME/.dex/dev-codec-server-<dex-port>.json` with mode `0600` and removes
  the file when it stops. dexcli uses the file only when its directory is a
  real directory owned by you and not writable by others, and only when the
  endpoint in it is on `127.0.0.1`, `::1`, or `localhost`.

Run a codec server alone for a Dex Web or dexcli that runs elsewhere on this
machine:

```bash
dexcli codec-server -key-file key.json -port 8805 -token-file /tmp/codec-token
```

The codec server is for local development only. It can decrypt every value
encrypted with the key file. It protects itself as follows:

- It listens only on `127.0.0.1`.
- It accepts only requests whose `Host` header is `127.0.0.1`, `localhost`, or
  `[::1]` with its own port. This blocks DNS rebinding.
- It generates a new random token at each start and requires it as
  `Authorization: Bearer <token>` on every request, including `GET /healthz`.
  Only CORS preflight requests go without it.
- CORS allows only the Dex Web origins given by `-web-origin`. The default is
  `http://127.0.0.1:8802` and `http://localhost:8802`.
- It limits the request body, the entries per request, the decoded output of
  one `/decode` response, and the number of concurrent `/decode` requests.
  Error messages never contain key or key provider text.

For shared environments, deploy a codec server with real authentication
instead.

Flow commands accept these settings:

```text
--codec-key-file path     payload key file used in process (default DEX_CODEC_KEY_FILE)
--codec-endpoint url      codec server URL; https, or http only on loopback (default DEX_CODEC_ENDPOINT)
--codec-token-file path   codec server bearer token file (default DEX_CODEC_TOKEN_FILE)
DEX_CODEC_TOKEN           codec server token value; there is no token flag, to keep it out of shell history
```

With a codec, flow commands behave as follows:

- They decrypt stored values and `dex-encoded:` error texts before they print
  them, after loading blobs.
- They encrypt the `flow start` input and the `flow stop --result` output.
- They encrypt the reasons of `flow stop`, `flow time-travel`, and
  `flow clone-fork` in the `dex-encoded:` text format.

Without a codec, they show each encrypted value as
`{"__dexEncryptedValue": {"keyId": "..."}}` and add a warning. A reason that
itself starts with `dex-encoded:` is sent with one leading space, so readers do
not try to decrypt it.

dexcli does not know which Attributes the application declared `Plaintext`.
So it writes new Attributes in plaintext, and the server can read them:

- Initial Attributes of `flow start` are always plaintext.
- `flow clone-fork --attributes` encrypts a write only when the Attribute's
  current value in the source Flow is encrypted. Indexed writes stay
  plaintext.

`dexcli api` sends requests as given and does not encrypt or decrypt.

## Operate flows

Commands connect to `127.0.0.1:8801` by default. Override the target with
`--server host:port` or `DEX_FLOW_SERVICE_ADDRESS`; the flag takes precedence.

```bash
dexcli health
dexcli flow start order-123 --flow-type OrderFlow --start-step-type StartOrder --input '{"order":123}' --yes
dexcli flow search --query 'ExecutionStatus = "Running"'
dexcli flow inspect order-123 --all-history
dexcli flow watch order-123
```

JSON is the default and stable machine-readable output. Use `--output table`
for terminal-oriented output. Large strings and objects are loaded from Dex's
blob store by default. To inspect only their references and avoid the additional
request, pass `--no-hydrate`:

```bash
dexcli flow history order-123 --no-hydrate
```

RPC input and output use the same Blob Store hydration as other history values.
Pass `--no-hydrate` to retain their references.

### Authenticate

A Dex server with authentication enabled requires a bearer credential on every
FlowService call. Configure either a bearer token or an API key, not both.

For a bearer token, pass `--credential-file path`, or set `DEX_CREDENTIAL_FILE`
or `DEX_CREDENTIAL`. The flag takes precedence over both variables, and
`DEX_CREDENTIAL_FILE` takes precedence over `DEX_CREDENTIAL`.

For an API key, `dexcli` exchanges the key at a token endpoint for a short-lived
access token and sends that token:

```bash
export DEX_API_KEY="$(cat ~/.dex/api-key)"
export DEX_TOKEN_URL=https://auth.example.com/oauth/token
export DEX_SERVER_ID=orders-production
dexcli flow search --query 'ExecutionStatus = "Running"'

dexcli health --api-key-file ~/.dex/api-key \
  --token-url https://auth.example.com/oauth/token --server-id orders-production
```

- `--api-key-file path` reads the API key from a file and takes precedence over
  `DEX_API_KEY`. There is no flag for the key value itself, so the key stays out
  of shell history and process listings. Surrounding whitespace is ignored.
- `--token-url` or `DEX_TOKEN_URL` names the token endpoint. It must use
  `https`; `http` is allowed only for `localhost`, `127.0.0.0/8`, and `::1`.
- `--server-id` or `DEX_SERVER_ID` names the server that the token endpoint
  scopes the access token to. `dexcli` never derives it from `--server`.

`dexcli` posts `{"server_id":"<server ID>","api_key":"<API key>"}` as JSON to the
token URL before the first call and expects HTTP 200 with `access_token`,
`token_type` `Bearer`, and a positive `expires_in`. It does not follow
redirects. A command that makes several calls reuses the cached token and
refreshes it in the background after 80% of its lifetime, while calls keep
using the still-valid token. A token whose lifetime ended before the exchange
response arrived is never used. A failed exchange fails the command before any FlowService
call, with the token URL, the HTTP status, and the endpoint's `error` and
`error_description` fields. Errors never include the API key or an access token;
`dexcli` replaces them with `[REDACTED]` in the endpoint's fields and in
transport errors. It also redacts every JWT-shaped substring there: three
base64url segments separated by dots, each at least 10 characters long. This
covers an older token that `dexcli` no longer remembers.

`dexcli` does not retry a call that Dex rejects with `UNAUTHENTICATED`, and it
keeps the rejected access token for later calls of the same command. Each
command exchanges the API key for a new token when it starts, so rerun a command
that failed because its token was revoked.

Combining API key settings with a bearer token setting, or setting `--token-url`
or `--server-id` without an API key, is a usage error that exits with status 2.

### Connect over TLS

Commands use plaintext gRPC by default. When the server, or a gateway in front
of it, terminates TLS, pass `--tls` or set `DEX_TLS=true`:

```bash
dexcli --server orders.dex.example.com:443 --tls \
  --api-key-file ~/.dex/api-key \
  --token-url https://auth.example.com/oauth/token --server-id orders-production \
  flow search --query 'ExecutionStatus = "Running"'
```

- `--tls` or `DEX_TLS` dials with TLS 1.2 or later and verifies the server
  certificate against the system root CAs. `DEX_TLS` accepts the values of Go's
  `strconv.ParseBool`, such as `true`, `false`, `1`, and `0`; any other value is
  a usage error. `--tls=false` overrides `DEX_TLS=true`.
- The certificate must match the `--server` host, which `dexcli` also sends as
  the TLS server name (SNI). `--tls-server-name name` or `DEX_TLS_SERVER_NAME`
  overrides that name, for example when `--server` is an IP address.
- `--tls-ca-file path` or `DEX_TLS_CA_FILE` adds the PEM certificates in the
  file to the system root CAs, for a server whose certificate a private or
  self-signed CA issued. A file without a PEM certificate fails the command.
- `dexcli` negotiates HTTP/2 with ALPN `h2`. A TLS-terminating load balancer or
  gateway must accept `h2` and forward gRPC to Dex over HTTP/2.

`--tls-ca-file` and `--tls-server-name` without TLS are a usage error that exits
with status 2. TLS never falls back to plaintext. The bearer token or API key
access token is sent on every call over either transport. Without `--tls`, it
crosses the network unencrypted, so use plaintext only on loopback or a
protected network. The TLS settings apply to the FlowService connection only;
the API key exchange at `--token-url` always verifies the token endpoint
against the system root CAs.

## View a remote server in Dex Web

`dexcli web` serves the embedded Dex Web UI against the existing server given by
`--server`, instead of starting one like `dexcli dev`. It uses the same TLS and
credential settings as the other commands.

`dexcli dev` and `dexcli web` use gzip for eligible Dex Web assets and API
responses when the browser accepts it.

When the remote FlowService port is bound only to the remote host's loopback
address, open an SSH tunnel. `ssh -N` stays in the foreground, so run it in one
terminal and leave it running:

```bash
ssh -N -L 8801:127.0.0.1:8801 operator@dex-host
```

In another terminal, start Dex Web:

```bash
dexcli --server 127.0.0.1:8801 web
```

Then browse http://127.0.0.1:8802. Flags: `--bind-address` (default
`127.0.0.1`), `--web-port` (default `8802`; `0` picks a free port),
`--flow-rendering-dir`, `--history-wait-timeout` (default `50s`, range `1s`
to `5m` inclusive), `--flow-definition-cache-dir` and
`--flow-definition-cache-max-bytes` (default `67108864`; `0` turns the uploaded
Flow definition disk cache off), and `--open` (default true; `--open=false` skips the
browser). A running `dexcli dev` also uses ports 8801 and 8802; to run both,
pick another local tunnel port and Web port:

```bash
ssh -N -L 18801:127.0.0.1:8801 operator@dex-host
dexcli --server 127.0.0.1:18801 web --web-port 18802
```

Startup calls FlowService `HealthCheck` and fails when the server or tunnel is
unreachable. It also runs the `version check` protocol negotiation and prints a
warning on a mismatch. `--timeout` bounds only these startup checks; the running
Web server and its FlowService connection are not limited by it. Connector setup
is disabled because Connector configuration is local to `dexcli dev`. Ctrl+C
stops Dex Web and leaves the server running.

Dex Web has no authentication: anyone who can reach its port can operate Flows
on the server with your credential. Keep `--bind-address` on loopback;
`dexcli web` prints a warning for any other address. Keep the server's
FlowService port bound to the remote host's loopback address too.

## Visualize Flow source

Render a static possible-path graph from one Go, Python, TypeScript, Java, or Rust Flow source file in
your local browser:

```bash
dexcli visualize ./order_flow.go
```

The command starts a local Flow Rendering page, opens it in your default
browser, and keeps serving the graph until you press Ctrl+C. Use **--json**
when you need the versioned Flow Definition Graph for Dex Web or another tool.
Without **--out**, **--json** writes the graph to stdout. Choose another prefix
with **--out**:

```bash
dexcli visualize ./order_flow.py --json
dexcli visualize ./order_flow.go --json --out ./build/order-flow
dexcli visualize ./refund_flow.go --schema-version 2.0 --json --out ./build/refund
dexcli visualize ./order_flow.ts --language typescript --schema-version 2.0 --json
dexcli visualize ./OrderFlow.java --language java --json
dexcli visualize ./order_flow.rs --language rust --json
dexcli dev --flow-rendering-dir ./build
```

Open **Designs** in Dex Web to browse the loaded definitions. The page
renders the graph interactively. A Flow frame contains Step frames, with WaitFor
paths above Execute decisions. Conditional returns are grouped below dispatch
diamonds. Channels, Attributes, RPCs, Streams, folded SubFlows, and diagnostics
can be shown or hidden independently. Streams are hidden by default. Dex Web
reads the directory on each definition request, so changes appear on the next
page load.

Java visualization requires JDK 17 or newer. Use `--java` or `DEX_JAVA` to
choose the executable. The flag takes precedence, and the default is `java`
on `PATH`.

Rust visualization requires Cargo and Rust 1.97 or newer.
Select Cargo with `--cargo` or `DEX_CARGO`. The flag takes precedence over
the environment variable. The default is `cargo` on `PATH`. The first run
builds the analyzer in about 5 to 30 seconds. Cache the
`dexcli/flowviz-rust` subdirectory of the user cache directory in CI
(`~/.cache` on Linux and `~/Library/Caches` on macOS).

For Rust, put `// dex:group` and `// dex:explanation` directly above the Step
struct, or above its `impl Step` when the struct has neither directive.
Put `// dex:indexed-attribute` above the indexed Attribute declaration and
`// dex:field` above the function bound to `GetDexSummary` or `GetDexDisplay`.
The Start form uses the starting Step's `type Input` or the Flow's
`type StartInput`. Keep custom input types and nested types in the source file.

Python and TypeScript FDG 2.0 read `dex:group` and `dex:explanation` comments
directly above local Step classes, using `#` and `//`, respectively. Python
decorators may appear between the comments and class. Connector packages ship
[`dex-connector.json`](internal/flowviz/dex-connector.schema.json) inside the Python
import package or next to npm's `package.json`. The manifest maps exported
factories to static config fields, branches, resources, and ConfigurationUI.
Operation factories may also carry an input type, an input JSON Schema, a
model-facing description, and an `agent` block. The analyzers check their shape
and do not use them.
Python resolves installed packages with `--python /path/to/venv/bin/python`;
TypeScript walks `node_modules` from the source directory. Neither analyzer
imports the application. Python runs with `-I -S`, which disables automatic
`site` initialization, so `.pth` import lines and `sitecustomize` never run;
plain `.pth` directory lines are still searched.
A registration that calls a package without a manifest reports
`connector_manifest_missing`, and two Steps with one Step type report
`duplicate_step_type`.

Python and TypeScript register each Step instance by its static Step type.
Several instances of one class may use different types returned as literals or
bound through constructor arguments and class attributes. The SDKs resolve an
instance target by object identity, so a target must reach the registered
object through names that are each bound once: module variables, Flow fields,
Step fields set in the constructor, or function locals. Literal `StepRef` names
and a class with one registered instance also resolve. An inline constructor or
any other instance is a different object and reports `unknown_step_target`.
Rebound or shadowed names, fields changed outside the constructor or read
during construction before their assignment, decorated Python Step classes, and
Step classes that extend other classes fail closed with blocking diagnostics.
So do rebound Dex import or module names, wildcard imports, Flow or Step
objects passed to functions outside a field access or local constructor,
TypeScript Flow or Step objects that escape (any use other than a field
read, a declared method call, registration, a Dex target, or a checked alias),
Python attribute-interception methods such as
`__getattribute__`, methods reassigned outside the class body, and class or
member decorators other than Dex `rpc`, `typing.final`, `dataclasses.dataclass`,
`staticmethod`, `classmethod`, `typing.override`, and a sole built-in `property`
whose name is not a field or a Step or Flow method that Dex calls. The analyzer does not
follow objects into other modules.
Decisions hidden in callbacks remain unsupported.

By default, TypeScript analysis loads the `typescript` package that the source
project resolves (`node_modules`, a parent directory, a package self-reference,
or `NODE_PATH`), and that package runs as code. For untrusted source, pass a
trusted `typescript` package directory with `--typescript-compiler` or
`DEX_TYPESCRIPT_COMPILER`. The analyzer then loads only that package, in a
Node.js process without `NODE_*` environment variables. An empty value is a
usage error. `node` comes from `PATH`, so keep the analyzed tree's directories
out of `PATH`. The analyzer reads Step registration, direct
`goTo`, `goToMany`, `gracefulComplete`, `forceComplete`, `forceFail`, `deadEnd`,
`forceCompleteIfChannelsEmpty`, and cancellation decisions, plus
`ExecuteFailure.proceedTo` in `getStepOptions`. For `waitFor`, RPC handlers,
`handleTimeout`, and resource access it accepts an explicit list of shapes and
blocks every other shape:

- A Wait is a `Wait` factory call in the `return`, or a `const` declared
  directly in `waitFor` that is only returned. Each argument is a condition
  call written in place: `Timer.byDuration`, `SubFlow.run`,
  `ConditionCombination.of`, or a Channel, ChannelMap, or Join condition on a
  resource reference. A `waitFor` that only throws is a failure Wait.
- An RPC returns an `RPCResult` object literal, nothing, or a call to a Flow
  method or file function. `nextSteps` and `cancelingSteps` are array literals
  in that object, or a block `const` array literal referenced only there.
  `handleTimeout` follows the Execute rules.
- A resource reference is a module-level resource name, including a
  module-level alias, or a `this` field chain that leads to one. An access
  calls a method by name or string literal key on it, directly in the handler
  or helper body. A `bufferedText` writer is a `const` used only by calling its
  methods. Method and function declarations called directly by name are
  followed six calls deep unless they call themselves or reassign or
  destructure a parameter.
- Every `return` ends its path, and unreachable statements add nothing.

Other shapes report `hidden_dex_wait`, `dynamic_wait_condition`,
`hidden_dex_decision`, `dynamic_step_target`, or `dynamic_resource_access`.
The last one covers resource access in nested functions, calls on local
aliases, helpers used as values or through `call`, `apply`, or `bind`, writes
to resource members, classes that extend resource classes, and a resource
method called with a Dex `Context` on a receiver that is not a resource
reference. Literals, functions, and new `Map`, `WeakMap`, `Set`, and similar
builtins are not checked. The graph describes source written in these shapes in
good faith; for untrusted source the guarantee is that the analyzer never runs
it with `--typescript-compiler`. The graph uses the Go analyzer's node IDs and
Wait types. Pass `--flow` to select a registered Flow type from a file with
multiple Flows. See the
[Flow visualization reference](../docs/reference/web/flow-visualization.mdx).

Flow Definition Graph 2.0 also records the registered Go start Step type and a
recursive start-input schema. The analyzer follows JSON field names, ignored
fields, pointers, and `omitempty`; it recognizes nested and imported structs,
string and integer enums, RFC3339 `time.Time`, slices, fixed arrays, and
string-key maps. Integer bounds are emitted as decimal strings.

Recursive types, nesting beyond 32 levels, non-string map keys, interfaces,
functions, channels, `[]byte`, conflicting anonymous fields, JSON `,string`,
and custom JSON codecs are not form-safe. The analyzer reports a
`v2_start_input` warning and omits `v2.start`; the rest of the Version 2 graph
remains available.

Python analysis requires Python 3.11 or newer. Pass `--python /path/to/python`
to select an interpreter. The analyzer parses Python with the standard-library
AST and never imports or executes the application module. It resolves static
Flow resource aliases and records RPC and Step Attribute locks as
`resource_lock` relations.

Go analysis requires a local Go toolchain and a module/package that passes type
checking. Step registration, transitions, waits, RPC next Steps,
execute-failure recovery targets, and persistence resource definitions must be
directly visible in that file. A resource, registered Step, Step handler, Flow
method, or RPC declared in another file in the package produces a blocking
diagnostic naming that file. Resource access may also be in functions and
methods of the same package that a handler calls. The
analyzer follows those calls up to six levels deep, including calls inside loops
and function literals, and binds a resource argument to the matching parameter.
Such an edge records the helper as `metadata.via: helper` and
`metadata.function`. Wait conditions and Execute decisions are structured node
details rather than labels inferred from edges. Go SubFlow conditions include the
registered child Flow type and zero-based argument index within Until, AnyOf,
or AllOf. Condition helpers in the same package are followed up to six levels
when they have one return expression. Recursive or dynamic helpers remain
unknown. A SubFlow node's metadata.flowType and metadata.sourcePath reference
the child's registered type and source file, with the path relative to the
parent source file. When both definitions are loaded, the child name links to
its graph. Pending child waits survive parent run switches. Channel edges run from
publishers through the Channel to consuming WaitFor paths. Attribute edges run
from writers through the Attribute group to readers. Terminal decisions and
cancellation remain inside their Execute card. The graph also records repeatable
best-effort Step Stream writes. Python synchronous Step generators and
asynchronous Step handlers are both recognized. Heartbeat checkpoints are
runtime details and are omitted. Step Stream progress from an RPC or Flow
timeout handler produces the blocking `step_progress_outside_step` diagnostic,
including access through same-package helpers or buffered writer aliases. Creating
a `NewBufferedTextStream` in either handler also fails, even before its first
`Write`. The diagnostic names the handler, Stream, and helper location. Move the
output to a Step; an RPC can publish a Channel message or return `NextSteps`.
Business helpers may remain in
other files, but they must not hide Dex control flow. Dynamic targets produce an
Unknown node and a blocking diagnostic. The default renderer still shows the
partial graph. With **--json**, a partial JSON artifact is written, and the
command exits with status 1.

Graph Flow and Step names are the names the Go SDK registers. Without an
override, a Flow or Step is named by its Go type without package or pointer,
such as `ThreadApprovalFlow` or `initializeThread`. Name each Flow type after
its domain, never just `Flow`. A generic Flow or Step has no default name and
needs a `GetFlowType` or `GetStepType` override. `GetFlowType` and
`GetStepType` overrides are exempt from the same-file rule: they may be declared
in any file of the package or promoted from an embedded type, and every return
must be the same compile-time string. An empty string keeps the default name.
Dex rejects Step types that contain `/`, `$`, or `:`.
Names the analyzer cannot know produce `dynamic_type_name`,
`generic_flow_type_name`, or `generic_step_type_name`. Step nodes are
keyed by Go type, so registering one Go type or generic Step more than once
produces `duplicate_step_type`. Regenerate definitions after upgrading **dexcli** so
Dex Web v2 keys match the Worker.

The command generates Flow Definition Graph 2.0 for Go, Python, TypeScript, Java, and Rust.
Each Step needs a group and an explanation.
All five analyzers read Indexed Attributes, Summary, Display, and the Start
input schema. Go, Python, and TypeScript also read Actions.
The contract declares Indexed Attributes, the fixed `GetDexSummary` and
`GetDexDisplay` RPCs, editable Display fields, and conditional Action RPCs.
Every Version 2 Step must declare exactly one `dex:group` and one
`dex:explanation text:"..."` directive. The explanation is one sentence that
states what the Step does; it is stored on the Step node as
`metadata.explanation`. Directives use unordered named `name:value` arguments.
Repeated directive lines retain source order; no `order` property is generated.
Keep Step, Attribute, and RPC declarations and their directives in the Flow
source file. Keep custom Start input types in that file for Python, TypeScript,
Java, and Rust. Go can resolve imported Start input types.

Version 2 also recognizes operation-specific Connector factories such as
`openai.NewCreateResponseStep`. Recognition uses the config's canonical
Connector SDK marker and generated field metadata, not a list of connector or
function names. The generic SDK `MustNewQueryStep` and `MustNewMutationStep`
escape hatches remain supported. Put the factory call directly in `DefineStep`
or `DefineStartStep` and use an inline config literal. `StepType`, annotations,
named `GoTo` branch targets (or generic `GoToBranch` targets), `StepRef` names,
Result Attributes, Streams, and `ProceedToOnExecuteFailure` targets must be
statically visible. Factory annotations supply the Step group and
explanation, so factory Steps do not need local directives. Branches become
labeled transition edges; Result Attributes and structured/text Streams become
write edges. Dynamic config, branch slices, targets, or resource references
produce blocking diagnostics.

Connector Steps and Trigger bindings may also declare a static
`ConfigurationUI`. Each entry selects a manifest-owned reusable UI unit and
maps its output ports to JSON Pointers in that use's configuration object.
Version 2 copies this composition into `metadata.connector.configurationUI` or
the Trigger binding definition. Unit IDs, instance IDs, bindings, and their
ordering must be visible in the inline Go composite literal; dynamic
configuration produces a blocking diagnostic.

Version 2 reads Action labels, conditions, and required permissions from direct
Go `RPCOptions.Action` registrations. Each Action must use exactly one
`ActionRequiresPermission`. Permission keys start with a lowercase letter and
contain lowercase letters, digits, dots, or hyphens. Display field directives
use `ui-slot`, emitted as `uiSlot`; the former `slot`, Action, and condition
directives are not supported.

An Action input directive may add `capture:qr-code` to a `source:user`
`value-type:string` field. The analyzer copies this optional hint into the
Version 2 catalog. Unknown capture modes, non-string fields, and
Attribute-sourced fields are blocking diagnostics. Omitting `capture` preserves
the existing text input contract.

Go `StartFlow` calls with a statically known starting Step input produce
`start_flow_input_type_mismatch` when their payload is not assignable to that
input. This is always an error, with or without
`--lint app`: the SDK rejects it locally before sending the start request.
Pass the actual typed value, or declare `dex.None` and pass `nil` when the
starting Step needs no input. Pointer/value mismatches remain distinct;
legal `nil` pointer, map, slice, or interface inputs are accepted.

The check covers calls in the Flow file and same-package helpers reached by
handlers. It reads one `DefineStartStep` from a directly returned Step slice
literal in the target Flow's `GetSteps`, including target Flows in other
files or imported packages. Dynamically selected Flows, generic Flow types,
interface-valued payloads, and unresolved registrations remain unchecked.

Go Step methods, RPCs, and timeout handlers receive AttributeMap values and
pending Channel messages only when their options select them. A read of
unselected state fails at run time, so visualize reports it as a blocking
diagnostic:

| Code | Read |
|---|---|
| `attribute_map_read_not_loaded` | `AttributeMap.Get` with no whole-map or instance load of the map |
| `attribute_map_enumeration_not_loaded` | `AllInstanceKeys` or `MapSize` without a whole-map load |
| `attribute_map_instance_not_loaded` | `Get` of a constant key that no constant instance load names |
| `channel_messages_not_loaded` | `PendingMessages` or `FindPendingMessage` with no Channel or ChannelMap load |

Writes, `Size`, ChannelMap keys and sizes, wait conditions, and
`GetConditionResults` need no load. Loads come from the Flow's package:
`GetStepOptions`, `WithStepOptions` on every `GoTo` or `MovementOf` into the
Step, and `ProceedToOnExecuteFailure` targets for Steps; `RPCOptions` in
`DefineRPC`, and `Load`/`LoadMessages` selections in any call that passes the
RPC method value (such as `InvokeRPCWithOptions`) for RPCs; and
`FlowTimeoutHandlerOptions` values for `HandleTimeout`. Option values may be
literals, package variables, local variables with field assignments, or
same-package function results. Self-appending option slices and cyclic local
aliases are evaluated as a union of their known contributions. This includes
appends to option fields, assignments to helper parameters, pointer copies,
and empty slices created with `make`. Dependencies are expanded iteratively;
each traversal deduplicates references to the same variable and scope.
Recursive helpers, helper calls deeper than six levels, and expansions
exceeding 10,000 expressions are treated as unresolved options. A read in a
helper is reported at the handler's call in the Flow file, and the message
names the helper's file and line.

When another package selects an RPC's map instance at invocation, declare it
on the RPC method with `// dex:invocation-load attribute-map:<name>` or
`// dex:invocation-load channel-map:<name>`, using the map's Dex name. The
directive satisfies instance reads, not enumeration. An unknown name produces
`invocation_load_directive`. Options that cannot be evaluated, such as values
returned by another package, keep the default mode silent for that read.

`--lint app` adds the opt-in Go application checks below. Python, TypeScript,
Java, and Rust also accept the flag and enforce FDG 2.0 Step groups and explanations. The
state-load and start-input errors above are reported in every mode.

| Code | Check |
|---|---|
| `state_load_unresolved` | a read needs a load, but the handler's load options cannot be evaluated |
| `connector_branches_merged_unread` | a Step receives two or more branches of one Connector Step, including `defect` or `uncertain`, uses the result, and never reads `result.Branch` or `result.Failure` |
| `action_state_not_rechecked` | an Action RPC never reads its `WhenAttributeMatches` Attribute or an Attribute it locks |
| `start_flow_request_id_missing` | `StartFlow` in the Flow file or a reached helper has literal options without `RequestID` |
| `cross_flow_read_not_found_unhandled` | a Step calls `InvokeRPC*` with no `errors.As` for `FlowNotActiveOrNotFoundError` or `FlowNotFoundError` on its call path |

```text
dexcli visualize SOURCE [--language auto|go|python|typescript|java|rust] [--schema-version 2.0]
                         [--flow FlowType]
                         [--lint app]
                         [--open=true|false]
                         [--json [--out PATH_PREFIX|-]]
                         [--python PYTHON_PATH]
                         [--java JAVA_PATH]
                         [--cargo CARGO_PATH]
```

Use `--flow` with the registered Flow type when the source defines multiple
Flows. If the name is missing or unknown, the diagnostic lists the available
Flow types. You can omit `--schema-version`. Its only accepted value is `2.0`.
Invalid command usage exits with status 2. See the
[Flow Definition Graph 2.0 schema](schema/flow-definition-graph.v2.schema.json).

**Since 1.47.23.** Java visualization requires JDK 17 or newer. The command
uses `java` from `PATH` by default. Set `DEX_JAVA` to the executable path or
override it with `--java`. Put `// dex:group` and `// dex:explanation` lines
directly above the Step class, `// dex:indexed-attribute` above the indexed
Attribute field, and `// dex:field` above the `@RPC` annotation for
`GetDexSummary` or `GetDexDisplay`. The Start form reads `getInputType()` or
the `Flow` type argument. Declare input classes, records, nested types, and
enums in the same file. See the
[Flow visualization reference](https://docs.superdurable.io/reference/web/flow-visualization#java-source-and-directives)
for directive syntax.

The friendly Flow commands are:

```text
dexcli flow start FLOW_ID --flow-type TYPE [--start-step-type TYPE]
                  [--input JSON|@FILE|-] [--attributes JSON|@FILE|-]
                  [--config JSON|@FILE|-] [--retry-policy JSON|@FILE|-]
                  [--step-options PROTOBUF_JSON|@FILE|-]
                  [--flow-timeout DURATION] [--flow-timeout-policy fail|cancel|handler]
                  [--id-reuse-policy previous-failed|not-running|disallow|terminate-running]
                  [--start-delay DURATION] [--ignore-already-started] [--request-id ID] --yes
dexcli flow wait FLOW_ID [--needs-results] [--wait-time DURATION]
dexcli flow search [--query QUERY] [--page-size N] [--page-token TOKEN] [--all]
dexcli flow summary FLOW_ID [--run-id RUN_ID]
dexcli flow state FLOW_ID [--run-id RUN_ID]
dexcli flow history FLOW_ID [--run-id RUN_ID] [--start-event-id N]
                    [--page-size N] [--page-token BASE64] [--all]
dexcli flow inspect FLOW_ID [--run-id RUN_ID] [--all-history]
dexcli flow watch FLOW_ID [--run-id RUN_ID] [--from-event-id N]
dexcli flow stop FLOW_ID [--run-id RUN_ID]
                 [--type cancel|terminate|fail|graceful-complete|force-complete]
                 [--reason TEXT] [--result JSON|@FILE|-] --yes
dexcli flow skip-timer FLOW_ID --step-type TYPE [--execution N]
                    (--condition-id ID|--condition-index N) --yes
dexcli flow wait-step FLOW_ID --step-type TYPE [--execution N] [--request-timeout DURATION]
dexcli flow update-config FLOW_ID --config JSON|@FILE|- --yes
dexcli flow time-travel FLOW_ID [--run-id RUN_ID]
                        --type beginning|history-event-time|step-type|step-execution-id|event-id
                        [--target VALUE] [--step-method wait-for|execute]
                        [--run-attempt N] [--sub-flow-reset-policy POLICY]
                        [--skip-writes-reapply] [--reason TEXT] --yes
dexcli flow clone-fork SOURCE_FLOW_ID --flow-id NEW_FLOW_ID [--source-run-id RUN_ID]
                       [--type current|beginning|history-event-time|step-type|step-execution-id|event-id]
                       [--target VALUE] [--step-method wait-for|execute] [--run-attempt N]
                       [--attributes JSON|@FILE|-] [--config JSON|@FILE|-] [--task-queue NAME]
                       [--flow-timeout DURATION]
                       [--id-reuse-policy previous-failed|not-running|disallow|terminate-running]
                       [--ignore-already-started] [--sub-flow-reset-policy POLICY]
                       [--request-id ID] [--reason TEXT] --yes
```

`POLICY` is `attach-else-restart` (the default), `attach-else-fail`,
`attach-else-reject`, `always-restart`, `always-fail`, or `always-reject`.
See the [dexcli reference](https://docs.superdurable.io/reference/cli#time-travel-and-clone-fork).

With the default JSON output, `watch` writes one object per line and exits when
the run becomes terminal. Stop and time travel operate on the current run by
default; pass `--run-id` to target an exact run. All mutating Flow commands require `--yes`, including in
non-interactive use.
`--step-method` is required with `--type step-execution-id` and invalid for other types.

`start --input` and every `value` in `--attributes` use natural JSON. Strings,
numbers, booleans, nulls, objects, and arrays are converted to Dex Values using
the SDK encoding rules. For example:

```bash
dexcli flow start order-123 --flow-type OrderFlow --start-step-type StartOrder \
  --input '{"orderId":"123","items":["book"]}' \
  --attributes '[{"key":"status","value":"new","index":{"type":"keyword"},"sync":true}]' \
  --yes
```

`--config` accepts a JSON object with optional `activeStepSearchMode` (`all`,
`wait-for`, or `disabled`), state-transfer thresholds, `stepDurability`
(`sync` or `async`), `attributeStoreNames`, `historyWindowEvents`, and
`offloadHistory`. It still accepts `deleteExpiredHistoryObjects` but ignores it and does not send it.
It rejects a non-null `workerTarget` because Dex
routes Flow work to pull Workers. `--retry-policy` uses
`initialInterval`, `backoffCoefficient`, `maximumInterval`, and
`maximumAttempts`; intervals are Go duration strings. `--step-options` accepts
protobuf JSON because it mirrors the full nested StepOptions message. When a
Flow timeout is set without `--flow-timeout-policy`, the server's `fail` default
applies because dexcli cannot inspect the application's Flow registry.
Only one option in a `start` command may use `-`, because stdin can be consumed
once.

`historyWindowEvents` sets about how many of the newest history events the run
keeps for history reads and Time Travel. At `flow start`, omitting it uses the
server's `history.windowEvents` setting. At `update-config`, omitting it keeps
the run's current value; an update cannot reset an override back to the server
default. On server-zd 0.1.38 and later, `0` sets an unlimited window: it turns
off pruning by event count and keeps the run's history from its current window
start on. History that was already pruned does not come back, history objects
that pruning already passed may still be deleted, and a run that started before
server-zd 0.1.23 without history offload is still pruned by its recorded byte
limit. The server records `0` as `2147483647`, which `flow state` then shows.
The run's FlowStartedOrContinued history event carries its Flow configuration
at start, including a window inherited from its parent, so it does not show
later changes; read those with `flow state`. A Clone Fork's event can also carry
the source run's override. The server rejects a negative value. When
`history.maxWindowEvents` is nonzero, it also rejects a finite value that
exceeds that setting. For example, keep more history on an
active Flow:

```bash
dexcli flow update-config order-123 --config '{"historyWindowEvents":50000}' --yes
```

`offloadHistory` sets whether the run offloads its history to object storage.
Omitting it means true. An offloaded run uploads its history in segment objects
and later deletes it from the local disk. A run that does not offload keeps its
history on the local disk and never writes a history object. Set it to false for
many short runs that close soon after they start, to avoid one history object
per run. Set it only at `flow start`; a child Flow inherits it from its parent
unless its own override sets it. The server rejects it at `update-config` with
`INVALID_ARGUMENT`. For example:

```bash
dexcli flow start notification-42 --flow-type NotificationFlow \
  --start-step-type SendNotification --config '{"offloadHistory":false}' --yes
```

`deleteExpiredHistoryObjects` is deprecated and has no effect. dexcli accepts
the key so existing scripts keep working, but it does not send the value.
server-zd 0.1.23 and later ignore it for runs that start with them: such a run,
when it offloads its history, always deletes the objects of expired history
segments about one hour after the history window passes them. A run that
started under server-zd 0.1.22 still follows the value it recorded then. When
that value is false, its expired history objects stay until its retention ends.
To delete them sooner, set the field to true for that run with UpdateFlowConfig
through an older dexcli or SDK, or a direct gRPC request; see
[History offload](https://docs.superdurable.io/reference/server/configuration#history-offload).

## Upload Flow definitions

`dexcli flow-definition upload <path>... [--force]` stores Flow Definition
Graph 2.0 JSON files on the server. Directories are read recursively for
`*.json` files, with the same rules as the Go SDK's `ReadFlowDefinitionFiles`;
other JSON files, such as `package.json`, are skipped with a note on stderr.
The output lists each Flow type with its outcome: `CREATED`, `REPLACED`,
`UNCHANGED`, or `KEPT_EXISTING`. `--force` replaces a stored definition even
when it has a later generated time. `dexcli flow-definition list` prints every
Flow type that has a stored definition.

```bash
dexcli flow-definition upload ./build --server dex.example.com:8801
dexcli flow-definition list --server dex.example.com:8801
```

## Call any FlowService API

The installed binary contains the protobuf descriptor for its FlowService
version. Agents can discover and invoke every public RPC without server-side
gRPC reflection:

```bash
dexcli api list
dexcli api describe GetAttributes
dexcli api call GetAttributes --data '{"flowId":"order-123","allKeys":true}'
dexcli api call SetAttributes --data @request.json --yes
printf '%s' '{"flowId":"order-123"}' | dexcli api call GetFlowSummary --data -
```

`api call` accepts canonical protobuf JSON: lower-camel-case field names, enum
names, and base64-encoded bytes. Unlike friendly Flow commands, it deliberately
does not hydrate or reshape values. Mutating RPCs require `--yes`.

Successful commands write only their result to stdout. Failures write a JSON
object to stderr with the operation, error kind, gRPC code/name, and status
details when supplied. Usage and missing-confirmation failures exit with status
2; connection and RPC failures exit with status 1.

## Administer the active server process

`dexcli admin describe` calls AdminService `DescribeActiveNode`. It prints the
`nodeId`, `nodeEpoch`, and `holderProcessId` of the active server process behind
`--server`, and changes nothing. It fails with FailedPrecondition while a step
down or its hold-off is in progress, and with Unavailable when no server process
is reachable. Then wait past the hold-off and describe again.

`dexcli admin step-down --yes` calls AdminService `StepDownActiveNode`. The active
server process stops serving, waits briefly for in-flight commits, and releases
its lease. Another process of the same node ID can then take over. After the
release, the call waits for a takeover for up to `leaseReacquisitionHoldOff`.
Without a takeover, the stepped-down process takes the lease back.

Every step down request carries a precondition: the node ID and node epoch of
the process to step down. A process that does not match answers
FailedPrecondition and changes nothing. The flags combine as follows:

- Neither flag: the command first calls `DescribeActiveNode` and expects the
  node ID and node epoch it returns.
- `--expected-node-id` alone: the command describes first, refuses without
  stepping anything down if the server reports another node ID, and otherwise
  expects that node ID and the described node epoch. This guards a first run
  against a wrong `--server`.
- Both flags: the command sends them as they are, without describing.
- `--expected-node-epoch` alone is a usage error.

If the first describe fails, nothing is stepped down, and the error output
carries `stepDownOutcome: notAttempted`. A step down in progress may be one that
you or someone else already started. Wait past the hold-off, run
`dexcli admin describe`, and step down again only if the switchover you wanted
has not happened.

The command prints:

- `expectedNodeId` and `expectedNodeEpoch`: the precondition it sent;
- `nodeId`, `releasedNodeEpoch`, and `leaseReacquisitionHoldOff`;
- `leaseHolderAfterStepDown`: `takenOverByAnotherProcess`,
  `takenBackByThisProcess`, or `unknown` when neither was confirmed;
- `activeNodeEpoch` and `activeHolderProcessId` of the process that holds the
  lease, or `leaseHolderUnknownDetail` when it is unknown.

Node epochs are decimal strings, as in protobuf JSON. The command requires
`--yes`. The default `--timeout` is 2 minutes, well above the drain bound, the
hold-off, and one lease acquisition attempt. An explicit `--timeout` before or
after the subcommand replaces it.

DeadlineExceeded, Canceled, or Unavailable means the outcome of the step down is
unknown. The error output then carries `stepDownOutcome: unknown`, the
`expectedNodeId` and `expectedNodeEpoch` that the call used, and a `hint`. Retry
only with those same values, never with values that `dexcli admin describe`
prints after the failure: they identify whichever process is active by then. If
describe now shows another node epoch or holder process ID, the step down
already happened, so do not retry. A retry with the original values would then
fail with FailedPrecondition and change nothing. Do not run the command again
without these flags; it would describe and step down whichever process is active
now. On a single replica, a step down
stops serving for about one hold-off, and then the same process takes the lease
back with a new node epoch.

Both commands use the regular server, credential, TLS, timeout, and output
flags. When the server configures authentication, the credential must be a JWT
whose issuer's `jwt` authenticator lists one of the token's audiences in its
`adminAudiences`, which is empty by default. Static tokens never qualify. The API
key exchange sends only the server ID and the API key, so `dexcli` cannot ask
for an admin audience. It works for admin commands only if the token endpoint
itself issues tokens with an admin audience for that key. A server without
authentication, such as the local dev server, needs no credential, so anyone who
can reach it can step it down.

## Build and test

Requirements are Go 1.26+, Node.js 22+, and a `dex-server-zd` binary for dev
integration tests. Set `DEX_SERVER_ZD_BINARY` or put it on PATH. The Flow
visualization tests also run `python3` (3.11+) and load the TypeScript compiler
from `web/node_modules`, so run `npm ci` in `web` first.

```bash
make -C cli build
make -C cli test
make -C cli integration-test
make -C cli integration-test TEST_ARGS='-run TestVisualizeSubFlow'
```

The Web build is embedded into the resulting `cli/dexcli` binary. Running that
binary does not read `web/`, `node_modules`, or the source tree.

## Troubleshooting

- “dex-server-zd was not found”: reinstall `dexcli` with Homebrew.
- “address is already in use”: an explicit `--dex-port` or `--web-port` is
  taken. Stop that process or pass another port. Unspecified Dex ports are assigned automatically.
- “Temporal engine was removed”: remove Temporal-specific flags and use
  `--zd-data-dir` and `--zd-config` for server-zd storage and settings.

## Version compatibility

`dexcli version` continues to print build metadata. Use `dexcli version check`
to call `GetServerInfo` and compare dexcli's inclusive Server protocol interval
with the Server interval:

```shell
dexcli version check --server dex.example.internal:8801 --output json
```

The command reports both artifact versions, both intervals, the highest common
protocol, and `compatible`. It exits 0 only for a valid overlapping interval.
Connection failures, an unimplemented RPC, invalid intervals, and nonoverlapping
intervals produce a structured error and exit 1. The dexcli artifact version is
injected by the release build and is diagnostic only.

## License

[Sustainable Use License 1.0](LICENSE), with legacy portions under their
original terms as described in [LEGACY_NOTICES.md](LEGACY_NOTICES.md).
