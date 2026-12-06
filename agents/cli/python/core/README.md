# dex-agents-cli-core

`dex-agents-cli-core` (import `dex_agents_cli_core`) is the shared CLI core of the Python
Dex Agents CLI commands, such as `dex-agents-claude-sdk`. Each command is a
thin harness package. It builds the agent session Flow of one agent framework
and calls `dex_agents_cli_core.run_agent_cli`. The CLI core does everything else:

- reads `~/.dex/agents/<name>.yaml`, the shared format in
  [`agents/cli`](../../README.md), and creates it on first run;
- reuses the machine's running `dexcli dev`, or starts one, and downloads
  `dexcli` when it is not installed;
- offers connector tools from the connectors MCP server and local tools for
  files, shell commands, web pages, and a browser;
- runs the Worker in the command's process and chats with one session in the
  terminal.

The TypeScript CLI core in `agents/cli/typescript/core` has the same
behavior and the same concepts, with the same names in camel case.

## Running a command

```text
dex-agents-<name> [run|init|connectors|sessions] [options]

  run          Chat with the agent in this terminal (the default).
  init         Create or replace the configuration file.
  connectors   List the connector tools and the Dex Web connections.
  sessions     List this command's sessions.

  -c, --config <file>   Configuration file (default ~/.dex/agents/<name>.yaml).
  -y, --yes             Write and use the defaults instead of asking.
  -r, --resume <id>     Continue a session.
  -m, --model <id>      Override the configured model.
      --plain           Chat in plain text lines, without the dexcli terminal UI.
```

Without a configuration file, `run` asks the `init` questions at a terminal
and writes the file. With `--yes` it writes the defaults without asking.
Without a terminal it runs on the defaults, writes nothing, and says to run
`init`. A file that fails the rules stops the command with the error code and
JSON Pointer, such as `schema at "/local_tools/shell/allow" (schema keyword type)`.

The exit code is 0 on success; 1 for a failure at run time, such as a Dex
server that does not start, an explicit `connectors.mcp` URL that does not
answer, or a turn or session that failed during the chat; and 2 for a
usage or configuration error. Ctrl-C at an `init` question exits with 130, and
Ctrl-D there exits with 1; neither writes a file.

### Sessions and execution environments

Since 0.6.8, every new session has the harness's `flow_type` itself and its
own task queue: `s-` and the first 20 lowercase hexadecimal characters of the
SHA-256 of the session ID in UTF-8, from `session_task_queue`. Only the
command that has the session open pulls that queue, so the session's Steps and
RPCs run there, and a session that no command has open does not run. A
message that Dex Web sends to it waits for a command within the server's RPC
dispatch wait, then fails.

The command runs two Workers. The session Worker pulls the open session's task
queue with the harness's Flow type; each queue gets a new app Worker ID,
`dex-agents-<name>-<host>-<pid>-<n>`. The other Worker pulls the default task
queue with this environment's environment-hashed Flow type, so sessions that
earlier releases started keep running and resuming here. The harness's
`create_session_flow` is called once for each Flow type.

Opening a session of the harness's Flow type follows these steps:

1. Read `SessionTerminalLease` with `get_attributes`, which needs no Worker.
2. While another terminal's lease has not expired, wait and pull nothing.
3. Otherwise start the session Worker on the session's task queue, then
   acquire the lease through the RPC, which that Worker serves.
4. When the acquire fails because another terminal won, stop the session
   Worker and wait again. When its answer never arrives, such as after a
   timeout, read the stored lease: this command's holder counts as the
   acquire's confirmation; another holder or none stops the session Worker;
   a failed read keeps the session Worker within its pull permit, below,
   until the next attempt decides.
5. On exit or on a terminal UI switch, release the lease while the session
   Worker still serves the RPC, then stop it.

The lease TTL is 600 seconds unless the configuration file's
`sessions.lease_ttl_seconds`, from 10 to 3600, sets it.
`DEX_AGENTS_SESSION_LEASE_TTL_SECONDS`, from 1 to 3600, overrides both; any
other value of it is ignored. See
`CommandEnvironment.resolve_session_lease_ttl_seconds`. Changed in 0.6.9: the
TTL was 15 seconds and came only from the variable.

One pull permit, `SessionPullPermit`, bounds how long the session Worker
pulls without a confirmed lease. It is armed when the Worker starts pulling,
before the first acquire is sent, and runs until that moment plus the TTL
minus a fifth of the TTL, on the monotonic clock, so a change of the wall
clock never moves it. Only an acquire or renewal that the session confirmed
extends it, to that request's send time plus the same span. Every lease read,
acquire, and renewal is bounded by the time the permit has left, and a
renewal, sent every third of the TTL, also by one renewal interval.
When the permit expires, whatever is in progress, the session Worker stops
pulling first, and its listeners hear only after the Worker's close stopped
new tasks. An answer that arrives once the deadline passed expires the permit
at once, even before its timer fires. Each permit gets its own Worker, and
leaving a session cancels its permit for good, so an old permit never stops a
newer Worker. Before the lease is held, the command then waits and tries
again: an acquire answer that arrives after the permit expired grants
nothing, and the next attempt pulls and confirms again. Once the lease is
held, the chat ends with one line and exit code 1 without releasing the
lease, so the lease expires before another terminal can take the session;
this also applies while a takeover cancels a turn, and the chat then never
starts. The line is the lease lost line when the stored lease already names
another holder, such as after the process was paused. In the terminal UI the
Worker host tells the launcher, which stops the terminal UI the same way. A
session from before 0.6.8 gets the same permit, armed at its first acquire;
its expiry ends the chat, and the shared Worker keeps pulling.

The acquire request carries this command's environment: the
`start_environment` values below. When the call gives the lease to a new
holder, the session stores them in `SessionLastTerminalEnvironment`. A command
that takes a session whose last environment had another host name, user,
configuration file, or workspace prints one line that names both
environments as `<user>@<host>:<workspace> (<configuration identity>)`. When a
turn was still running there, it refuses that turn's model and tool calls in
its own process before the session Worker pulls, and cancels the turn with
`cancel_turn`, trying again for up to 5 seconds while a short Step holds its
lock. It then waits up to 10 seconds for the turn to end. Only when the turn
is no longer active does it print that the turn was cancelled; otherwise it
prints that it could not confirm the cancellation and keeps refusing the
turn's calls. The lines and rules are in
[`agents/conformance/cli_session_task_queues.json`](../../../conformance/cli_session_task_queues.json)
and
[`agents/conformance/cli_session_lease.json`](../../../conformance/cli_session_lease.json).
`--resume` of another harness's session, or of another environment's
environment-hashed session, exits with code 2. So does `--resume` of a session
of the harness's Flow type whose task queue, read with
`AsyncClient.get_flow_state` without a Worker, is not its own, such as one
another client started on the default task queue; it fails before any lease
call. A server whose protocol has no named task queues, older than server-zd
0.1.30, stops the command with one line.

Sessions that releases before 0.6.8 started keep the environment-hashed Flow
type `<flow_type>-<suffix>` on the default task queue. The suffix is 6
lowercase base36 characters (`0-9a-z`). Take the SHA-256 of the UTF-8 text
`"<hostname>\n<user>\n<config identity>\n<workspace>"`: the user is the
numeric user ID, or the user name where there is none; the config identity is
the configuration file's real path, or `defaults` without a file; and the
workspace is its real path. Read the digest's first 8 bytes as an unsigned
big-endian integer, reduce it modulo 36**6, write it in base36, and left-pad
it with `0` to 6 characters. Tool settings do not count.
`namespace_session_flow_type` computes it, `session_flow_type` gathers the
values of this process, and every CLI core passes the cases in
[`agents/conformance/cli_session_flow_types.json`](../../../conformance/cli_session_flow_types.json).

Each new session records these values in its start input,
`AgentSessionStartInput.start_environment`, so a run shows where it was
started: `host_name`, `user_id`, `config_identity`, and `workspace` are the
hashed values, and `user_name` is the user's name, left out when the system
cannot tell it. They are not session settings and cannot change.

A Worker takes only the Steps of its own Flow type, so an approved write or
shell command of an environment-hashed session always runs as the same user,
with the same configuration file and workspace it was approved under.
Changing the workspace, the file, or the user starts a new hashed type:
`--resume` of such an older session then exits with code 2 and says to resume
it in its original environment.

`fork <session-id> [--at <message-number>]` (since 0.6.13) copies a session
between turns into a new session with `dex_agents.fork_agent_session`, then
asks whether to open it; without a terminal it prints the `--resume` line. The
fork gets a new CLI session ID. A source of the harness's Flow type gives it
the fork's own task queue, also when the source ran on a shared one, because
the opener accepts that type only on its own queue; an environment-hashed
source keeps its task queue. In the plain chat, `/fork [message-number]` does
the same for the open session and, on yes, releases it and opens the fork.
When the fork exists but cannot be opened, the error names it. The lines are in
[`session_fork.json`](../../../conformance/session_fork.json).

### The terminal chat

At a terminal, `run` hands the chat to the `dexcli` terminal UI; see
[The terminal UI](#the-terminal-ui). `--plain`, a run without a terminal, and
the fallbacks listed there use the plain chat that this section describes.

In the plain chat, each line is a user message. Model text streams as it arrives, and each tool
call prints a `[tool]` line when it starts and ends. A call that waits for
approval prints `[approval] <tool> <arguments>`; answer `y`, or `n` with an
optional reason. A question from the agent prints `[question]`; answer with the
text or a choice number, or an empty line to decline.

`/image <path>` attaches an image file to the next message. A leading `~` is
the home directory, and a relative path is relative to the current directory.
The command refuses a missing or special file, a file over `MAX_IMAGE_BYTES`
(3,750,000 bytes, checked before it reads the file), and bytes that are not
PNG, JPEG, GIF, or WebP; it prints `[image not attached]` with the reason. A
valid image is copied into the media store, which prints `[image attached]
chart.png (image/png, 48 KB)`, and goes with the next message. A message
carries at most `MAX_IMAGES_PER_MESSAGE` (20) images. When the harness's runner
does not implement `build_user_message_with_images`, the message is not sent:
the command prints `[not sent] this agent does not take images` and removes
the attached images.

The media store comes from `media.store`, built once when the command starts:
`auto` is a `LocalDirectoryMediaStore` at `~/.dex/agents/media`, and
`s3://<bucket>[/<prefix>]` is an `S3MediaStore`, with path-style addressing
when `media.endpoint` is set. Its credentials come from the environment or the
standard AWS chain. The S3 store needs the `dex-agents[s3]` extra in the
command's environment; without it, or with a store the core refuses, the
command exits with code 2. The connectors MCP source uploads the images of
connector tool results to the same store.

The first Ctrl-C during a turn cancels it (`cancel_turn`), and a second Ctrl-C
exits. Ctrl-C while idle, Ctrl-D, and `/exit` also exit. Exiting never ends the
session: it stays in Dex, and the command prints the `--resume` line that
continues it. New sessions are named `<name>-YYYYMMDD-HHMMSS-<6 hex digits>`.

`sessions` lists the sessions of the harness's Flow type and of this
environment's hashed Flow type. It loads up to 250 sessions of each, sorts
them by last activity, and says when more sessions exist. It prints one per
line: the ID, the status, the start time, and, when the session has them, the
time of its latest turn, its turn count, where it was last open as
`on <host>:<workspace>`, and its title, the first 80 Unicode code points of
the first message. The last environment comes from
`SessionLastTerminalEnvironment`, read for at most 8 sessions at a time; an
environment-hashed session shows this environment, and a session no command
has opened shows none. `sessions.summary` in the configuration file decides
whether the session Flow keeps that summary (`summary_attributes_indexed`):
`auto`, the default, keeps it only with `dex.server: auto`, because a Dex
server URL may be shared; `on` keeps it with any server; `off` never. The CLI
core passes the result to the harness as
`HarnessContext.is_session_summary_indexed`, and the harness builds its Flow
with `summary_attributes_indexed` set to it. The command refuses to start when
the Flow's persistence schema, or its `options.summary_attributes_indexed`,
differs, so a custom harness must honor the field. The check verifies what the
Flow declares; it does not sandbox harness code. A session that a release before 0.6.0 started has no title,
and has no time or turn count until its next turn:

```text
builtin-20261111-203123-3efeb4  running  started 2026-11-11 20:31  updated 2026-11-11 20:40  4 turns  on laptop:/home/ada/dex-agent-workspace  Find open issues about flaky tests
```

### The terminal UI

`run` on a terminal hands the chat to the `dexcli agents-tui` terminal UI,
following [contract 1](../../TERMINAL_UI_CONTRACT.md). `--plain`, a standard
input or output that is not a terminal,
`TERM=dumb` or no `TERM`, Windows, and a harness whose `terminal_interface` is
`TerminalInterface.PLAIN` always use the plain chat, before any `dexcli` probe.

The command then splits into three processes:

| Process | Runs | Terminal | Process group |
| --- | --- | --- | --- |
| Launcher (the command the user ran) | Configuration, `init` questions, the Dex server, `dexcli --describe`, the relay of local requests | Writes only before and after the handoff; its fds 1 and 2 point at the log meanwhile | The foreground one |
| Worker host (`<command> __worker-host`) | The harness, local tools, connectors, the Worker, and the session | Never: standard input is `/dev/null`, output goes to `~/.dex/agents/<name>.log` | Its own session (`start_new_session`) |
| `dexcli agents-tui --channel-fd <N>` | The chat screen; RPCs and Streams against Dex | Owns it | The foreground one |

The steps of a run:

1. The launcher stops what a killed Worker host left behind (below), finds
   `dexcli` as `dexcli dev` does, and runs `dexcli agents-tui --describe`
   (5 s). An older `dexcli`, no common contract, or no chat mode prints
   `Plain chat: <why>.` and continues in the plain chat. Since 0.6.8 so does
   a contract without the `launcher_session_switch` capability (before dexcli
   1.47.2): an in-place switch would show a session whose task queue no Worker
   pulls.
2. It starts the Worker host with a `socketpair` control channel, passes the
   actual fd number with `--control-fd`, and waits for `worker_ready`. A
   startup failure prints the Worker host's startup notices and exits with
   the code and message the plain chat would. A
   control channel that ends first stops the Worker host and continues in the
   plain chat. The session and Dex Web lines print before the handoff. The
   launcher sends dexcli dev and Worker host notices to the terminal UI with
   a 64 KiB budget for the notice array. A final warning counts omitted lines
   and points to the log. `worker_ready` carries the
   launch document's `capabilities`, including `reasoning_effort` with the
   harness's `supported_reasoning_efforts` when it declares any. The
   launcher adds `display.models` for `/model`: the configured model, the
   harness's `default_model`, then its `suggested_models`, each once.
3. It saves the terminal mode, installs SIGINT, SIGTERM, and SIGHUP handlers
   (never `SIG_IGN`, which `exec` would keep),
   points its own fds 1 and 2 at the log, and starts `dexcli` with copies of
   the terminal's fds, the channel fd, and only the allow-listed environment:
   no provider key, no `PATH`. It watches both children with a thread that
   waits for their real exit, because asyncio on Python 3.14 blocks its event
   loop on a child that only stopped (macOS `waitid` reports stops).
   On SIGTSTP, the launcher gives `dexcli` up to 300 ms to release the terminal
   and stop or exit before it stops itself. `fg` restores the chat.
4. A failure before `ready` (5 s from the spawn) restores the terminal mode,
   prints `Plain chat: <why>.`, stops the Worker host, and resumes the same
   session in the plain chat.
5. After `ready` the launcher relays `put_image`, `start_session`, and
   `list_connectors` to the Worker host and serves `open_url` itself. It keeps
   the one key table, the 4-request in-flight limit, and `cancel` for every
   method, so a stopped Worker host never takes them with it. When the Worker
   host exits, or its control channel ends and the launcher stops it, it
   sends `worker stopped` and answers every waiting and later relayed request
   with `host_stopped`. When the channel to `dexcli` ends, `dexcli` gets 1 s
   to exit, then SIGTERM, and SIGKILL 2 s later. A SIGINT that reaches only
   the launcher waits 1 s for `dexcli` to exit, forwards SIGINT, then sends
   SIGTERM 2 s later, and exits 130 without a plain fallback.
6. When `dexcli` exits, the launcher restores the terminal mode (and resets
   the screen when `dexcli` died) and prints no `--resume` line of its own:
   after `ready`, `dexcli`'s exit summary is the only one, because `/new` can
   switch sessions. (Before `ready`, and in the plain chat, the command prints
   it.) Then it sends
   `shutdown`, and waits 10 s, then SIGTERM, then after 2 s SIGKILL to the
   Worker host's group. The command exits like `dexcli`: 0, 1, or 130; 1
   after a `dexcli` SIGTERM or crash, or after the Worker host stopped; 143
   when the launcher itself got SIGTERM, which it forwards; 130 whenever the
   launcher got SIGINT. A malformed line from `dexcli` after `ready` fails the
   chat with 1 even when `dexcli` then exits 0. A closed channel followed by
   `dexcli` exiting by itself with 0, 1, or 130 within 1 s is a normal end,
   with no "The chat closed" line: the command exits with `dexcli`'s code, 1
   after a failed turn as in the plain chat, or 1 when the Worker host
   stopped. Any other exit by itself, such as 143, prints
   `The chat closed unexpectedly (dexcli exit N).` and exits 1.

`start_session` derives `<name>-YYYYMMDD-HHMMSS-<6 hex digits>` from the
request's key, and the same with 12 digits. Every StartFlow passes the key as
the request ID with `ignore_already_started`, so the Dex server returns the
session a key already started and refuses one another request holds. It tries
the long ID first when that Flow exists, then the short ID, then the long ID,
and answers `id_conflict` when other keys hold both. A resent key never starts
a second session while the server retains its run, even from a new launcher.

**The Worker host never outlives the launcher for long.** It stops in order
when the control channel ends, on `shutdown`, on SIGTERM, or when its
watchdog thread finds `getppid()` changed (checked every second). Once a
stop begins, the watchdog waits 15 s; then it sends SIGTERM to the
registered tool process groups, SIGKILL 2 s later to those left, and SIGKILL
to its own process group. So the Worker host and its registered tool groups
are gone within about 1 + 15 + 2 = 18 s of the launcher's death, plus
scheduling delay. On Linux the Worker host also sets `PR_SET_PDEATHSIG` to
SIGKILL: the kernel kills it with the launcher at once, before it can stop
its tool groups, so those wait for the leftover cleanup below. The bound
holds only while the
watchdog thread can take the GIL: a main thread stuck in native code that
holds the GIL defeats it, as do SIGSTOP and a kernel-level hang. A blocked
event loop or a blocking system call does not.

The shell tool runs each command in its own process group, which the Worker
host's group kill does not reach. So the shell tool registers the group right
after the spawn. It stops what the shell left in its group as in the plain
chat (see Local tools), and then reaps the shell and unregisters the group
under the registry lock that every signal takes too. So, while the Worker
host runs, it signals a group only while it holds the
unreaped leader. A failed registration kills and reaps the shell at once.
The Worker host
mirrors the registry in its run record,
`~/.dex/agents/run/<name>-<pid>.json`, with its own and the launcher's
identity: start time from `ps`, and a SHA-256 of the command line, never its
text, which can carry a secret. A later `run` with the
terminal UI on stops what a record names when the record's launcher is gone:
before each signal (SIGTERM, then SIGKILL 2 s later) it checks that the
process still has the recorded start time and group and leads the group, and
that a Worker host still has its recorded command line (a shell may replace
itself with its command, so a tool group's command line may change);
otherwise it only deletes the record. This cleanup is best effort, not a
proof of ownership: `ps` reports start times to the second, and the check
and the signal are separate steps, so a pid reused within the same second,
or between the check and the signal, could still be signaled. The check
right before each signal keeps that window small. On Linux, where the kernel kills the
Worker host with the launcher, this cleanup is what stops its shell groups.
It prints, for example,
`Stopped a leftover worker host (pid 4242) and 1 tool process group.`
Processes that a harness starts outside these groups, such as the ones Claude
Code's own tools start, are not covered.

`tests/test_terminal_ui_handoff.py` runs the real launcher and Worker host on
a pseudo-terminal against the contract host's `tui` role as `dexcli`, and
injects faults with SIGSTOP and SIGKILL. `tests/test_terminal_ui_rules.py`
runs the launcher's rules over every case file in
`agents/conformance/terminal_ui/`.

## The Dex server

`dex.server: auto` looks at the configured ports, 127.0.0.1:8801 for Dex and
8802 for Dex Web by default:

1. Nothing answers on the Dex Web port: the command starts
   `dexcli dev -open=false -dex-port <port> -web-port <port>` in the
   background in its own session, with its output in
   `~/.dex/agents/dexcli-dev.log`. It reads the ready output (`Dex Server:`,
   `Dex Web:`, `Connectors MCP:`), records the process and ports in
   `~/.dex/agents/dexcli-dev.json`. The command owns it from its spawn on and
   stops it when it exits; see below. With a payload key file, it adds
   `-codec-key-file=<absolute path>`.
2. Dex Web answers `/readyz` with its readiness JSON (`status: "ready"` and a
   non-empty string `source`), and within five seconds the Dex port answers
   as FlowService, reporting an unknown Flow as not
   found: the command reuses it. It checks this even for the `dexcli dev` it
   started itself. While Dex Web reports that Dex is starting, it waits up to
   a minute. With a payload key file, it also needs `GET /api/codec-server`
   to answer `configured: true`; otherwise it stops with exit code 1. A 404,
   which a `dexcli` before 1.47.18 answers, or `configured: false` means no
   codec server. A failed request, another HTTP status, or an answer that is
   not that JSON stops it with a line that says the codec server could not
   be checked.
3. Anything else answers: the command stops with exit code 1 instead of
   trusting it, because that service would stand in for Dex and the connectors
   MCP server.

These checks tell a `dexcli dev` from an unrelated service, but they
do not prove who owns the ports: another local user's process that binds them
first and answers the same way is not detected. Run on a machine you do not
share, or set `dex.server` and `connectors.mcp` to URLs you trust.

A `dexcli dev` that the command started stops when the command exits: on
`/exit`, the end of input, the Ctrl-C that exits, a failure, SIGTERM, or
SIGHUP. The command removes `~/.dex/agents/dexcli-dev.json` when the record
still names that process; it renames the record aside first, so a record
another command writes meanwhile stays. It then sends SIGTERM to the process
group, which includes `dex-server-zd`, and SIGKILL after 20 seconds, and prints
"Stopped the dexcli dev this command started." A SIGTERM, SIGHUP, or Ctrl-C
during those 20 seconds sends SIGKILL at once and exits with 128 plus the
signal number. The command signals the group only while its `Popen` has not
reaped `dexcli dev`, because after that the group ID may be reused. If the
group seems to have members after `dexcli dev` exits, it says that processes
may still run and prints a `kill` hint instead of signalling the group.
SIGTERM and SIGHUP cancel the command's task, so its cleanup runs, and the
command exits with 128 plus the signal number. On Windows, where event loops
take no signal handlers, Ctrl-C stays the usual KeyboardInterrupt, and the
command sends `dexcli dev`, started in its own process group, CTRL_BREAK_EVENT,
then ends its process tree with `taskkill /T /F`. A recorded `dexcli dev` is
checked with `WaitForSingleObject` there, because `os.kill(pid, 0)` would end
it. The `dexcli dev` state stays in `~/.dex/zd/<dex port>`, so a
later command that starts it again can `--resume` a session.

A command killed with SIGKILL, or one that crashes, cannot stop the
`dexcli dev` it started: it keeps running and its record stays. Later commands
reuse it and never stop it. Stop it with `kill` and the pid in the record.

A `dexcli dev` that the command reused is never stopped: one the user started,
or one that another command started and still records. Only the process this
command spawned is stopped, never a pid read from the record. To share one
server across sessions, run `dexcli dev` first. When a reused `dexcli dev`
stops during the command, the next Dex call fails and the command exits with
code 1 and one line that names the stopped `dexcli dev`.

The command finds `dexcli` in this order: `DEXCLI`; the release it downloaded,
`~/.dex/bin/dexcli-<version>/dexcli`, after checking both executables against
the SHA-256 recorded when it was installed; the first `dexcli` on `PATH` whose
`--version` is at least the pinned version. Otherwise it downloads the pinned
release `cli-v<version>` for the platform from GitHub and checks the archive
against the release's `checksums.txt`. Every archive entry must be a relative
path without `..` and a regular file or a directory, or nothing is installed.
Entry names must not contain a backslash or a NUL either. Only `dexcli` and
`dex-server-zd` are extracted, into a private staging directory with
`install.json` (`version`, `archive`, `archiveSha256`, and the `sha256` of
each executable), which then becomes `~/.dex/bin/dexcli-<version>` in one
rename. A downloaded copy that changed later stops the command; delete its
directory to download it again. A cached executable must also still be
executable, and a `dexcli` on `PATH` counts only when `--version` exits with
code 0. When the command downloads, `DEX_AGENTS_DEXCLI_DOWNLOAD_URL`, and every
redirect of the checksums and the archive, must be an https URL, or http on
`127.0.0.1`, `localhost`, or `[::1]`.

Another `dex.server` value is a server URL; the command connects to it and
starts nothing.

| Environment variable | Meaning |
| --- | --- |
| `DEXCLI` | The `dexcli` executable to run. |
| `DEX_AGENTS_DEX_PORT`, `DEX_AGENTS_WEB_PORT` | The ports of the `dexcli dev` that `auto` reuses or starts. |
| `DEX_AGENTS_DEXCLI_DOWNLOAD_URL` | The base URL of `dexcli` release downloads, such as a mirror. |
| `DEX_AGENTS_OPEN_BROWSER` | `0` or `false` keeps the command from opening a web browser, such as the Dex Web Connectors page at a terminal. |

## Connector tools

`connectors.mcp: auto` runs `dexcli connectors mcp` for this machine's
`~/.dex/connectors/connections.json`, with any `dex.server`, and uses the URL
that it prints. It starts after `dexcli dev` is ready, so it reuses the server
of that `dexcli dev`, and the command stops it when it exits. With
`dex.server: auto`, a failed start falls back to `<Dex Web URL>/mcp`. With a
URL `dex.server`, connectors are off without a local connection or when it
fails, with a hint that says why.

`ConnectorsMcpToolSource` offers the server's tools through `McpToolSource`,
so each call is a Dex tool Step with the server's effect class, approval,
idempotency key, and tasks. The agent sees each tool by its MCP name, such as
`slack_post_thread_reply`, without a server prefix, and `approval.always`
names it the same way.
A call that waits for approval carries the display of
`build_connector_tool_approval_display` in `AgentInterrupt.display`: the
target `<connector>/<connection>` and a summary with the operation, the
connection, and up to five short arguments, credential-like ones as
`<redacted>`, read from the tool's `_meta`. A tool whose `_meta` names no
connector and connection has no display.

`connectors.enabled` filters by connector, connection, and operation. The
CLI core reads them from the top-level `_meta` keys of each tool, which
`CONNECTOR_TOOL_META_KEYS` holds: `io.superdurable.connectors/connector`,
`io.superdurable.connectors/connection`, and
`io.superdurable.connectors/operation` (the operationId) or
`io.superdurable.connectors/operationName` (its snake-case name); a `tools`
entry matches either. The CLI core never parses tool names. While
`connectors.enabled` is set, a tool without the connector and connection keys
is hidden, and an entry that lists operations matches only tools with both
`operation` and `operationName`.

Each call is checked against its turn again when it is built: a tool whose
connection or operation the turn does not enable, such as from a listing a
runner kept, becomes a call that its tool Step refuses with
`tool <name> is switched off for this session`. The local tools do the same
for a switched-off group.

The tool Step authorizes the call once more, on the Worker that runs it, with
that Worker's own configuration file narrowed by the session settings recorded
for the call's turn. A call may run on another Worker than the one that built
it, such as a command started later with the same file after the file was
edited. The tool's group, connection, and operation must be enabled there too,
and a shell command that was built without approval must still be in that
allow list; otherwise the call fails and nothing runs.

A connector tool name can move to another connection between the model call
and the tool Step, such as when a second connection of the connector is
authorized. So before it sends a call, the connector source lists the server
again and requires the tool's current connector, connection, and operation to
equal the ones the call was made for; otherwise the call fails and nothing is
sent. It also sends them in the `tools/call` request's `_meta` as
`io.superdurable.connectors/expectedConnector`, `expectedConnection`, and
`expectedOperation`. The client-side check only narrows the window: a name can
still move between the check and the call. The connectors MCP server enforces
the expected identity in the same step that runs the operation from its release
that supports these keys; with an older server, the check is the only guard.
The connection and operation authorization runs on every attempt. Only the
listing check is skipped, and only when the core says the attempt resumes a
task an earlier attempt started and can never send `tools/call` again, so the
task is recovered even while the server cannot be listed. An attempt that may
send again lists the server first and fails when it cannot.

At startup, before the harness builds its Flow, the command reads the
server's tool catalog. When the server answers, it then lists the tools the
configuration file enables, which is one MCP `tools/list` and one more catalog
read, and caches them for the harness:

- An `auto` server that does not answer, such as one answering 503 while it
  starts or an older `dexcli` without `/mcp`, gives a short warning.
  The command runs without connector tools and lists the server again in every
  model call, printing `Connector tools are unavailable for now` and
  `Connector tools are available again` when that changes. The warning
  names the log file `~/.dex/agents/<harness>.log` and the Dex Web
  Connectors page; each failed listing and its error go to the log file
  only. A server that answers HTTP 401 or 403 gets a line saying it denied
  access, so check its access settings and `connectors.mcp`. An explicit
  `connectors.mcp` URL that does not answer stops the command with exit
  code 1. A server that answers `initialize` but cannot be listed only warns,
  whichever URL names it.
- When `~/.dex/agents` cannot be created or `<harness>.log` cannot be
  written, the command prints `Logging is off` with the reason and runs
  without a log file.
- A harness whose runner fixes its tools when it is built, such as the OpenAI
  Agents SDK command, declares `is_tool_set_fixed_at_build = True`. It offers
  only the connector tools of the startup listing; session settings still
  narrow them each turn. When the server does not answer at startup, or the
  startup listing fails, one warning says the run has no connector tools and
  to restart the command once the server answers. A connection authorized while the command runs also
  needs a restart.
- An entry of `connectors.enabled` with no tool on the server has no
  authorized connection. The command prints a hint with the Dex Web
  Connectors page, `<Dex Web URL>/v1/connectors`, and opens it only in an
  interactive terminal.

## Remote MCP server tools

`McpServersToolSource` offers the tools of the configuration's
`mcp_servers` through `McpToolSource`, over Streamable HTTP. The agent sees
each tool as `<server name>__<tool name>`. Its `source_name` is
`mcp_servers`, and the command registers it even without servers, so it
refuses a stored call of a server this Worker does not configure.

- `resolve_mcp_servers(config, os.environ)` expands each `${NAME}` in a
  header value when the command starts. A variable that is not set, is
  empty, or is not printable ASCII raises `McpServerSettingsError`, whose
  message names the setting and the variable, never the value; the command
  prints it and exits with code 2. The Worker host does the same.
- Each call adds the turn's `approval.always`. The tool Step checks it again
  on the Worker that runs it and refuses a call that had no approval but now
  needs one. For a server whose annotations that Worker does not trust, it
  also refuses, unsent, a call without approval or with a retried effect.
- The source replaces each header value, each part of it between whitespace,
  `=`, `:`, `,`, or `;`, and each value of `mcp_server_secret_texts`, of at
  least 8 characters, with `[redacted]` in errors, tool output, and the log
  file. This is best-effort for error text only: progress and task status
  messages and tool descriptions are not redacted. The log filter covers the
  root logger's handlers that exist when the Worker connects the servers.
- A listing that no server answers offers no remote tools and prints one
  line, `MCP server tools are unavailable for now; each turn tries again.
  See <log file> for the error.`, until a server answers again. The error
  goes to the log file. The command lists every server once at startup, so a
  harness whose tool set is fixed at build gets the tools that answered then.

## Local tools

The local tool source offers these tools in their own Dex tool Steps. Paths
are relative to `workspace`, or absolute inside it.

The file tools resolve a path's symbolic links one hop at a time, reading each
link relative to its directory's descriptor, and every hop must stay inside the
workspace, so a link such as `node_modules/.bin/tool` that points inside works
and one that points outside fails the call. `..` may not climb above the
workspace. An absolute path may spell the workspace in another case on a
case-insensitive disk. The resolved path is then opened from the workspace one
directory at a time, each component relative to its parent with `O_NOFOLLOW`,
so a directory swapped for a link while a tool runs fails the call. Each opened file or directory is checked against
the workspace again by the path the kernel reports for it, which also holds on
a case-insensitive disk. A file with more than one hard link is refused,
because the other link may be outside; `search_files` skips such files and
checks every file it reads the same way. `write_file` and `edit_file` create a
temporary file with `O_CREAT|O_EXCL|O_NOFOLLOW` in the checked directory and
rename it over the name, all through the directory's descriptor, so the write
lands in the directory that was checked. They refuse a symbolic link at the
name, check the directory again right before the rename, and afterwards check
that the name holds exactly the file they wrote. `edit_file` changes files of
at most 4 MiB (4194304 bytes) and refuses larger ones. Right before the rename
it checks that the name is the same file, with the same size, modification
time, and content, as when it read it; otherwise it writes nothing and says to
read the file again and retry the edit.

These checks have limits:

- Another process that moves a directory out of the workspace after the last
  check and before the rename can make a write land outside. The tool then
  reports the error, but the file is written. Only OS-level isolation, such as
  a container, closes this; writes always wait for approval.
- They cover the file tools only. An approved shell command runs with your
  permissions and can change anything, including the workspace and files
  outside it.

| Group | Tool | Effect | Approval |
| --- | --- | --- | --- |
| `files` | `read_file`, `list_directory`, `search_files` | read | No |
| `files` | `write_file` | idempotent write | Every call |
| `files` | `edit_file` | non-idempotent write | Every call |
| `shell` | `run_shell_command` | non-idempotent write | Unless the whole command text is in `local_tools.shell.allow` |
| `web_fetch` | `fetch_web_page` | read | No |
| `browser` | `browser_navigate`, `browser_snapshot` | read | No |
| `browser` | `browser_click`, `browser_fill`, `browser_submit_form` | non-idempotent write | Every call |

- A shell command runs with `/bin/sh -c` in the workspace, in its own process
  group, so Ctrl-C never reaches it. It times out after 120 seconds by default
  and 600 at most; a timeout kills the whole group and is a result,
  `killed: timed out after N seconds`. When the shell exits, what it left
  running in its group (`sleep 30 &`) gets SIGTERM, then SIGKILL unless it
  is gone within 0.5 s, even when the pipes already ended. `pgrep -g` checks
  the group every 25 ms, leaving out the unreaped shell; a command that left
  nothing gets no signal and no wait, and when `pgrep` fails the full grace
  applies.
  The shell is reaped only after that, without a reap in between (`waitid`
  with `WNOWAIT`, or kqueue on macOS before Python 3.13), so its group ID is
  never reused while it is signaled; a cancelled call finishes this cleanup
  before the cancellation propagates. One thread per call owns the shell: it
  alone waits for it, signals its group, reads the pipes, and reaps it, so a
  cancelled call, a closing event loop, or an exiting interpreter (an `atexit`
  hook kills and waits for each, 3 s at most) never leaves a reaped leader's
  group signaled. It reads with `selectors`, so pipe descriptors above 1024
  work; a failed read only ends reading, and the stop sequence still runs. An
  owner thread that cannot start kills and reaps the shell before the error
  propagates, and a forked child forgets its parent's owners. Once the group
  is cleaned, the output may still arrive for
  1 s, each stream cut at 64 KiB with a `[cut at 65536 bytes]` line; a
  process that left the group (`setsid`) and still holds the pipes is not
  stopped and no longer delays the result. A shell that cannot start fails
  with `the shell could not start: <reason>`, the operating system's text. The result
  has the TypeScript CLI core's form: `exit code N` (the shell's status, 128
  plus the signal for a signal), then `--- stdout ---` and `--- stderr ---`.
  It is a single-attempt write: a Worker that dies during it records
  `outcome_unknown` and never runs it again.
- The browser is headless: Playwright's own Chromium when it is installed,
  else the system Chrome, else Chromium that Playwright downloads the first
  time a browser tool runs. `browser_navigate` opens only `http` and `https`
  URLs, so the browser never reads local files. Each session has one page in
  the Worker process. Every tool returns the page's URL, title, and
  accessibility snapshot as text;
  the browser tools take no screenshots. After a Worker restart a
  session has no page until the agent navigates again.
- `approval.always` adds approval to any tool by name.
- An approval says what the call acts on in `AgentInterrupt.display`. A file
  write's target is its workspace path, and its preview is a unified diff of
  the file as it is when the model asks against the new content, with the
  header lines `--- <path> (the file now)` and `+++ <path> (after this write)`
  (`--- /dev/null (no file now)` for a new file) and
  `\ No newline at end of file` where a side lacks its last newline. A path's
  control characters show as `\u00XX`. The preview reads the file with the
  write's own checks, so it never follows a final link and gives no text when
  the path changes during the read. It is left out for a file or new content
  over 64 KiB, a diff over 200 lines, a path the write would refuse, a file
  that is not UTF-8, an `edit_file` whose `old_text` does not occur once, a
  side the best-effort credential redaction changes, such as one with
  `password: …`, `key=value`, or an escaped name such as `pass\u0077ord`,
  and a credential file
  such as `.env`, `.aws/credentials`, `.kube/config`, `id_ed25519`,
  `server.pem`, or `secrets.yaml`. A shell command's target is the working
  directory, and its summary holds the command with common credential shapes
  redacted and its control characters written as `\u00XX`, cut at 2 KiB;
  nothing in it is decoded or rewritten otherwise, and the call's
  arguments keep the full command. Paths, the working directory, and
  connection names in a display get the same redaction. Browser actions have
  no display. The redaction is best-effort hygiene, not a security boundary:
  the session stores the call's full arguments, and the agent can read the
  file with its own tools. `agents/conformance/approval_display.json` lists
  the cases both CLI cores share.
- Each tool's effect and approval are a floor. An explicit `ToolPolicy` in
  the session options may make a tool more cautious, such as a `read` that
  must be approved, but never less: a write stays a write, and
  `requires_approval=False` never removes a tool's own approval.

## Session settings

Every model call resolves its turn's session settings with the shared rules
in [`agents/cli`](../../README.md#session-settings) before the harness runs.
Settings that fail the schema or widen the file fail the model call with
`ConfigError`, whose message is `<code> at "<pointer>"`. The session retries
it and then fails the turn with that error. Ignored top-level keys print
`Session settings keys ignored: <pointers>` to standard error, once per
distinct settings. While the harness's runner runs, `current_turn_config()`
returns the turn's configuration:

- the CLI core's tool sources offer only the connectors, operations, and local
  tool groups the turn enables, and outside a model call they offer nothing;
- a shell command's allow list and `approval.always` come from the turn;
- the harness reads the turn's model, instructions, and reasoning effort
  with `HarnessContext.resolve_turn`.

`reasoning_effort` must be one of the harness's `supported_reasoning_efforts`.
Any other value, or any value for a harness that declares none, fails the
model call with `unsupported_reasoning_effort at "/reasoning_effort"`. This
check runs after the narrowing rules. `ResolvedTurn.reasoning_effort` is the
accepted value, or `None` when the settings set none; the harness then passes
no effort to its SDK, so the model's own default applies. The configuration
file has no reasoning effort field. The terminal UI's `/model` and `/effort`
write `model` and `reasoning_effort` into the session settings.

## Writing a harness command

A harness package implements `AgentHarness` and calls `run_agent_cli` from its
console script:

```python
import dex_agents_cli_core  # first: before anything that imports gRPC

from dex_agents_cli_core import AgentHarness, HarnessContext, LocalToolGroup, run_agent_cli


class MyHarness:
    name = "my-framework"                  # dex-agents-my-framework, ~/.dex/agents/my-framework.yaml
    config_section = "builtin"             # the configuration file's harness section
    flow_type = "DexAgentsMyFrameworkCliSession"  # keep it stable: sessions resume by it
    default_model = "openai/gpt-5-mini"    # None: the file must set model
    replaced_local_tools: frozenset[LocalToolGroup] = frozenset()

    def create_session_flow(self, context: HarnessContext) -> AgentSessionFlow:
        ...


def run() -> None:
    raise SystemExit(run_agent_cli(MyHarness()))
```

Import `dex_agents_cli_core` before any module that imports gRPC, such as `dex` or
a `dex_agents` adapter. The package turns off gRPC's fork handlers, which only
works before gRPC loads, so they do not print into every shell command.

### `AgentHarness`

| Member | Meaning |
| --- | --- |
| `name: str` | Command `dex-agents-<name>` and file `~/.dex/agents/<name>.yaml`. |
| `config_section: str` | The harness section of the file, such as `claude`. |
| `flow_type: str` | The Flow type of the sessions. |
| `default_model: str \| None` | The model when the file sets none. |
| `replaced_local_tools: frozenset[LocalToolGroup]` | Local tool groups the harness provides itself. |
| `create_session_flow(context: HarnessContext) -> AgentSessionFlow` | Builds the Flow once per command run. |
| `supported_reasoning_efforts: tuple[str, ...]` (optional) | The `reasoning_effort` values the harness maps to its SDK, from least to most effort. Absent: none, and `/effort` is not offered. |
| `suggested_models: tuple[str, ...]` (optional) | Model IDs `/model` offers after the configured model and `default_model`. |

The command checks both optional attributes when it starts: each must be a
tuple or list of unique strings, each effort a lowercase name such as `high`,
and each model ID non-empty. A bad declaration raises `TypeError` or
`ValueError`.

`LocalToolGroup` is `FILES`, `SHELL`, `WEB_FETCH`, or `BROWSER`. The CLI core
leaves a replaced group out of `context.tool_sources`. The harness then
switches its own tools on from `context.config.local_tools` and gives them the
same policy: reads run at once, writes and shell commands wait for approval
unless the shell allow list has the exact command, and the working directory
is `context.workspace`. The Claude Agent SDK command, for example, replaces
`FILES`, `SHELL`, and `WEB_FETCH` with Claude Code's Read, Grep, Glob, Write,
Edit, Bash, and WebFetch, and keeps the CLI core's browser tools. Another
harness may replace only `FILES` and `SHELL`.

### `HarnessContext`

| Member | Meaning |
| --- | --- |
| `flow_type: str` | The harness's Flow type. |
| `config: EffectiveConfig` | The file's effective configuration, with `--model` applied. It bounds every turn. |
| `workspace: Path` | The absolute workspace, which exists. |
| `instructions: str \| None` | `system_prompt`, else the text of `system_prompt_file`, else `None` for the harness default. |
| `harness_options: Mapping[str, Any]` | The harness's own section, `{}` by default. |
| `tool_sources: Sequence[ToolSource]` | The connector, remote MCP server, and local tool sources, which apply each turn's settings themselves. Offer all of them. |
| `media_store: MediaStore \| None` | The media store of `media.store`, holding the images of `/image` and of connector tool results. Pass it to an adapter that takes one, such as `media_store=context.media_store`. The CLI core always sets it; it is `None` only in a context a test builds without one. |
| `resolve_turn(session_settings) -> ResolvedTurn` | A turn's narrowed configuration with its `model`, `instructions`, and `reasoning_effort`. Raises `ConfigError` for rejected settings. |
| `resolve_tool_step_permissions(call=None) -> ResolvedTurn` | The permissions a replacement tool's own Step applies: this Worker's file narrowed by the session settings recorded for the call's turn. Pass the `DeferredToolExecution` from a runner, or nothing from a built-in loop function tool. Raises `RuntimeError` without a call outside a tool Step and a model call. |
| `current_turn() -> ResolvedTurn` | The turn whose model call or tool Step is running, or the file's configuration outside both. In a tool Step it is the configuration of the turn that made the call, from the settings the session recorded for that turn, so a replacement tool sees the turn's switches, shell allow list, and `approval.always`. |

The returned Flow must use `context.flow_type`: the harness's `flow_type`, or
the environment-hashed one, as
[Sessions and execution environments](#sessions-and-execution-environments)
describes. The CLI core calls `create_session_flow` once for each, and each
call must build a new Flow. The CLI core wraps its runner so
that each model call resolves the turn first, keeping the runner's optional
protocols, such as `build_user_message_with_images`, and registers the result.

A harness that replaces a local tool group gives its own tools the CLI core's
rules with these helpers:

| Helper | Use |
| --- | --- |
| `is_local_tool_group_enabled(turn, group) -> bool` | Offer the group's tools only while the turn switches it on. |
| `is_shell_command_approval_required(turn, command) -> bool` | Approval is required unless the turn's allow list has the command's whole text. |
| `resolve_turn_tool_policy(turn_context, tool_name, effect, requires_approval, turn, *, auto_approval_tag=None, approval_rule_argument=None) -> ToolPolicy` | The call's policy: the tool's effect and approval as a floor, raised by an explicit session policy, and `approval.always`, which also tags the call `never`. Pass a replacement file tool's tag and a shell tool's `approval_rule_argument="command"`. |
| `workspace_file_write_tag(workspace, path, protected_paths) -> str` | `low_risk` for a file write inside the workspace; `never` outside it, into a `.git` or `.dex` directory, or to a protected path such as `HarnessContext.protected_paths`. |
| `cli_approval_modes(approval) -> StandardApprovalModes \| None` | The command's approval modes from the `approval` section, with the labels **Accept edits** and **Auto-approve all**. The CLI core sets them on each harness Flow that leaves `approval_modes` unset. |

A runner-based adapter passes the sources to its flow builder. Where its hook
receives no session settings, it reads the running turn with
`current_turn_config()`, which every model call sets:

```python
def create_session_flow(self, context: HarnessContext) -> AgentSessionFlow:
    def options_factory(options_context: ClaudeAgentOptionsContext) -> ClaudeAgentOptions:
        turn = current_turn_config()
        assert turn is not None, "the CLI core sets the turn around every model call"
        return ClaudeAgentOptions(
            model=turn.model, system_prompt=turn.instructions, cwd=str(context.workspace)
        )

    return claude_agent_session_flow(
        options_factory, flow_type=context.flow_type, tool_sources=context.tool_sources
    )
```

A built-in loop harness puts the sources in `AgentDefinition.tool_sources` and
resolves the model and instructions from the session settings it is given:

```python
def create_session_flow(self, context: HarnessContext) -> AgentSessionFlow:
    def resolve_model(settings: Mapping[str, Any]) -> ModelClient:
        return LiteLLMModelClient(context.resolve_turn(settings).model)

    definition = AgentDefinition(
        name="assistant",
        instructions=lambda instruction: context.resolve_turn(
            instruction.session_settings
        ).instructions or "You are a helpful assistant.",
        model=resolve_model({}),
        resolve_model=resolve_model,
        tool_sources=list(context.tool_sources),
    )
    return builtin_agent_session_flow(definition, flow_type=context.flow_type)
```

## Development

Develop with uv 0.12.2. The package resolves `dex-agents` from
`../../../python/core` by path. `ci.sh` installs the locked dependencies,
checks lint and types, and runs the tests against a private `dexcli dev`:

```bash
cd agents/cli/python/core
DEXCLI=/path/to/dexcli ./ci.sh
```

The tests run the commands as processes, in a pseudo-terminal where a test
needs one, with a scripted built-in loop harness (`tests/scripted_harness.py`), a
fake connectors MCP server, and a private home directory each. They also run
every case of `agents/conformance/cli_config.json`. The browser test downloads
Playwright's headless Chromium when it is missing and skips only when it
cannot start. Agents CI runs `ci.sh` for every `agents/cli/<language>/<package>`.
