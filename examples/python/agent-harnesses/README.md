# Agent harness examples (Python)

One order support agent, built five times: once with each Python agent
framework that Dex Agents supports. Each agent runs as a durable Dex agent
session. One Flow execution is one session, and the Flow ID is the session ID.

Every agent has the same two tools on the same in-memory order system
([`order_desk.py`](agent_harness_examples/order_desk.py)):

| Tool | Policy | What Dex does |
| --- | --- | --- |
| `look_up_order(order_id)` | `ToolPolicy(ToolEffect.READ)` | Runs without approval and retries on failure. |
| `cancel_order(order_id, reason)` | `ToolPolicy(ToolEffect.NON_IDEMPOTENT_WRITE)` | Waits in `AwaitToolApproval`, then gets one attempt for that call. |

| Framework | Package | Agent | Model variable | Provider key |
| --- | --- | --- | --- | --- |
| Claude Agent SDK | `dex-agents-claude-agent-sdk` | [`claude_agent_sdk_order_support.py`](agent_harness_examples/claude_agent_sdk_order_support.py) | `DEX_CLAUDE_AGENT_SDK_MODEL` (default `claude-opus-5-5`) | `ANTHROPIC_API_KEY` |
| OpenAI Agents SDK | `dex-agents-openai-agents` | [`openai_agents_order_support.py`](agent_harness_examples/openai_agents_order_support.py) | `DEX_OPENAI_AGENTS_MODEL`, such as `gpt-5.2` | `OPENAI_API_KEY` |
| Pydantic AI | `dex-agents-pydantic-ai` | [`pydantic_ai_order_support.py`](agent_harness_examples/pydantic_ai_order_support.py) | `DEX_PYDANTIC_AI_MODEL`, such as `openai:gpt-5.2` | `OPENAI_API_KEY` |
| LangChain `create_agent` | `dex-agents-langgraph` | [`langchain_order_support.py`](agent_harness_examples/langchain_order_support.py) | `DEX_LANGCHAIN_MODEL`, such as `openai:gpt-5.2` | `OPENAI_API_KEY` |
| Google ADK | `dex-agents-google-adk` | [`google_adk_order_support.py`](agent_harness_examples/google_adk_order_support.py) | `DEX_GOOGLE_ADK_MODEL`, such as `gemini-2.5-flash` | `GOOGLE_API_KEY` |

Except for the Claude Agent SDK, each model variable defaults to
`mock/order-support`, a local demo model that needs no key. It calls
`look_up_order` for "look up order 1001" and `cancel_order` for "cancel order
1002", then answers with the tool results. The Claude Agent SDK runs the
Claude Code CLI, which calls the Anthropic API, so its agent needs
`ANTHROPIC_API_KEY` in the Worker's environment. Without that key, the app
leaves the Claude Agent SDK agent out and serves the other four. The agent passes the CLI an
environment that clears every other Claude sign-in setting, such as
`ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_USE_BEDROCK`, so only the API key signs in.

## Slack connector tools

Each agent can also post a reply in a Slack thread through the Slack
Connector (`dex-connector-slack`). The Connector's operations reach the agent
through `ConnectorToolSource`, passed to each framework adapter as
`tool_sources`. The wiring is in
[`slack_connector_tools.py`](agent_harness_examples/slack_connector_tools.py);
each agent file passes `tool_sources=build_slack_tool_sources(slack_connection)`.

| Tool | Slack operation | What Dex does |
| --- | --- | --- |
| `slack_post_thread_reply(channelId, threadTimestamp, text)` | `postThreadReply` | Waits in `AwaitToolApproval`, then runs once in its own tool Step under the Connector's Call ID. |

The Slack manifest decides what an agent may call: only operations marked
`agent.exposed` can become tools. The Slack Connector exposes only
`postThreadReply`, so the agents cannot read a thread through it. The manifest
does not ask for approval, so the example passes `requires_approval=True`:
every post waits for a person to approve it.

The Worker opens the Slack connection `support-slack` from the project
configuration, as any Dex application opens a Connector connection. It holds
no Slack token: the Connector resolves the connection's credentials each time
it calls Slack, so they never enter Flow state.

- **Local development**: set `DEX_CONNECTOR_CONFIG_FILE` to the
  `connections.json` that Dex Web saves, by default
  `$HOME/.dex/connectors/connections.json`. It must hold an authorized Slack
  connection named `support-slack`. To create it, run `dexcli dev`, open
  **Experimental > Connectors** in Dex Web, choose **+ Add**, pick **Slack**,
  name the connection `support-slack`, and authorize it. See
  [Add a connection](https://docs.superdurable.io/reference/web/local-connector-setup#add-a-connection).
- **Deployed**: the `DEX_PROJECT_*` variables select the project configuration
  in object storage instead.

Setting `DEX_CONNECTOR_CONFIG_FILE` or any `DEX_PROJECT_*` variable requests a
project configuration. An incomplete or invalid one fails startup instead of
turning the Slack tool off.

The Slack app needs the bot scope `chat:write`, and its bot must be a member
of the channel. The Connector also uses the user scopes `channels:history`
and `groups:history`: when a Worker stopped during a post, it reads the thread
back to learn whether the reply was sent. Without a project configuration, or
without a Slack connection named `support-slack` in it, the app logs one line
and the agents run without the Slack tool. The configuration is read at startup, so
restart the Worker after you change it.

Keep the same connector configuration on every Worker while sessions wait for
approval of a connector call: the approved call runs on whichever Worker takes
its tool Step, and that Worker needs the same tool and connection.

With the demo model, send `Reply in Slack thread <channel ID> <thread
timestamp>: <text>`, such as `Reply in Slack thread C0123456789
1710000000.000100: Order 1002 ships on Thursday.`

## Why a separate project

The OpenAI Agents SDK needs `openai` 3, and the LiteLLM release that the
[AI Agent example](../ai-agent/) uses needs `openai` 2. One environment cannot
hold both, so these examples have their own `pyproject.toml` and `uv.lock`.

## Quick start

[Use Dex with Agent SDKs](https://docs.superdurable.io/build-ai-agents/use-dex-with-agent-sdks#run-the-example)
runs the quick start program in
[`quick_start/`](agent_harness_examples/quick_start/). Start `dexcli dev`,
then, from this folder:

```bash
uv sync --locked
uv run --frozen python -m agent_harness_examples.quick_start openai-agents "Look up order 1001"
```

```console
Session openai-agents-quick-start-3980a512
Agent: Local demo response: Order 1001: 2 notebooks, shipped.
OPENAI_API_KEY is not set, skipping trace export
```

The first argument picks the framework: `claude-agent-sdk` (needs
`ANTHROPIC_API_KEY`), `google-adk`, `langchain`, `openai-agents`, or
`pydantic-ai`. The others run on the local demo model. Some print harmless
lines: the OpenAI Agents SDK says it skips trace export without a key, and
Google ADK prints `Skipping missing token usage metadata` lines for the demo
model.

The [message-send helper](agent_harness_examples/quick_start/safe_send.py)
uses exact text matches in recent and queued messages to detect duplicates
on a best-effort basis. The [reconciliation helper](agent_harness_examples/quick_start/reconcile.py)
looks for earlier reports in the latest 200 history messages. Reruns can
repeat a report that is still queued or has aged out of that window.

### Approve a write

Run the same command with the message `Cancel order 1002`. The program stops
and asks:

```console
cancel_order wants to run with {"order_id":"1002","reason":"requested by the customer"}. Approve? [y/N]
```

The session waits in `AwaitToolApproval`. Type `y`, and the agent cancels the
order and replies.

Without an interactive terminal, add `--approve` in place of typing `y`. The
program then approves each waiting call and prints what it approved. Without a
terminal and without `--approve`, the program prints that `cancel_order` waits
for approval and exits. Resume with `--session-id SESSION_ID --approve`.

### Stop the program while the agent waits

Ask to cancel order 1002 again, which starts a new session. At the approval
prompt, press Ctrl+C. The program and its Worker stop, and the session keeps
waiting in Dex.

Run the command again with `--session-id SESSION_ID` in place of the message.
The program starts a new Worker and asks about the same `cancel_order` call.
Type `y`. The approved call runs, and the model calls from before the restart
stay done.

### Stop it while a tool runs

1. Put `DEX_ORDER_DESK_TOOL_DELAY_SECONDS=20` in front of the command and ask
   about order 1001.
2. Give the model a few seconds to ask for the tool, then kill the program as
   a crash would. The 20 seconds start when the tool starts, so a kill a few
   seconds in normally lands while the tool runs. Ctrl+C lets a running call
   finish first.

   ```bash
   pkill -9 -f agent_harness_examples.quick_start
   ```

3. Run the program again with `--session-id` and no message. The agent answers
   with the order.
4. Check how the tool call ran. The command needs `jq`:

   ```bash
   dexcli flow history --all SESSION_ID | jq '.events[]
     | select(.payload.context.stepType == "CallTool" or .payload.context.stepType == "RunModel")
     | .payload.context | {stepType, finalAttempt, failure: .lastFailureInfo.details.detail}'
   ```

If the kill came while the tool ran, the `CallTool` Step normally shows
`finalAttempt` 2: the first attempt failed when the Worker disconnected, and
Dex retried the same read on the new Worker. The model call before it kept its
saved result. With the Claude Agent SDK, `look_up_order` is a read without
approval, so it runs inside `RunModel`; look for the `RunModel` Step that ran
it, which shows `finalAttempt` 2 because the whole segment ran again.

Now do the same with a write: set the delay, ask to cancel order 1002, approve
it, and kill the program while `cancel_order` runs. Run it again with
`--session-id`. When the attempt may have run and no result was saved, Dex
records the call as `outcome_unknown` and does not retry it. If the kill came
before the attempt started, the call records `failed` instead. The agent tells
the user what happened, and your application checks the order system before
anyone asks for the cancellation again; see
[Reconcile outcome_unknown](https://docs.superdurable.io/reference/agents/failures#reconcile-outcome-unknown).

## Run

Start `dexcli dev`, then:

```bash
cd examples/python/agent-harnesses
uv sync --locked
uv run --frozen python -m agent_harness_examples
```

The app serves every agent's session routes on `127.0.0.1:8081`
(`DEX_AGENT_HARNESS_HTTP_ADDRESS`), with one Worker for every session Flow
([`app.py`](agent_harness_examples/app.py)). The routes are the same for each
framework ([`http_routes.py`](agent_harness_examples/http_routes.py)), with
`<harness>` one of `claude-agent-sdk`, `openai-agents`, `pydantic-ai`,
`langchain`, or `google-adk`:

| Route | Body or query | `AgentSessionClient` call |
| --- | --- | --- |
| `POST /products/agent-harnesses/<harness>/sessions` | `{}` | `start_session` |
| `POST .../messages` | `{"session_id", "text"}` | `send_user_message` |
| `POST .../interrupts/resolve` | `{"session_id", "interrupt_id", "approved", "rejection_message"?}` | `resolve_interrupt` |
| `GET .../snapshot` | `?session_id=` | `read_agent_event_stream_snapshot` |

Starting a session returns a session token. Send it in the
`X-Agent-Session-Token` header of every other route.

```bash
base=http://127.0.0.1:8081/products/agent-harnesses/openai-agents
session=$(curl -s -X POST "$base/sessions" -H 'Content-Type: application/json' -d '{}')
id=$(echo "$session" | jq -r .session_id)
token=$(echo "$session" | jq -r .session_token)
curl -s -X POST "$base/messages" -H 'Content-Type: application/json' \
  -H "X-Agent-Session-Token: $token" -d "{\"session_id\": \"$id\", \"text\": \"Cancel order 1002\"}"
curl -s "$base/snapshot?session_id=$id" -H "X-Agent-Session-Token: $token" | jq .snapshot.pending_interrupts
```

## Test

The tests start one app against a running Dex server and drive each agent
through the HTTP routes: a turn that reads an order, a cancellation that runs
nothing before approval and exactly once after it, and a rejected cancellation
of another order that never runs. A Slack thread reply runs against the Slack
Connector's mock (`slackmock`): it posts nothing before approval, posts once
after it, and its Call ID comes from its `CallSingleAttemptTool` Step. The test
reads the Flow history with `dexcli` (`DEXCLI_PATH`, `DEXCLI`, or `PATH`). No
test needs a model key or a Slack token. The four in-process frameworks use the demo model. The Claude
Agent SDK test runs the real bundled Claude Code CLI against a local Messages
API stub, with a dummy `ANTHROPIC_API_KEY` and a temporary `HOME`.

```bash
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 uv run --frozen pytest -vv tests/
uv run --frozen mypy --strict agent_harness_examples tests
```

`../run-integ-tests.sh` runs them with the other Python example tests when it
gets no test arguments. `../run-integ-tests.sh --agent-harnesses [pytest args]`
runs only these tests.
