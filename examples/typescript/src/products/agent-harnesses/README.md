# Agent harnesses

One order-support agent, built five times: once with each agent framework that the Dex Agents
library adapts. Each adapter registers the same durable agent session Flow from
[`@superdurable/dex-agents`](https://www.npmjs.com/package/@superdurable/dex-agents). One session is
one Flow execution, and the session ID is the Flow ID. Dex keeps the conversation, waits for tool
approvals for as long as they take, and after a Worker crash reruns only the Step that was running.

| Harness | Adapter | Flow type | Files |
| --- | --- | --- | --- |
| Claude Agent SDK | `@superdurable/dex-agents-claude-agent-sdk` 0.5.0 | `ClaudeAgentSdkOrderSupportAgent` | [`claude-agent-sdk/`](./claude-agent-sdk) |
| OpenAI Agents SDK | `@superdurable/dex-agents-openai-agents` 0.5.0 | `OpenAIAgentsOrderSupportAgent` | [`openai-agents/`](./openai-agents) |
| Vercel AI SDK | `@superdurable/dex-agents-vercel-ai` 0.5.0 | `VercelAiOrderSupportAgent` | [`vercel-ai/`](./vercel-ai) |
| Mastra | `@superdurable/dex-agents-mastra` 0.5.0 | `MastraOrderSupportAgent` | [`mastra/`](./mastra) |
| Pi | `@superdurable/dex-agents-pi` 0.5.0 | `PiOrderSupportAgent` | [`pi/`](./pi) |

Shared by all five:

- [`order-support/order-desk.ts`](./order-support/order-desk.ts): the domain. An in-memory order
  desk with order `1001` (2 notebooks, shipped) and order `1002` (1 desk lamp, processing), and the
  system instructions.
- [`order-support/order-support-routes.ts`](./order-support/order-support-routes.ts): the HTTP
  routes, the same for every harness.
- [`../../shared/slack-connector-tools.ts`](../../shared/slack-connector-tools.ts): the Slack
  Connector tool, shared with the [AI Agent](../ai-agent) example. See
  [Slack connector tools](#slack-connector-tools).

The agent, its tools, and its instructions match the Python agent harness examples in
`examples/python/agent-harnesses`, so docs can show both languages side by side. The Flow types
differ from the Python ones, so both can run against one Dex Server.

## The agent

| Tool | Arguments | Effect | Approval | What it does |
| --- | --- | --- | --- | --- |
| `look_up_order` | `order_id` | `read` | No | Returns the order's items and status |
| `cancel_order` | `order_id`, `reason` | `non_idempotent_write` | Yes, by default | Cancels an order that is still processing |

`cancel_order` waits in `AwaitToolApproval` until a person approves or rejects it. After approval it
runs at most once, in its own single-attempt tool Step. A rejected call never runs; the model reads
the rejection.

With a `support-slack` Slack connection, the agent also has `slack_post_thread_reply`; see
[Slack connector tools](#slack-connector-tools).

How each harness runs a turn:

- **OpenAI Agents SDK, Vercel AI SDK, Mastra, Pi.** Every model call is a `RunModel` Step, and
  every tool call is its own Step. A turn that looks up an order runs `RunModel`, `CallTool`,
  `ResumeTurn`, `RunModel`.
- **Claude Agent SDK.** One `RunModel` Step runs the Claude Code CLI for a turn segment. The read
  tool `look_up_order` runs inside that segment. `cancel_order` ends the segment, waits for
  approval, runs in its own Step, and the next segment resumes the Claude session.

The Pi example differs from the other adapters: Dex runs the agent loop itself, with the built-in
agent loop of `@superdurable/dex-agents`. Pi supplies the model call, through pi-ai, and the tools,
as Pi `AgentTool` objects. `cancel_order` declares `replay: "never"`, so it becomes a
`non_idempotent_write`. pi-ai needs Node.js 22.19 or later.

## Slack connector tools

Each agent can also post a reply in a Slack thread through the Slack Connector
([`@superdurable/connector-slack`](https://www.npmjs.com/package/@superdurable/connector-slack)
0.2.0). The Connector's operations reach the agent through `ConnectorToolSource` from
`@superdurable/dex-agents/connectors`, passed to each framework adapter as `toolSources`. The
wiring is in [`slack-connector-tools.ts`](../../shared/slack-connector-tools.ts); each agent file
passes `toolSources: createSlackConnectorToolSources(slack)`.

| Tool | Slack operation | What Dex does |
| --- | --- | --- |
| `slack_post_thread_reply(channelId, threadTimestamp, text)` | `postThreadReply` | Waits in `AwaitToolApproval`, then runs once in its own tool Step under the Connector's Call ID. |

The Slack manifest decides what an agent may call: only operations marked `agent.exposed` can
become tools. The Slack Connector exposes only `postThreadReply`, so the agents cannot read a thread
through it. The manifest does not ask for approval, so the example passes `requiresApproval: true`:
every post waits for a person to approve it. `connectorTool` takes the package's
`dex-connector.json` manifest and its `PostThreadReplyInputSchema` validator.

The Slack connection comes from the Dex project configuration, like any Connector connection. At
startup the example calls `loadFromEnvironment` from `@superdurable/connectors-sdk/projectconfig`
and opens the connection named `support-slack` with the package's `newProjectConnection`:

- In local development, set `DEX_CONNECTOR_CONFIG_FILE` to the `connections.json` file that Dex Web
  in `dexcli dev` writes, by default `$HOME/.dex/connectors/connections.json`. It must hold a Slack
  connection named `support-slack`. To create it, open **Experimental > Connectors** in Dex Web,
  choose **+ Add**, pick **Slack**, name the connection `support-slack`, and authorize it. See
  [Add a connection](https://docs.superdurable.io/reference/web/local-connector-setup#add-a-connection).
- In a deployment, the `DEX_PROJECT_*` settings select the project configuration that the hosting
  platform or operator writes.

The Connector resolves the Slack credentials before each call, so they never enter Flow state. The
bot credential posts the reply. The user credential is used only when a Worker stopped during a
post: the Connector reads the thread to learn whether the reply was sent, and without it such a post
records an unknown outcome. Without a project configuration, with a `DEX_CONNECTOR_CONFIG_FILE`
that does not exist, or without a `support-slack` connection, the app logs one line and the agents
run without the Slack tool.

A post can wait for approval for a long time, and any Worker may run it after approval. Keep the
same Connector configuration, with the `support-slack` connection, on every Worker that runs these
Flow types while sessions wait for approval. A Worker without it offers no Slack tool and cannot
run an approved post.

Ask the agent to reply in a Slack thread and give it the channel ID and the thread timestamp, such
as "Reply in Slack thread C0123456789 1710000000.000100: Order 1002 ships on Thursday." The model
calls `slack_post_thread_reply`, and the post waits for approval like `cancel_order`. The
[AI Agent](../ai-agent) example's demo model takes the call directly:
`/tool slack_post_thread_reply {"channelId":"C0123456789","threadTimestamp":"1710000000.000100","text":"Order 1002 ships on Thursday."}`.

An invalid project configuration stops the process at startup, so a broken Slack setup is never
silent. Examples are a `connections.json` that is not mode `0600`, `DEX_CONNECTOR_CONFIG_FILE` set
together with `DEX_PROJECT_*` variables, or an incomplete set of `DEX_PROJECT_*` variables.

## Sandbox coding agent

[`sandbox/`](./sandbox) is a coding agent on the built-in agent loop whose tools work in a
[Daytona](https://www.daytona.io) sandbox, through `@daytona/sdk` 2.4.0 (its `v2` API). Flow type
`SandboxCodingAgent`.

- **One sandbox per session.** Each tool call finds the newest sandbox named after the session's Flow
  ID, or creates it with that name and an idempotency key derived from the Flow ID, so two racing
  Workers end with one sandbox. A stopped or paused sandbox is started again.
- **Lifecycle set at create.** The sandbox is persistent, so files survive stop and start. Daytona
  stops it after 15 idle minutes and deletes it 30 days after its last start
  (`sandboxLifecyclePolicy` in [`daytona-workspaces.ts`](./sandbox/daytona-workspaces.ts)).
- **Results stay in Dex.** Tool results are recorded in the session, not in the sandbox.

| Tool | Arguments | Effect | Approval | Returns |
| --- | --- | --- | --- | --- |
| `read_file` | `path` | `read` | No | `{path, content, truncated, size_bytes}`; content cut at 64 KiB |
| `list_files` | `path` | `read` | No | `{path, entries: [{name, is_dir, size_bytes}]}` |
| `write_file` | `path`, `content` | `idempotent_write` | No | `{path, size_bytes}`; creates missing parent directories |
| `run_command` | `command` | `non_idempotent_write` | No (`requiresApproval: false`) | `{exit_code, timed_out, stdout, stderr}`, the last 32 KiB of each stream; waits at most 10 minutes, and a cancelled attempt kills the command |
| `start_command` | `command` | `non_idempotent_write` | No (`requiresApproval: false`) | `{command_id}` at once; the command stops after 4 hours |
| `read_command_output` | `command_id` | `read` | No | `{command_id, running, exit_code, output_tail}`; `output_tail` is the last 64 KiB |

Cut command output starts with `[earlier output truncated]`. Commands run with `sh -c`.
Paths are relative to the workspace root, `/home/daytona/workspace`. A non-zero exit
code is a result the model reads, not a tool failure.

[`sandbox-tools.ts`](./sandbox/sandbox-tools.ts) holds the tools and the small `SandboxWorkspaces`
interface they use; [`daytona-workspaces.ts`](./sandbox/daytona-workspaces.ts) implements it with
Daytona. Run one turn from the command line, with the model from `DEX_SANDBOX_AGENT_MODEL` (default
`gpt-5-mini`, through `@ai-sdk/openai`) and an optional registered Daytona image in
`DEX_SANDBOX_IMAGE`:

```bash
dexcli dev
cd examples/typescript
DAYTONA_API_KEY=... OPENAI_API_KEY=... npm run sandbox-coding-agent -- "Write hello.py and run it"
DAYTONA_API_KEY=... OPENAI_API_KEY=... npm run sandbox-coding-agent -- "Add a test" --session-id ID
```

The tests need no Daytona account. `test/workflow/sandbox/sandbox-tools.test.ts` runs the tools
against in-memory sandboxes: one sandbox per Flow ID, a non-zero exit code as a result, a background
command that reads as running and then finished, and a cancelled `run_command` that kills its
command. `test/integ/agent-harness-sandbox.test.ts` runs the session Flow on a real Dex Server with a
scripted model.

## Configuration

Each harness reads its model from the environment. The provider key stays in the Worker's
environment and never enters Flow state.

| Harness | Variable | Default | Provider key |
| --- | --- | --- | --- |
| Claude Agent SDK | `DEX_CLAUDE_AGENT_SDK_MODEL` | `claude-opus-5-5` | `ANTHROPIC_API_KEY` |
| OpenAI Agents SDK | `DEX_OPENAI_AGENTS_MODEL` | `gpt-5-mini` | `OPENAI_API_KEY` |
| Vercel AI SDK | `DEX_VERCEL_AI_MODEL` | `gpt-5-mini`, through `@ai-sdk/openai` | `OPENAI_API_KEY` |
| Mastra | `DEX_MASTRA_MODEL` | `openai/gpt-5-mini`, a Mastra model router ID | The router's key, such as `OPENAI_API_KEY` |
| Pi | `DEX_PI_MODEL` | `openai/gpt-5-mini`, a `<provider>/<model ID>` of pi-ai's built-in catalog | pi-ai reads the provider's key, such as `OPENAI_API_KEY` |

The Claude Agent SDK example turns off every built-in Claude Code tool and passes
`settingSources: []`, so no settings file can approve a tool before Dex asks for approval.

`DEX_AGENT_SESSION_KEY` signs session tokens, as in the [AI Agent](../ai-agent) example. Set
`MASTRA_TELEMETRY_DISABLED=1` to turn off Mastra's telemetry.

## Run it

```bash
dexcli dev
cd examples/typescript
npm install
ANTHROPIC_API_KEY=... OPENAI_API_KEY=... npm start
# Optional: also offer slack_post_thread_reply from the support-slack connection.
DEX_CONNECTOR_CONFIG_FILE=$HOME/.dex/connectors/connections.json ANTHROPIC_API_KEY=... OPENAI_API_KEY=... npm start
```

The Claude Agent SDK example authenticates only with `ANTHROPIC_API_KEY`:

- The Claude Code CLI gets its own environment, built by `buildClaudeCliEnvironment`. It holds
  `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL` when it is set, and only the variables the CLI needs
  to run: `PATH`, `HOME`, `TMPDIR`, and the proxy variables when they are set. Other Claude credentials or provider settings in the
  Worker's environment never reach the CLI.
- Without `ANTHROPIC_API_KEY`, the process logs one line and does not register the Claude Flow or
  its routes.

The other harnesses still register without their keys; only their model calls fail.

## Routes

Each harness mounts the same routes under `/products/agent-harnesses/<harness>`, where `<harness>`
is `claude-agent-sdk`, `openai-agents`, `vercel-ai`, `mastra`, or `pi`:

| Route | Does |
| --- | --- |
| `POST /sessions` | Starts a session, with an optional first `{ message }`; returns `session_id` and `session_token` |
| `GET /sessions/:id/snapshot` | `get_agent_snapshot`: messages, pending approvals, and turn state |
| `POST /sessions/:id/messages` | `send_user_message` with `{ text }` |
| `POST /sessions/:id/interrupts/:interruptId/approve` | `resolve_interrupt`, approved |
| `POST /sessions/:id/interrupts/:interruptId/reject` | `resolve_interrupt`, rejected, with an optional `{ reason }` the model reads |

Every route under `/sessions/:id` checks the `X-Agent-Session-Token` header from `POST /sessions`
first, and answers 403 when it is missing or wrong. A route then answers 400 when a required field,
such as `text`, is missing or empty, and 409 when the session refuses the request or is closed.
Replace the token with your application's authentication.

```bash
base=http://localhost:8080/products/agent-harnesses/vercel-ai
curl -s -X POST $base/sessions -H 'content-type: application/json' -d '{"message":"Please cancel order 1002"}'
# {"session_id":"order-support-...","session_token":"..."}
curl -s $base/sessions/$ID/snapshot -H "X-Agent-Session-Token: $TOKEN"
curl -s -X POST $base/sessions/$ID/interrupts/$INTERRUPT_ID/approve -H "X-Agent-Session-Token: $TOKEN"
```

## Tests

`test/integ/agent-harness-<harness>.test.ts` drives each harness through these routes against a
real Dex Server, with no model key. Each runs a turn that calls `look_up_order`, a cancellation of
order `1002` that is rejected and never runs while the model reads the rejection, one that is
approved and runs exactly once, and the 403 and 400 responses.

Each also posts a Slack thread reply through the Slack Connector's mock,
`@superdurable/connector-slack/mock`, with no Slack credentials. The post waits for approval, and the
mock sees no call before it. After approval the mock sees exactly one call, in the session's Flow,
with no retry or replay and an idempotency key derived from its Call ID. A second approval answers
409 and changes nothing.

`test/workflow/slack-connector-tools.test.ts` checks the connection wiring: no tool without a
project configuration or without a `support-slack` connection, and one tool source from a local
connections file that has it.

- The scripted models follow the Python demo model's script: "cancel order <id>" calls
  `cancel_order`, other text with "order <id>" calls `look_up_order`, and the answer repeats the
  tool results. "reply in Slack thread <channel ID> <thread timestamp>: <text>" calls
  `slack_post_thread_reply`.
- The OpenAI Agents SDK test uses a scripted `Model`. The Vercel AI SDK and Mastra tests use a
  scripted AI SDK language model. The Pi test points a pi-ai Anthropic Messages model at the same
  scripted Messages API as the Claude Agent SDK test.
- The Claude Agent SDK test runs the real Claude Code CLI bundled with `@anthropic-ai/claude-agent-sdk`
  against a scripted Messages API on 127.0.0.1, with a placeholder `ANTHROPIC_API_KEY`.
